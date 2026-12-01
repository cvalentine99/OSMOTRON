import http from 'node:http';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
export const FRONTEND_ROOT = resolve(__dirname, '../..');
export const DIST_DIR = join(FRONTEND_ROOT, 'dist');
const REPO_ROOT = resolve(FRONTEND_ROOT, '../..');

const require = createRequire(import.meta.url);
const puppeteer = require(join(REPO_ROOT, 'node_modules/puppeteer'));
const { WebSocketServer } = require(join(REPO_ROOT, 'node_modules/ws'));

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.wasm': 'application/wasm',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function walkFiles(dir, out = []) {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walkFiles(full, out);
        else out.push(full);
    }
    return out;
}

export function assertDistFreeOfTestFixtures(distDir = DIST_DIR) {
    assert.ok(existsSync(join(distDir, 'index.html')), `Production build missing at ${distDir}`);
    const markers = [
        '__OSMOTRON_TEST_HARNESS__',
        'offline-console-harness',
        'generateSyntheticFrame',
        'injectSignalingDemo',
    ];
    for (const file of walkFiles(distDir)) {
        if (!/\.(html|js|css)$/.test(file)) continue;
        const text = readFileSync(file, 'utf8');
        for (const marker of markers) {
            assert.ok(!text.includes(marker), `Test fixture marker "${marker}" leaked into bundle file ${file}`);
        }
    }
}

export function resolveChromeExecutable() {
    if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
        return process.env.CHROME_PATH;
    }
    const cacheRoot = join(process.env.HOME || '', '.cache/ms-playwright');
    if (existsSync(cacheRoot)) {
        const dirs = readdirSync(cacheRoot)
            .filter((d) => d.startsWith('chromium-'))
            .sort()
            .reverse();
        for (const dir of dirs) {
            for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
                const candidate = join(cacheRoot, dir, sub);
                if (existsSync(candidate)) return candidate;
            }
        }
    }
    for (const sysPath of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
        if (existsSync(sysPath)) return sysPath;
    }
    return undefined;
}

export function createDeterministicBins(length = 512, peakBin = 256, peakDb = -22, floorDb = -92) {
    const bins = [];
    for (let i = 0; i < length; i++) {
        const dist = Math.abs(i - peakBin);
        const lobe = dist === 0 ? peakDb : Math.max(floorDb, peakDb - dist * 4.5);
        const ripple = ((i * 7) % 5) * 0.4;
        bins.push(Number(Math.max(floorDb, Math.min(-5, lobe + ripple)).toFixed(2)));
    }
    return bins;
}

