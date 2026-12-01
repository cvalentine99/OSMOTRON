import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { CrossPackageHttpExceptionFilter } from '../dist/http-exception.filter.js';
import { XmassSpectrumGateway } from '../dist/xmass/xmass-spectrum.gateway.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const APP_ROOT = resolve(__dirname, '..', '..');
const WORKSPACE_ROOT = resolve(APP_ROOT, '..');

function walkFiles(dir, out = []) {
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walkFiles(full, out);
        else out.push(full);
    }
    return out;
}

describe('CrossPackageHttpExceptionFilter Regression Guards', () => {
    it('replies with exact status and body for foreign HttpException instances from linked packages', () => {
        const replies = [];
        const fakeAdapter = {
            isHeadersSent: () => false,
            reply: (res, body, status) => replies.push({ res, body, status }),
            end: () => {},
        };
        const filter = new CrossPackageHttpExceptionFilter(fakeAdapter);
        const foreign401 = {
            getStatus: () => 401,
            getResponse: () => ({ statusCode: 401, message: 'Unauthorized' }),
        };
        const host = {
            getType: () => 'http',
            switchToHttp: () => ({ getResponse: () => ({ id: 'res1' }) }),
        };

        filter.catch(foreign401, host);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].status, 401);
        assert.deepEqual(replies[0].body, { statusCode: 401, message: 'Unauthorized' });
    });
});

describe('XmassSpectrumGateway WebSocket Auth & Origin Guards', () => {
    function makeFakeClient() {
        const closed = [];
        const sent = [];
        return {
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            close: (code, reason) => closed.push({ code, reason }),
            send: (data) => sent.push(data),
            closed,
            sent,
        };
    }

    it('rejects disallowed Origin with WS close code 1008', async () => {
        const gw = new XmassSpectrumGateway(
            { verifyToken: async () => ({ sub: 'u1' }) },
            { subscribeSpectrum: () => () => {} },
        );
        const client = makeFakeClient();
        await gw.handleConnection(client, {
            headers: { origin: 'https://evil.example', host: 'localhost:4000' },
        });
        assert.deepEqual(client.closed, [{ code: 1008, reason: 'Origin not allowed' }]);
    });

    it('rejects missing or invalid/revoked JWT with WS close code 1008', async () => {
        const gw = new XmassSpectrumGateway(
            { verifyToken: async () => null },
            { subscribeSpectrum: () => () => {} },
        );
        const noJwt = makeFakeClient();
        await gw.handleConnection(noJwt, { headers: { origin: 'http://localhost:4000', host: 'localhost:4000' } });
        assert.deepEqual(noJwt.closed, [{ code: 1008, reason: 'Unauthorized' }]);

        const badJwt = makeFakeClient();
        await gw.handleConnection(badJwt, {
            headers: { origin: 'http://localhost:4000', host: 'localhost:4000', cookie: 'jwt=revoked.tok.sig' },
        });
        assert.deepEqual(badJwt.closed, [{ code: 1008, reason: 'Unauthorized' }]);
    });

    it('streams SPECTRUM_FRAME to authorized clients and unsubscribes on disconnect', async () => {
        let activeListener = null;
        let unsubCalls = 0;
        const gw = new XmassSpectrumGateway(
            { verifyToken: async () => ({ sub: 'guest-1' }) },
            {
                subscribeSpectrum: (fn) => {
                    activeListener = fn;
                    return () => {
                        unsubCalls++;
                        activeListener = null;
                    };
                },
            },
        );
        const client = makeFakeClient();
        await gw.handleConnection(client, {
            headers: { origin: 'http://localhost:4000', host: 'localhost:4000', cookie: 'jwt=valid.tok.sig' },
        });
        assert.equal(client.closed.length, 0);
        assert.ok(activeListener);

        activeListener({ fftSize: 512, binsDb: [-90] });
        assert.equal(client.sent.length, 1);
        assert.equal(JSON.parse(client.sent[0]).type, 'SPECTRUM_FRAME');

        gw.handleDisconnect(client);
        assert.equal(unsubCalls, 1);
    });
});

