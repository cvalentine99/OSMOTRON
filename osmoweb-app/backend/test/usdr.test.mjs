import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BadRequestException, ConflictException } from '@nestjs/common';
import WebSocket from 'ws';
import { UsdrService } from '../dist/usdr/usdr.service.js';
import { UsdrGateway } from '../dist/usdr/usdr.gateway.js';
import { LteService } from '../dist/lte/lte.service.js';
import { WaveletBusRegistry, normalizeWaveletBus, sharedWaveletBusRegistry } from '../dist/common/wavelet-bus-registry.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

function makeFakeLte(overrides = {}) {
    return {
        getState: () => ({
            status: 'stopped',
            waveletDevices: [],
            waveletTelemetry: null,
            config: { backend: 'soapy-usdr', waveletBus: '' },
            ...overrides,
        }),
    };
}

describe('Wavelet uSDR Zero-RF Passive RX & Deep RFIC Guards', () => {
    it('enforces strictly RX-only (zero TX), stall watchdog, Si5332 clock revert & clean antenna switch in usdr_passive_rx.py', () => {
        const scriptPath = resolve(__dirname, '..', 'scripts', 'usdr_passive_rx.py');
        const src = readFileSync(scriptPath, 'utf8');
        assert.match(src, /SOAPY_SDR_RX/);
        assert.match(src, /"driver":\s*"usdr"/);
        assert.match(src, /MAX_CONSECUTIVE_TIMEOUTS/, 'Worker must guard against infinite -110 USB timeout loops');
        assert.match(src, /revertedClockSource/, 'Worker must auto-revert failed external clock lock to internal');
        assert.match(src, /deactivateStream\(stream\)/, 'Worker must pause active DMA around live antenna/clock changes');
        assert.ok(!/SOAPY_SDR_TX/.test(src), 'Passive RX worker must NEVER import or touch SOAPY_SDR_TX');
        assert.ok(!/writeStream/.test(src), 'Passive RX worker must NEVER call writeStream');
    });

    it('validates & clamps Wavelet RFIC parameters atomically and reports txCapable=false', async () => {
        const svc = new UsdrService(makeFakeLte());
        try {
            const init = svc.getState();
            assert.equal(init.txCapable, false);
            assert.equal(init.status, 'stopped');

            // Atomic validation: invalid bus injection must reject without mutating centerFreqHz
            await assert.rejects(
                () => svc.updateConfig({ centerFreqHz: 915_000_000, bus: 'usb@1/3/14;id' }),
                (err) => err instanceof BadRequestException,
            );
            assert.equal(svc.getState().config.centerFreqHz, init.config.centerFreqHz);

            await assert.rejects(
                () => svc.updateConfig({ centerFreqHz: 5_500_000_000 }),
                (err) => err instanceof BadRequestException,
            );
            await assert.rejects(
                () => svc.updateConfig({ rxAntenna: 'BAD_PORT' }),
                (err) => err instanceof BadRequestException,
            );
            await assert.rejects(
                () => svc.updateConfig({ linkFormat: 'CF32' }),
                (err) => err instanceof BadRequestException,
            );

            // Clamping to exact Wavelet SoapyUSDR hardware gain bounds: LNA [0..6], VGA1 [5..31], VGA2 [0..60]
            const updated = await svc.updateConfig({
                centerFreqHz: 925_200_000,
                sampleRateHz: 4_000_000,
                bandwidthHz: 4_000_000,
                lnaDb: 99,
                vga1Db: 2,
                vga2Db: 120,
                rxAntenna: 'LNAW',
                clockSource: 'external',
                linkFormat: 'CS12',
                dcRemoval: false,
            });
            assert.equal(updated.config.lnaDb, 6);
            assert.equal(updated.config.vga1Db, 5);
            assert.equal(updated.config.vga2Db, 60);
            assert.equal(updated.totalRxGainDb, 71);
            assert.equal(updated.rxLinkMBps, 12); // 4 MSps * 3 B = 12 MB/s
            assert.equal(updated.usb2Safe, true);
            assert.equal(updated.config.rxAntenna, 'LNAW');
            assert.equal(updated.config.clockSource, 'external');
            assert.equal(updated.config.dcRemoval, false);
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('refuses starting passive RX with 409 Conflict when 4G LTE srsENB holds the same Wavelet bus', async () => {
        const svc = new UsdrService(
            makeFakeLte({
                status: 'running',
                waveletDevices: [
                    { id: 'usdr:usb@1/3/14', bus: 'usb@1/3/14', label: 'USDR', serial: '1', transport: 'usb' },
                ],
                config: { backend: 'soapy-usdr', waveletBus: 'usb@1/3/14' },
            }),
        );
        try {
            await svc.onModuleInit();
            // Ensure bus-contention guard is exercised even on CI runners without host python3-soapysdr
            svc.python3Bin = '/usr/bin/python3';
            svc.pythonSoapyReady = true;
            await assert.rejects(
                () => svc.startRx(),
                (err) => err instanceof ConflictException && /srsENB/i.test(err.message),
            );
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('gates /wsdr/usdr WebSocket with Origin + JWT (1008) and cleans up on disconnect', async () => {
        const makeClient = () => ({
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            closed: [],
            sent: [],
            close(code, reason) {
                this.closed.push({ code, reason });
            },
            send(data) {
                this.sent.push(data);
            },
        });

        let listener = null;
        let unsubs = 0;
        const gw = new UsdrGateway(
            { verifyToken: async (tok) => (tok === 'good' ? { sub: 'u1' } : null) },
            {
                subscribe: (fn) => {
                    listener = fn;
                    return () => {
                        unsubs++;
                        listener = null;
                    };
                },
            },
        );

        const badOrigin = makeClient();
        await gw.handleConnection(badOrigin, { headers: { origin: 'https://evil.example', host: 'localhost:4000' } });
        assert.deepEqual(badOrigin.closed, [{ code: 1008, reason: 'Origin not allowed' }]);

        const noAuth = makeClient();
        await gw.handleConnection(noAuth, { headers: { origin: 'http://localhost:4000', host: 'localhost:4000' } });
        assert.deepEqual(noAuth.closed, [{ code: 1008, reason: 'Unauthorized' }]);

        const good = makeClient();
        await gw.handleConnection(good, {
            headers: { origin: 'http://localhost:4000', host: 'localhost:4000', cookie: 'jwt=good' },
        });
        assert.equal(good.closed.length, 0);
        assert.ok(listener);
        listener({ type: 'SPECTRUM_FRAME', frame: { fftSize: 512, source: 'usdr' } });
        assert.equal(good.sent.length, 1);
        assert.equal(JSON.parse(good.sent[0]).type, 'SPECTRUM_FRAME');

        gw.handleDisconnect(good);
        assert.equal(unsubs, 1);
    });

    it('enforces bidirectional per-bus locking (blocks same USB/PCIe bus, allows distinct xMASS slots concurrently)', async () => {
        const reg = new WaveletBusRegistry();
        assert.equal(normalizeWaveletBus('/dev/usdr1'), 'pci/dev/usdr1');
        assert.equal(normalizeWaveletBus('bus=pci/dev/usdr2'), 'pci/dev/usdr2');

        assert.deepEqual(reg.claim('pci/dev/usdr1', 'Passive RX Analyzer (uSDR)'), { ok: true });
        // Same slot blocked across formats (/dev/usdr1 == pci/dev/usdr1)
        assert.deepEqual(reg.claim('/dev/usdr1', 'xMASS PCIe Spectrum'), {
            ok: false,
            holder: 'Passive RX Analyzer (uSDR)',
        });
        assert.deepEqual(reg.claim('pci/dev/usdr1', '4G LTE srsENB'), {
            ok: false,
            holder: 'Passive RX Analyzer (uSDR)',
        });
        // Distinct xMASS slot succeeds concurrently!
        assert.deepEqual(reg.claim('pci/dev/usdr2', '4G LTE srsENB'), { ok: true });

        reg.releaseAllForOwner('Passive RX Analyzer (uSDR)');
        assert.deepEqual(reg.claim('/dev/usdr1', 'xMASS PCIe Spectrum'), { ok: true });

        // End-to-end reverse check on LteService: if Passive RX holds usb@1/3/14, LteService.start rejects with 409 Conflict
        sharedWaveletBusRegistry.clear();
        const tmpSrsDir = mkdtempSync(join(tmpdir(), 'osmotron-usdr-lock-'));
        const fakeBin = join(tmpSrsDir, 'srsenb');
        writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
        chmodSync(fakeBin, 0o755);
        writeFileSync(join(tmpSrsDir, 'enb.conf'), '');
        writeFileSync(join(tmpSrsDir, 'sib.conf'), '');
        writeFileSync(join(tmpSrsDir, 'rb.conf'), '');
        const prevSrsBin = process.env.SRS_ENB_BIN;
        const prevSrsConf = process.env.SRS_CONFIG_DIR;
        process.env.SRS_ENB_BIN = fakeBin;
        process.env.SRS_CONFIG_DIR = tmpSrsDir;
        const lte = new LteService();
        try {
            lte.waveletDevices = [
                { id: 'usdr:usb@1/3/14', bus: 'usb@1/3/14', label: 'USDR', serial: '1', transport: 'usb' },
            ];
            lte.updateConfig({ backend: 'soapy-usdr', waveletBus: 'usb@1/3/14' });
            sharedWaveletBusRegistry.claim('usb@1/3/14', 'Passive RX Analyzer (uSDR)');

            const operatorActor = { sub: 'usdr-test-op', roles: ['operator'] };
            await assert.rejects(
                () => lte.start({ rfContainmentConfirmed: true }, operatorActor),
                (err) => err instanceof ConflictException && /Passive RX Analyzer/i.test(err.message),
            );
        } finally {
            sharedWaveletBusRegistry.clear();
            lte.onModuleDestroy();
            if (prevSrsBin === undefined) delete process.env.SRS_ENB_BIN;
            else process.env.SRS_ENB_BIN = prevSrsBin;
            if (prevSrsConf === undefined) delete process.env.SRS_CONFIG_DIR;
            else process.env.SRS_CONFIG_DIR = prevSrsConf;
            rmSync(tmpSrsDir, { recursive: true, force: true });
        }
    });
});