export function makeDefaultFixtureState() {
    return {
        auth: {
            loginStatus: 200,
            refreshStatus: 200,
            tokenCounter: 1,
        },
        safety: {
            statusHttpStatus: 200,
            estopHttpStatus: 200,
            clearHttpStatus: 200,
            delayMs: 0,
            status: {
                stateVersion: 1,
                safetyEpoch: 0,
                estopInProgress: false,
                pendingTeardownHandlers: [],
                lastEstopAt: null,
                lastHandlerErrors: [],
                safeRxOnly: true,
                maxTxGainDb: 0,
                thermalWarnC: 68,
                thermalCutoffC: 75,
                estopLatched: false,
                thermalTripped: false,
                tripReason: null,
                txAllowed: false,
                busTemps: [],
                activeBusClaims: [],
                firewallAllowedCount: 0,
                firewallBlockedCount: 0,
                recentEvents: [],
            },
        },
        usdr: {
            stateHttpStatus: 200,
            configDelayMs: 0,
            enforceExpectedVersion: false,
            nextConfigOverrides: [],
            state: {
                stateVersion: 1,
                safetyEpoch: 0,
                lastCommandId: null,
                sessionId: null,
                canonicalDeviceId: null,
                status: 'stopped',
                txCapable: false,
                pid: null,
                mtu: null,
                startedAt: null,
                uptimeSec: 0,
                lastError: null,
                pythonSoapyReady: true,
                devices: [],
                probeTelemetry: null,
                liveSensors: null,
                lastFrameSummary: null,
                config: {
                    bus: '',
                    centerFreqHz: 100_100_000,
                    sampleRateHz: 2_000_000,
                    bandwidthHz: 2_000_000,
                    lnaDb: 6,
                    vga1Db: 20,
                    vga2Db: 15,
                    rxAntenna: 'AUTO',
                    clockSource: 'internal',
                    linkFormat: 'CS16',
                    dcRemoval: true,
                },
                totalRxGainDb: 41,
                rxLinkMBps: 8.0,
                usb2Safe: true,
                readbackMismatch: null,
            },
        },
        lte: {
            stateHttpStatus: 200,
            configDelayMs: 0,
            state: {
                status: 'stopped',
                s1Status: 'disconnected',
                pid: null,
                startedAt: null,
                uptimeSec: 0,
                lastExitCode: null,
                lastError: null,
                rfRadiating: false,
                rfOverruns: 0,
                rfUnderflows: 0,
                rfLate: 0,
                toolchain: {
                    srsenb: true,
                    srsepc: false,
                    srsue: false,
                    soapySdrUtil: true,
                    configsReady: true,
                    srsenbVersion: '23.4.0',
                    activeRfPlugins: ['soapy'],
                },
                epc: {
                    mmeAddr: '127.0.1.100',
                    sctpPort: 36412,
                    listeningLocal: false,
                    srsepcRunning: false,
                    sgiTunPresent: false,
                },
                waveletDevices: [],
                waveletTelemetry: null,
                config: {
                    backend: 'zmq-loopback',
                    waveletBus: '',
                    linkFormat: 'CS12',
                    enbId: '0x19B',
                    cellId: 1,
                    pci: 1,
                    tac: 7,
                    mcc: '901',
                    mnc: '70',
                    mmeAddr: '127.0.1.100',
                    gtpBindAddr: '127.0.1.1',
                    s1cBindAddr: '127.0.1.1',
                    nPrb: 25,
                    dlEarfcn: 3350,
                    rxGainDb: 40,
                    txGainDb: 0,
                    txAmplitude: 0.25,
                    pcapMacEnable: false,
                    pcapS1apEnable: false,
                    zmqTxPort: 2000,
                    zmqRxPort: 2001,
                },
                band: {
                    band: 7,
                    bandName: 'Band 7 (2600 FDD)',
                    dlEarfcn: 3350,
                    ulEarfcn: 21350,
                    dlFreqMhz: 2680,
                    ulFreqMhz: 2560,
                    duplexSpacingMhz: 120,
                },
                bandwidthBudget: {
                    nPrb: 25,
                    channelBwMhz: 5,
                    sampleRateMsps: 5.76,
                    linkFormat: 'CS12',
                    fullDuplexMBps: 34.56,
                    usb2CapMBps: 40,
                    usb2Safe: true,
                },
                cellMetrics: null,
                metricsHistory: [],
                recentLogs: [],
                pcaps: {
                    mac: { available: false, bytes: 0, path: '' },
                    s1ap: { available: false, bytes: 0, path: '' },
                },
                commandPreview: 'srsenb --rf.device_name=zmq',
                epcCommandHint: 'srsepc',
            },
        },
        xmass: {
            stateHttpStatus: 200,
            state: {
                mode: 'standby',
                hardwareDetectedCount: 0,
                detectedNodes: [],
                tools: { usdrDmCreate: true, usdrRegisters: true, soapySdrUtil: true },
                paHardwareControlImplemented: false,
                paHardwareControlNote: 'P1.RF_EN GPIO write (/debug/hw/xmass_ctrl/0/reg) is not wired; PA arming is fail-closed.',
                activeProfileId: 'gsm-tri-rat-guard',
                profiles: [
                    {
                        id: 'gsm-tri-rat-guard',
                        name: 'GSM Tri-RAT Guard',
                        badge: 'SAFE',
                        summary: 'Zero-RF monitor baseline',
                        bifurcation: '8x8',
                        wireFormat: 'ci16',
                        syncMode: 'sysref',
                        estimatedMBps: 160,
                        zeroRfSafe: true,
                    },
                ],
                bifurcation: '8x8',
                wireFormat: 'ci16',
                syncMode: 'sysref',
                refclkPath: 'internal',
                refclkFreqHz: 26_000_000,
                calPath: 0,
                calFreqHz: 935_000_000,
                p0: {
                    bdistrib: false,
                    blocal: true,
                    rfCalDstSel: 0,
                    rfCalSrcSel: 0,
                    gpsPwren: false,
                    lmkSyncn: false,
                    sysref1ppsSel: 0,
                    enLmx: false,
                },
                p1: {
                    rfEn: false,
                    rfCalSw: 0,
                    rfLbSw: 0,
                    rfNoiseEn: false,
                    sysrefGpsrxSel: 0,
                },
                slots: ['A', 'B', 'C', 'D'].map((slot, idx) => ({
                    slot,
                    devicePath: `/dev/usdr${idx}`,
                    isMaster: slot === 'A',
                    detected: false,
                    enabled: slot === 'A',
                    role: slot === 'A' ? 'spectrum_monitor' : 'idle',
                    rxFreqHz: 925_200_000,
                    txFreqHz: 880_200_000,
                    sampleRateHz: 10_000_000,
                    bandwidthHz: 10_000_000,
                    rxGainLnaDb: 15,
                    rxGainPgaDb: 10,
                    rxGainVgaDb: 10,
                    txGainDb: 0,
                    txEnabled: false,
                })),
                pcieBudget: {
                    linkSpec: 'PCIe 3.0 x2',
                    maxSustainedMBps: 1600,
                    bytesPerComplexSample: 4,
                    activeRxChannels: 0,
                    activeTxChannels: 0,
                    rxMBps: 0,
                    txMBps: 0,
                    totalMBps: 0,
                    utilizationPct: 0,
                    status: 'nominal',
                },
                spectrumStream: { active: false, slot: 'B', channel: 'rx', source: 'xmass', fps: 10 },
                lastCommandPreview: 'usdr_dm_create -D bus=pci/dev/usdr0 -C 1 -c 0',
                commandHistory: [],
                lastCalAudit: null,
            },
        },
        core: {
            overviewHttpStatus: 200,
            overview: {
                timestamp: new Date().toISOString(),
                onlineCount: 0,
                totalCount: 5,
                plmn: {
                    mcc: '901',
                    mnc: '70',
                    shortName: 'OSMOTRON',
                    encryption: 'A5/0',
                    emergencyCallsAllowed: false,
                },
                ussdCodes: [{ code: '*#100#', description: 'Subscriber Info' }],
                daemons: {
                    bsc: { key: 'bsc', name: 'osmo-bsc', role: 'BSC', host: '127.0.0.1', vtyPort: 4242, online: false, uptimeSeconds: 0, summaryMetricLabel: 'BTS', summaryMetricValue: '0', metrics: {} },
                    msc: { key: 'msc', name: 'osmo-msc', role: 'MSC', host: '127.0.0.1', vtyPort: 4254, online: false, uptimeSeconds: 0, summaryMetricLabel: 'VLR', summaryMetricValue: '0', metrics: {} },
                    hlr: { key: 'hlr', name: 'osmo-hlr', role: 'HLR', host: '127.0.0.1', vtyPort: 4258, online: false, uptimeSeconds: 0, summaryMetricLabel: 'SIMs', summaryMetricValue: '0', metrics: {} },
                    mgw: { key: 'mgw', name: 'osmo-mgw', role: 'MGW', host: '127.0.0.1', vtyPort: 4243, online: false, uptimeSeconds: 0, summaryMetricLabel: 'Ep', summaryMetricValue: '0', metrics: {} },
                    stp: { key: 'stp', name: 'osmo-stp', role: 'STP', host: '127.0.0.1', vtyPort: 4239, online: false, uptimeSeconds: 0, summaryMetricLabel: 'ASP', summaryMetricValue: '0', metrics: {} },
                },
                btsList: [],
                subscribers: [],
            },
        },
        signaling: {
            httpStatus: 200,
            status: {
                listening: true,
                bindHost: '127.0.0.1',
                bindPort: 4729,
                abisTapEnabled: true,
                stats: {
                    totalCaptured: 0,
                    bufferedCount: 0,
                    maxBufferSize: 500,
                    rachCount: 0,
                    pagingCount: 0,
                    mobilityCount: 0,
                    smsUssdCount: 0,
                    abisCount: 0,
                    rejectErrorCount: 0,
                    uniqueImsis: [],
                },
            },
            events: [],
        },
        ai: {
            statusHttpStatus: 200,
            analyzeHttpStatus: 200,
            analyzeDelayMs: 0,
            status: {
                configured: true,
                reachable: true,
                apiUrl: 'http://127.0.0.1:8000/v1',
                model: 'nemotron-3.5-super-vl-120b',
                availableModels: ['nemotron-3.5-super-vl-120b'],
            },
            nextAnalyzeResult: null,
        },
        osmoBts: {
            putStatus: 200,
            deleteStatus: 200,
        },
    };
}