describe('Static Air-Gap, Local Linking & RF Safety Invariants', () => {
    it('contains zero external CDN links in osmoweb-app frontend source and index.html', () => {
        const files = [
            join(APP_ROOT, 'frontend', 'index.html'),
            ...walkFiles(join(APP_ROOT, 'frontend', 'src')),
        ];
        const cdnRe = /https?:\/\/(?:fonts\.googleapis|fonts\.gstatic|cdn\.|unpkg\.|jsdelivr\.net)/i;
        for (const file of files) {
            const content = readFileSync(file, 'utf8');
            assert.ok(!cdnRe.test(content), `External CDN URL detected in ${file}`);
        }
    });

    it('keeps @websdr and @osmoweb locally linked (zero npmjs registry entries in package-lock.json)', () => {
        const lock = readFileSync(join(APP_ROOT, 'package-lock.json'), 'utf8');
        const matches = lock.match(/registry\.npmjs\.org\/@(?:websdr|osmoweb)\//g) || [];
        assert.equal(matches.length, 0, 'Found remote registry @websdr/@osmoweb packages in osmoweb-app/package-lock.json');
    });

    it('keeps emergency calls disabled, RX-only fail-closed, and loopback HOST default in .env.example, main.ts, and Docker osmo-bsc.cfg', () => {
        const envExample = readFileSync(join(APP_ROOT, '.env.example'), 'utf8');
        assert.match(envExample, /^HOST=127\.0\.0\.1$/m);
        assert.match(envExample, /^OSMOTRON_SAFE_RX_ONLY=true$/m);
        assert.match(envExample, /^OSMOTRON_MAX_TX_GAIN_DB=0$/m);
        assert.match(envExample, /^OSMO_ALLOW_EMERGENCY_CALLS=false$/m);
        assert.match(envExample, /^AI_API_KEY=$/m);

        const mainSrc = readFileSync(join(APP_ROOT, 'backend', 'src', 'main.ts'), 'utf8');
        assert.match(mainSrc, /\?\?\s*['"]127\.0\.0\.1['"]/);
        assert.doesNotMatch(mainSrc, /\?\?\s*['"]0\.0\.0\.0['"]/);

        const bscCfg = join(WORKSPACE_ROOT, 'osmoweb-tools', 'osmo', 'config', 'osmo-bsc.cfg');
        if (existsSync(bscCfg)) {
            const cfgText = readFileSync(bscCfg, 'utf8');
            assert.match(cfgText, /rach emergency call allowed 0/);
            assert.ok(!/rach emergency call allowed 1/.test(cfgText), 'osmo-bsc.cfg must not enable emergency calls');
        }
    });

    it('contains zero synthetic/demo/dry-run data generators or dead legacy ThemeToggle files in production src/', () => {
        const prodFiles = [
            ...walkFiles(join(APP_ROOT, 'backend', 'src')),
            ...walkFiles(join(APP_ROOT, 'frontend', 'src')),
        ];
        const forbidden = [
            /generateSyntheticFrame/,
            /startDryRunStreamLoop/,
            /injectDemoAttachFlow/,
            /buildDemoAttachGsmtapSequence/,
            /buildDemoRejectGsmtapSequence/,
            /injectSignalingDemo/,
            /\bsyntheticCount\b/,
            /['"]synthetic['"]/,
            /['"]dry-run['"]/,
            /CAL PREVIEW/,
            /Demo:\s*(?:Attach|Reject)/,
            /Wavelet Lab/,
            /ThemeToggle/,
        ];
        for (const file of prodFiles) {
            const content = readFileSync(file, 'utf8');
            for (const re of forbidden) {
                assert.ok(!re.test(content), `Forbidden synthetic/demo pattern ${re} found in production file ${file}`);
            }
        }
    });
});