export async function startOfflineHarness(options = {}) {
    if (!options.skipDistFixtureCheck) {
        assertDistFreeOfTestFixtures();
    }

    const fixtures = options.fixtures ?? makeDefaultFixtureState();
    const requestLog = [];
    const wsSockets = new Map([
        ['/wsdr/usdr', new Set()],
        ['/wsdr/lte', new Set()],
        ['/wsdr/spectrum', new Set()],
        ['/wsdr/signaling', new Set()],
    ]);
    const totalWsConnections = new Map([
        ['/wsdr/usdr', 0],
        ['/wsdr/lte', 0],
        ['/wsdr/spectrum', 0],
        ['/wsdr/signaling', 0],
    ]);

    const readBody = (req) => new Promise((resolveBody) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) return resolveBody(null);
            try {
                resolveBody(JSON.parse(raw));
            } catch {
                resolveBody(raw);
            }
        });
    });

    const sendJson = (res, status, payload) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        });
        res.end(body);
    };

    const server = http.createServer(async (req, res) => {
        const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname;
        const method = req.method || 'GET';

        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');

        if (pathname.startsWith('/api/')) {
            const body = await readBody(req);
            const rec = { ts: Date.now(), method, path: pathname, query: parsedUrl.search, body };
            requestLog.push(rec);

            if (pathname === '/api/auth/guest' || pathname === '/api/auth/login') {
                if (fixtures.auth.loginStatus !== 200) {
                    return sendJson(res, fixtures.auth.loginStatus, { statusCode: fixtures.auth.loginStatus, message: 'Auth service unavailable' });
                }
                res.setHeader('Set-Cookie', `wsdr_token=mock-token-${fixtures.auth.tokenCounter}; Path=/; HttpOnly`);
                return sendJson(res, 200, { ok: true, user: 'operator' });
            }

            if (pathname === '/api/auth/refresh') {
                if (fixtures.auth.refreshStatus !== 200) {
                    return sendJson(res, fixtures.auth.refreshStatus, { statusCode: fixtures.auth.refreshStatus, message: 'Session refresh expired' });
                }
                fixtures.auth.tokenCounter += 1;
                res.setHeader('Set-Cookie', `wsdr_token=mock-token-${fixtures.auth.tokenCounter}; Path=/; HttpOnly`);
                return sendJson(res, 200, { ok: true });
            }

            if (pathname === '/api/v1/safety/status' && method === 'GET') {
                if (fixtures.safety.delayMs > 0) await new Promise((r) => setTimeout(r, fixtures.safety.delayMs));
                if (fixtures.safety.statusHttpStatus !== 200) {
                    return sendJson(res, fixtures.safety.statusHttpStatus, { statusCode: fixtures.safety.statusHttpStatus, message: 'Safety poll failed' });
                }
                return sendJson(res, 200, fixtures.safety.status);
            }

            if (pathname === '/api/v1/safety/estop' && method === 'POST') {
                if (fixtures.safety.delayMs > 0) await new Promise((r) => setTimeout(r, fixtures.safety.delayMs));
                if (fixtures.safety.estopHttpStatus !== 200) {
                    return sendJson(res, fixtures.safety.estopHttpStatus, { statusCode: fixtures.safety.estopHttpStatus, message: 'Hardware E-STOP endpoint rejected request' });
                }
                const reason = body?.reason || 'Operator triggered Hardware E-STOP';
                fixtures.safety.status = {
                    ...fixtures.safety.status,
                    stateVersion: (fixtures.safety.status.stateVersion ?? 1) + 1,
                    safetyEpoch: (fixtures.safety.status.safetyEpoch ?? 0) + 1,
                    lastEstopAt: new Date().toISOString(),
                    estopLatched: true,
                    tripReason: reason,
                    txAllowed: false,
                    recentEvents: [
                        {
                            id: (fixtures.safety.status.recentEvents[0]?.id ?? 0) + 1,
                            timestamp: new Date().toISOString(),
                            severity: 'critical',
                            category: 'estop',
                            message: reason,
                        },
                        ...fixtures.safety.status.recentEvents,
                    ].slice(0, 20),
                };
                return sendJson(res, 200, fixtures.safety.status);
            }

            if (pathname === '/api/v1/safety/clear' && method === 'POST') {
                if (fixtures.safety.clearHttpStatus !== 200) {
                    return sendJson(res, fixtures.safety.clearHttpStatus, { statusCode: fixtures.safety.clearHttpStatus, message: 'Cannot clear safety latch: thermal guard active' });
                }
                fixtures.safety.status = {
                    ...fixtures.safety.status,
                    stateVersion: (fixtures.safety.status.stateVersion ?? 1) + 1,
                    estopLatched: false,
                    thermalTripped: false,
                    tripReason: null,
                    txAllowed: !fixtures.safety.status.safeRxOnly,
                    recentEvents: [
                        {
                            id: (fixtures.safety.status.recentEvents[0]?.id ?? 0) + 1,
                            timestamp: new Date().toISOString(),
                            severity: 'info',
                            category: 'estop',
                            message: 'Safety latch cleared by operator',
                        },
                        ...fixtures.safety.status.recentEvents,
                    ].slice(0, 20),
                };
                return sendJson(res, 200, fixtures.safety.status);
            }

            if (pathname === '/api/v1/usdr/state' && method === 'GET') {
                if (fixtures.usdr.stateHttpStatus !== 200) {
                    return sendJson(res, fixtures.usdr.stateHttpStatus, { statusCode: fixtures.usdr.stateHttpStatus, message: 'uSDR service offline' });
                }
                return sendJson(res, 200, fixtures.usdr.state);
            }

            if (pathname === '/api/v1/usdr/discover' && method === 'POST') {
                if (fixtures.usdr.stateHttpStatus !== 200) {
                    return sendJson(res, fixtures.usdr.stateHttpStatus, { statusCode: fixtures.usdr.stateHttpStatus, message: 'uSDR service offline' });
                }
                return sendJson(res, 200, fixtures.usdr.state);
            }

            if (pathname === '/api/v1/usdr/config' && method === 'PUT') {
                const override = fixtures.usdr.nextConfigOverrides.shift();
                const delay = override?.delayMs ?? fixtures.usdr.configDelayMs;
                if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                if (override?.status && override.status !== 200) {
                    return sendJson(res, override.status, { statusCode: override.status, message: override.message || 'Config update rejected' });
                }
                if (
                    fixtures.usdr.enforceExpectedVersion
                    && body?.expectedVersion !== undefined
                    && Number(body.expectedVersion) !== fixtures.usdr.state.stateVersion
                ) {
                    return sendJson(res, 409, {
                        statusCode: 409,
                        code: 'STALE_STATE_VERSION',
                        currentStateVersion: fixtures.usdr.state.stateVersion,
                        message: `Stale uSDR command rejected (expected ${body.expectedVersion}, current ${fixtures.usdr.state.stateVersion})`,
                    });
                }
                const { expectedVersion: _ev, commandId: cmdId, ...cleanBody } = body || {};
                const nextCfg = override?.configPatch
                    ? { ...fixtures.usdr.state.config, ...override.configPatch }
                    : { ...fixtures.usdr.state.config, ...cleanBody };
                fixtures.usdr.state = {
                    ...fixtures.usdr.state,
                    stateVersion: (fixtures.usdr.state.stateVersion ?? 1) + 1,
                    lastCommandId: cmdId ?? null,
                    config: nextCfg,
                    totalRxGainDb: (nextCfg.lnaDb ?? 0) + (nextCfg.vga1Db ?? 0) + (nextCfg.vga2Db ?? 0),
                };
                return sendJson(res, 200, override?.responseState ?? fixtures.usdr.state);
            }

            if (pathname === '/api/v1/usdr/rx/start' && method === 'POST') {
                if (fixtures.safety.status.estopLatched) {
                    return sendJson(res, 400, { statusCode: 400, message: 'Hardware E-STOP latched: clear E-STOP before starting passive RX.' });
                }
                fixtures.usdr.state = {
                    ...fixtures.usdr.state,
                    status: 'streaming',
                    startedAt: new Date().toISOString(),
                };
                return sendJson(res, 200, fixtures.usdr.state);
            }

            if (pathname === '/api/v1/usdr/rx/stop' && method === 'POST') {
                fixtures.usdr.state = {
                    ...fixtures.usdr.state,
                    status: 'stopped',
                };
                return sendJson(res, 200, fixtures.usdr.state);
            }

            if (pathname === '/api/v1/lte/state' && method === 'GET') {
                if (fixtures.lte.stateHttpStatus !== 200) {
                    return sendJson(res, fixtures.lte.stateHttpStatus, { statusCode: fixtures.lte.stateHttpStatus, message: 'LTE service unreachable' });
                }
                return sendJson(res, 200, fixtures.lte.state);
            }
            if (pathname === '/api/v1/lte/discover' && method === 'POST') {
                return sendJson(res, 200, fixtures.lte.state);
            }
            if (pathname === '/api/v1/lte/config' && method === 'PUT') {
                if (fixtures.lte.configDelayMs > 0) await new Promise((r) => setTimeout(r, fixtures.lte.configDelayMs));
                fixtures.lte.state = { ...fixtures.lte.state, config: { ...fixtures.lte.state.config, ...(body || {}) } };
                return sendJson(res, 200, fixtures.lte.state);
            }
            if (pathname === '/api/v1/lte/start' && method === 'POST') {
                fixtures.lte.state = { ...fixtures.lte.state, status: 'running' };
                return sendJson(res, 200, fixtures.lte.state);
            }
            if (pathname === '/api/v1/lte/stop' && method === 'POST') {
                fixtures.lte.state = { ...fixtures.lte.state, status: 'stopped', rfRadiating: false };
                return sendJson(res, 200, fixtures.lte.state);
            }

            if (pathname === '/api/v1/xmass/state' && method === 'GET') {
                if (fixtures.xmass.stateHttpStatus !== 200) {
                    return sendJson(res, fixtures.xmass.stateHttpStatus, { statusCode: fixtures.xmass.stateHttpStatus, message: 'xMASS service unreachable' });
                }
                return sendJson(res, 200, fixtures.xmass.state);
            }
            if (pathname === '/api/v1/xmass/discover' && method === 'POST') {
                return sendJson(res, 200, fixtures.xmass.state);
            }
            if (pathname === '/api/v1/xmass/board' && method === 'PUT') {
                fixtures.xmass.state = { ...fixtures.xmass.state, ...(body || {}) };
                return sendJson(res, 200, fixtures.xmass.state);
            }
            if (pathname.startsWith('/api/v1/xmass/slot/') && method === 'PUT') {
                const slotId = pathname.split('/').pop();
                fixtures.xmass.state = {
                    ...fixtures.xmass.state,
                    slots: fixtures.xmass.state.slots.map((s) => (s.slot === slotId ? { ...s, ...(body || {}) } : s)),
                };
                return sendJson(res, 200, fixtures.xmass.state);
            }
            if (pathname === '/api/v1/xmass/spectrum/start' && method === 'POST') {
                fixtures.xmass.state = {
                    ...fixtures.xmass.state,
                    spectrumStream: { ...fixtures.xmass.state.spectrumStream, active: true, slot: body?.slot || 'B', channel: body?.channel || 'rx' },
                };
                return sendJson(res, 200, fixtures.xmass.state);
            }
            if (pathname === '/api/v1/xmass/spectrum/stop' && method === 'POST') {
                fixtures.xmass.state = {
                    ...fixtures.xmass.state,
                    spectrumStream: { ...fixtures.xmass.state.spectrumStream, active: false },
                };
                return sendJson(res, 200, fixtures.xmass.state);
            }

            if (pathname === '/api/v1/core/overview' && method === 'GET') {
                if (fixtures.core.overviewHttpStatus !== 200) {
                    return sendJson(res, fixtures.core.overviewHttpStatus, { statusCode: fixtures.core.overviewHttpStatus, message: 'Core VTY unreachable' });
                }
                return sendJson(res, 200, fixtures.core.overview);
            }

            if (pathname === '/api/v1/signaling/status' && method === 'GET') {
                if (fixtures.signaling.httpStatus !== 200) {
                    return sendJson(res, fixtures.signaling.httpStatus, { statusCode: fixtures.signaling.httpStatus, message: 'Signaling unreachable' });
                }
                return sendJson(res, 200, fixtures.signaling.status);
            }
            if (pathname === '/api/v1/signaling/events' && method === 'GET') {
                if (fixtures.signaling.httpStatus !== 200) {
                    return sendJson(res, fixtures.signaling.httpStatus, { statusCode: fixtures.signaling.httpStatus, message: 'Signaling events unreachable' });
                }
                return sendJson(res, 200, {
                    events: fixtures.signaling.events,
                    totalMatched: fixtures.signaling.events.length,
                    stats: fixtures.signaling.status.stats,
                });
            }
            if (pathname === '/api/v1/signaling/clear' && method === 'POST') {
                fixtures.signaling.events = [];
                fixtures.signaling.status.stats.totalCaptured = 0;
                fixtures.signaling.status.stats.bufferedCount = 0;
                return sendJson(res, 200, fixtures.signaling.status);
            }

            if (pathname === '/api/v1/ai/status' && method === 'GET') {
                if (fixtures.ai.statusHttpStatus !== 200) {
                    return sendJson(res, fixtures.ai.statusHttpStatus, { statusCode: fixtures.ai.statusHttpStatus, message: 'AI status unavailable' });
                }
                return sendJson(res, 200, fixtures.ai.status);
            }
            if (pathname === '/api/v1/ai/analyze' && method === 'POST') {
                if (fixtures.ai.analyzeDelayMs > 0) await new Promise((r) => setTimeout(r, fixtures.ai.analyzeDelayMs));
                if (fixtures.ai.analyzeHttpStatus !== 200) {
                    return sendJson(res, fixtures.ai.analyzeHttpStatus, { statusCode: fixtures.ai.analyzeHttpStatus, message: 'Unable to reach local AI endpoint (127.0.0.1:8000): connection refused' });
                }
                const result = fixtures.ai.nextAnalyzeResult ?? {
                    severity: 'low',
                    model: fixtures.ai.status.model || 'nemotron-3.5-super-vl-120b',
                    apiUrl: fixtures.ai.status.apiUrl || 'http://127.0.0.1:8000/v1',
                    latencyMs: 42,
                    usedImage: Boolean(body?.waterfallImageBase64),
                    triage: {
                        summary: 'Captured RF evidence analyzed cleanly from attached waterfall and telemetry.',
                        rfSignalQuality: 'Carrier present above noise floor with 0 ADC clips.',
                        transportHealth: 'WebSocket stream active; zero overruns.',
                    },
                    visualFindings: [
                        { type: 'carrier', freqOffsetKhz: 0, severity: 'nominal', evidence: 'Primary peak centered near 0 kHz offset' },
                    ],
                    correlations: ['Waterfall center matches attached spectrum frame metadata.'],
                    hypotheses: [
                        { title: 'Nominal RX capture', confidence: 0.91, reasoning: 'Clean SNR margin with no clipping.', citations: ['spectrum.snrDb'] },
                    ],
                    recommendedActions: [
                        {
                            id: 'act-rx-gain-14',
                            kind: 'set_rx_gain',
                            label: 'Adjust RX Gain to 14 dB',
                            rationale: 'Improve dynamic range headroom by 4 dB.',
                            params: { rxGainDb: 14 },
                            requiresHumanApproval: true,
                        },
                    ],
                };
                return sendJson(res, 200, result);
            }

            if (pathname === '/api/v1/osmo/bts') {
                if (method === 'PUT') {
                    return sendJson(res, fixtures.osmoBts.putStatus, {
                        id: 0,
                        band: body?.band ?? 'EGSM_900',
                        arfcn: body?.arfcn ?? 975,
                        ipa: '1801/0/0',
                        osmux_port: 1984,
                    });
                }
                if (method === 'DELETE') {
                    return sendJson(res, fixtures.osmoBts.deleteStatus, { released: true });
                }
            }

            return sendJson(res, 404, { statusCode: 404, message: `Unmocked API route ${method} ${pathname}` });
        }

        // Static assets from production dist/
        const cleanPath = pathname === '/' ? '/index.html' : pathname;
        const absPath = resolve(DIST_DIR, cleanPath.slice(1));
        if (!absPath.startsWith(DIST_DIR)) {
            res.writeHead(403);
            res.end('Forbidden');
            return;
        }
        const targetFile = existsSync(absPath) && statSync(absPath).isFile() ? absPath : join(DIST_DIR, 'index.html');
        const ext = extname(targetFile);
        res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store',
        });
        res.end(readFileSync(targetFile));
    });

    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (request, socket, head) => {
        const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
        if (!wsSockets.has(pathname)) {
            socket.destroy();
            return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
            wsSockets.get(pathname).add(ws);
            totalWsConnections.set(pathname, (totalWsConnections.get(pathname) || 0) + 1);
            ws.on('close', () => {
                wsSockets.get(pathname)?.delete(ws);
            });
        });
    });

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const chromePath = resolveChromeExecutable();
    const browser = await puppeteer.launch({
        ...(chromePath ? { executablePath: chromePath } : {}),
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const openConsolePage = async (pageOpts = {}) => {
        const page = await browser.newPage();
        await page.setViewport({
            width: pageOpts.width ?? 1366,
            height: pageOpts.height ?? 768,
            deviceScaleFactor: 1,
        });

        const consoleErrors = [];
        const pageErrors = [];
        let loadEvents = 0;

        page.on('console', (msg) => {
            if (msg.type() === 'error') {
                consoleErrors.push(msg.text());
            }
        });
        page.on('pageerror', (err) => {
            pageErrors.push(err.message);
        });
        page.on('load', () => {
            loadEvents += 1;
        });

        await page.evaluateOnNewDocument((initCfg) => {
            const state = {
                workerMode: initCfg.workerMode || 'ready', // 'ready' | 'init-fail' | 'init-pending'
                closeMode: initCfg.closeMode || 'ok',     // 'ok' | 'reject' | 'hang'
                gainMode: initCfg.gainMode || 'verify',   // 'verify' | 'ack-only' | 'mismatch' | 'reject' | 'timeout'
                openBtsDelayMs: Number(initCfg.openBtsDelayMs || 0),
                gainDelayMs: Number(initCfg.gainDelayMs || 10),
                usbPresent: Boolean(initCfg.usbPresent),
                postedMessages: [],
                workerErrors: [],
                swListeners: [],
                rxGain: 2,
                txGain: 0,
            };

            const instances = [];

            class MockWorker {
                constructor(url) {
                    this.url = String(url);
                    this.listeners = { message: new Set(), error: new Set() };
                    this.terminated = false;
                    instances.push(this);
                }
                addEventListener(type, fn) {
                    if (this.listeners[type]) this.listeners[type].add(fn);
                }
                removeEventListener(type, fn) {
                    if (this.listeners[type]) this.listeners[type].delete(fn);
                }
                emitMessage(data) {
                    if (this.terminated) return;
                    const ev = { data };
                    for (const fn of this.listeners.message) fn(ev);
                }
                emitError(message) {
                    if (this.terminated) return;
                    const ev = { message };
                    for (const fn of this.listeners.error) fn(ev);
                }
                terminate() {
                    this.terminated = true;
                }
                postMessage(msg) {
                    state.postedMessages.push({ ts: Date.now(), ...msg });
                    if (msg.type === 'START') {
                        if (state.workerMode === 'init-pending') {
                            return;
                        }
                        if (state.workerMode === 'init-fail') {
                            setTimeout(() => {
                                this.emitMessage({ type: 'START', id: msg.id, res: 'err', err: 'WASM pthread pool failed to spawn (mock)' });
                            }, 15);
                            return;
                        }
                        setTimeout(() => {
                            this.emitMessage({ type: 'PARAM_CHANGED', param: 'worker_started', value: true });
                            this.emitMessage({ type: 'START', id: msg.id, res: 'ok', ret: true });
                        }, 10);
                        return;
                    }
                    if (msg.type === 'CLOSE' || msg.type === 'STOP') {
                        if (state.closeMode === 'hang') return;
                        if (state.closeMode === 'reject') {
                            setTimeout(() => {
                                this.emitMessage({ type: msg.type, id: msg.id, res: 'err', err: 'Worker close rejected (mock)' });
                            }, 10);
                            return;
                        }
                        setTimeout(() => {
                            this.emitMessage({ type: msg.type, id: msg.id, res: 'ok', ret: undefined });
                        }, 10);
                        return;
                    }
                    if (msg.type === 'SET_PARAMETER') {
                        const parsedVal = typeof msg.value === 'string' ? JSON.parse(msg.value) : msg.value;
                        if (state.gainMode === 'timeout') return;
                        if (state.gainMode === 'reject') {
                            setTimeout(() => {
                                this.emitMessage({ type: 'SET_PARAMETER', id: msg.id, res: 'err', err: `Hardware rejected ${msg.param}=${parsedVal}` });
                            }, 10);
                            return;
                        }
                        setTimeout(() => {
                            if (msg.param === 'rx_gain') state.rxGain = state.gainMode === 'mismatch' ? Math.max(0, parsedVal - 5) : parsedVal;
                            if (msg.param === 'tx_gain') state.txGain = state.gainMode === 'mismatch' ? Math.max(0, parsedVal - 5) : parsedVal;
                            if (state.gainMode !== 'ack-only') {
                                this.emitMessage({
                                    type: 'PARAM_CHANGED',
                                    param: msg.param,
                                    value: msg.param === 'rx_gain' ? state.rxGain : msg.param === 'tx_gain' ? state.txGain : parsedVal,
                                });
                            }
                            this.emitMessage({ type: 'SET_PARAMETER', id: msg.id, res: 'ok', ret: undefined });
                        }, state.gainDelayMs);
                        return;
                    }
                    if (msg.type === 'GET_PARAMETER') {
                        setTimeout(() => {
                            const val = msg.param === 'rx_gain' ? state.rxGain : msg.param === 'tx_gain' ? state.txGain : null;
                            this.emitMessage({ type: 'GET_PARAMETER', id: msg.id, res: 'ok', ret: val });
                        }, 10);
                        return;
                    }
                    if (msg.type === 'GET_BTS_STATS') {
                        setTimeout(() => {
                            this.emitMessage({ type: 'GET_BTS_STATS', id: msg.id, res: 'ok', ret: '{}' });
                        }, 10);
                        return;
                    }
                    const delay = (msg.type === 'OPEN_BTS' || msg.type === 'OPEN_USB') && state.openBtsDelayMs > 0 ? state.openBtsDelayMs : 10;
                    setTimeout(() => {
                        this.emitMessage({ type: msg.type, id: msg.id, res: 'ok', ret: msg.type === 'OPEN_USB' ? 1 : msg.type === 'OPEN_WS' ? true : 0 });
                    }, delay);
                }
            }

            window.Worker = MockWorker;

            // Mock WebUSB safely so no physical USB access is ever attempted
            Object.defineProperty(navigator, 'usb', {
                configurable: true,
                value: {
                    getDevices: async () => (
                        state.usbPresent
                            ? [{ vendorId: 0x3727, productId: 0x1001, productName: 'Wavelet uSDR (Mock)', manufacturerName: 'Wavelet' }]
                            : []
                    ),
                    requestDevice: async () => (
                        state.usbPresent
                            ? { vendorId: 0x3727, productId: 0x1001, productName: 'Wavelet uSDR (Mock)', manufacturerName: 'Wavelet' }
                            : (() => { throw new DOMException('No device selected', 'NotFoundError'); })()
                    ),
                    addEventListener: () => {},
                    removeEventListener: () => {},
                },
            });

            // Inert ServiceWorker container for T07 controllerchange deferral tests
            Object.defineProperty(navigator, 'serviceWorker', {
                configurable: true,
                value: {
                    controller: {},
                    addEventListener: (type, fn) => {
                        if (type === 'controllerchange') state.swListeners.push(fn);
                    },
                    removeEventListener: (type, fn) => {
                        state.swListeners = state.swListeners.filter((f) => f !== fn);
                    },
                    register: async () => ({ waiting: null, installing: null, active: {} }),
                },
            });

            window.__OSMOTRON_TEST_HOOKS__ = {
                setConfig(patch) {
                    Object.assign(state, patch);
                },
                getPostedMessages() {
                    return state.postedMessages.slice();
                },
                clearPostedMessages() {
                    state.postedMessages.length = 0;
                },
                pushWorkerFrame(frame) {
                    const last = instances[instances.length - 1];
                    if (!last) return false;
                    last.emitMessage({
                        type: 'SPECTRUM_FRAME',
                        frame: {
                            ...frame,
                            binsDb: new Float32Array(frame.binsDb),
                        },
                    });
                    return true;
                },
                pushWorkerLog(log) {
                    const last = instances[instances.length - 1];
                    if (!last) return false;
                    last.emitMessage({ type: 'LOG', log });
                    return true;
                },
                pushMeterData(meter) {
                    const last = instances[instances.length - 1];
                    if (!last) return false;
                    last.emitMessage({ type: 'METER_DATA', value: JSON.stringify(meter) });
                    return true;
                },
                triggerSwControllerChange() {
                    for (const fn of state.swListeners) fn(new Event('controllerchange'));
                },
            };
        }, {
            workerMode: pageOpts.workerMode ?? 'ready',
            closeMode: pageOpts.closeMode ?? 'ok',
            gainMode: pageOpts.gainMode ?? 'verify',
            openBtsDelayMs: pageOpts.openBtsDelayMs ?? 0,
            gainDelayMs: pageOpts.gainDelayMs ?? 10,
            usbPresent: pageOpts.usbPresent ?? false,
        });

        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.waitForSelector('aside, nav, header', { timeout: 10000 });
        await new Promise((r) => setTimeout(r, 120));

        return {
            page,
            consoleErrors,
            pageErrors,
            getLoadCount: () => loadEvents,
        };
    };

    const broadcastWs = (path, payload) => {
        const set = wsSockets.get(path);
        if (!set) return 0;
        const msg = JSON.stringify(payload);
        let count = 0;
        for (const ws of set) {
            if (ws.readyState === 1) {
                ws.send(msg);
                count++;
            }
        }
        return count;
    };

    const closeWsPath = (path) => {
        const set = wsSockets.get(path);
        if (!set) return 0;
        let count = 0;
        for (const ws of Array.from(set)) {
            try {
                ws.close(1001, 'Simulated disconnect');
                count++;
            } catch {
                // ignore
            }
        }
        return count;
    };

    const getMutationCalls = () => requestLog.filter((r) =>
        ['POST', 'PUT', 'DELETE', 'PATCH'].includes(r.method) && !r.path.startsWith('/api/auth/'),
    );

    return {
        baseUrl,
        browser,
        fixtures,
        requestLog,
        wsSockets,
        totalWsConnections,
        openConsolePage,
        broadcastWs,
        closeWsPath,
        getMutationCalls,
        clearRequestLog: () => { requestLog.length = 0; },
        close: async () => {
            await browser.close();
            for (const set of wsSockets.values()) {
                for (const ws of set) {
                    try { ws.terminate(); } catch {}
                }
            }
            await new Promise((resolveClose) => server.close(resolveClose));
        },
    };
}
