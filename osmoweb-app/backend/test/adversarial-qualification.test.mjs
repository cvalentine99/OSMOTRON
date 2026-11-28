import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AsyncResourceSerializer, StateVersionTracker } = require('../dist/common/command-coordinator.js');
const { canonicalWaveletDeviceId, sanitizeAcquisitionTimestampMs } = require('../dist/common/hardware-identity.js');
const { sharedHardwareSafetyService } = require('../dist/safety/hardware-safety.service.js');
const { sharedWaveletBusRegistry } = require('../dist/common/wavelet-bus-registry.js');
const { UsdrService } = require('../dist/usdr/usdr.service.js');
const { LteService } = require('../dist/lte/lte.service.js');
const { XmassService } = require('../dist/xmass/xmass.service.js');
const { AiCopilotService } = require('../dist/ai/ai-copilot.service.js');
const { redactSensitiveString, redactSensitiveTelemetry, sanitizeForPrompt } = require('../dist/ai/sanitize.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('Phase II Closure — Backend Adversarial Release Qualification', () => {
    describe('Workstream 1: Backend Command Ordering & Authoritative State Reconciliation', () => {
        it('enforces strict FIFO serialization and never poisons queue on error', async () => {
            const serializer = new AsyncResourceSerializer();
            const order = [];
            const p1 = serializer.runExclusive(async () => {
                order.push('start-1');
                await sleep(50);
                order.push('end-1');
                return 1;
            });
            const p2 = serializer.runExclusive(async () => {
                order.push('start-2-throw');
                throw new Error('boom-2');
            }).catch((e) => e.message);
            const p3 = serializer.runExclusive(async () => {
                order.push('start-3');
                await sleep(10);
                order.push('end-3');
                return 3;
            });
            const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
            assert.equal(r1, 1);
            assert.equal(r2, 'boom-2');
            assert.equal(r3, 3);
            assert.deepEqual(order, ['start-1', 'end-1', 'start-2-throw', 'start-3', 'end-3']);
        });

        it('tracks monotonic stateVersion and rejects stale expectedVersion with 409 across Usdr, Lte, and Xmass services', async () => {
            sharedHardwareSafetyService.resetForTest();
            const lte = new LteService();
            const usdr = new UsdrService(lte);
            const xmass = new XmassService();
            try {
                // UsdrService
                const u0 = usdr.getState();
                assert.equal(typeof u0.stateVersion, 'number');
                const u1 = await usdr.updateConfig({
                    centerFreqHz: 102_500_000,
                    expectedVersion: u0.stateVersion,
                    commandId: 'cmd-usdr-1',
                });
                assert.equal(u1.stateVersion, u0.stateVersion + 1);
                assert.equal(u1.lastCommandId, 'cmd-usdr-1');
                await assert.rejects(
                    () => usdr.updateConfig({ centerFreqHz: 99_100_000, expectedVersion: u0.stateVersion }),
                    (err) => err?.getStatus?.() === 409 && /stale/i.test(err.message),
                );
                assert.equal(usdr.getState().config.centerFreqHz, 102_500_000, 'Rejected stale version mutated config');

                // LteService
                const l0 = lte.getState();
                assert.equal(typeof l0.stateVersion, 'number');
                const l1 = lte.updateConfig({
                    nPrb: 15,
                    expectedVersion: l0.stateVersion,
                    commandId: 'cmd-lte-1',
                });
                assert.equal(l1.stateVersion, l0.stateVersion + 1);
                assert.throws(
                    () => lte.updateConfig({ nPrb: 50, expectedVersion: l0.stateVersion }),
                    (err) => err?.getStatus?.() === 409,
                );
                assert.equal(lte.getState().config.nPrb, 15);

                // XmassService board & slot
                const x0 = xmass.getState();
                assert.equal(typeof x0.stateVersion, 'number');
                const x1 = await xmass.updateBoard({
                    wireFormat: 'ci16@ci12',
                    expectedVersion: x0.stateVersion,
                    commandId: 'cmd-xmass-1',
                });
                assert.equal(x1.stateVersion, x0.stateVersion + 1);
                await assert.rejects(
                    () => xmass.updateBoard({ wireFormat: 'ci16', expectedVersion: x0.stateVersion }),
                    (err) => err?.getStatus?.() === 409,
                );
                assert.throws(
                    () => xmass.updateSlot('B', { rxFreqHz: 930_000_000, expectedVersion: x0.stateVersion }),
                    (err) => err?.getStatus?.() === 409,
                );
                assert.equal(xmass.getState().wireFormat, 'ci16@ci12');
            } finally {
                usdr.onModuleDestroy();
                lte.onModuleDestroy();
                xmass.onModuleDestroy();
            }
        });

        it('serializes overlapping async UsdrService.updateConfig calls in strict FIFO order without state clobber', async () => {
            const lte = new LteService();
            const usdr = new UsdrService(lte);
            try {
                const results = await Promise.all([
                    usdr.updateConfig({ centerFreqHz: 101_000_000, commandId: 'seq-1' }),
                    usdr.updateConfig({ centerFreqHz: 103_000_000, commandId: 'seq-2' }),
                    usdr.updateConfig({ centerFreqHz: 105_000_000, commandId: 'seq-3' }),
                ]);
                assert.ok(results[0].stateVersion < results[1].stateVersion);
                assert.ok(results[1].stateVersion < results[2].stateVersion);
                assert.equal(usdr.getState().config.centerFreqHz, 105_000_000);
                assert.equal(usdr.getState().lastCommandId, 'seq-3');
            } finally {
                usdr.onModuleDestroy();
                lte.onModuleDestroy();
            }
        });
    });

    describe('Workstream 2: Emergency-Stop Race Conditions & Delayed Command Completion', () => {
        it('increments safetyEpoch, hard-blocks clearSafetyLatch during active teardown, and bounds hung handlers', async () => {
            sharedHardwareSafetyService.resetForTest();
            sharedHardwareSafetyService.setHandlerTimeoutForTest(120);

            let releaseSlow;
            let fastRan = false;
            const unregSlow = sharedHardwareSafetyService.registerEmergencyStopHandler('slow-teardown', () =>
                new Promise((resolve) => { releaseSlow = resolve; }),
            );
            const unregHung = sharedHardwareSafetyService.registerEmergencyStopHandler('hung-handler', () =>
                new Promise(() => { /* never settles */ }),
            );
            const unregReject = sharedHardwareSafetyService.registerEmergencyStopHandler('rejecting-handler', () =>
                Promise.reject(new Error('usb pipe broken')),
            );
            const unregFast = sharedHardwareSafetyService.registerEmergencyStopHandler('fast-handler', () => {
                fastRan = true;
            });

            try {
                const s0 = sharedHardwareSafetyService.getStatus();
                const estopPromise = sharedHardwareSafetyService.triggerEmergencyStop('Adversarial race test');
                await sleep(25);

                // Mid-teardown: estopInProgress must be true and clearSafetyLatch MUST throw 409 Conflict
                assert.equal(sharedHardwareSafetyService.getStatus().estopInProgress, true);
                assert.throws(
                    () => sharedHardwareSafetyService.clearSafetyLatch(),
                    (err) => err?.getStatus?.() === 409 && /in progress/i.test(err.message),
                );

                releaseSlow?.();
                const after = await estopPromise;

                assert.equal(fastRan, true, 'Fast E-STOP handler must still execute alongside hung/rejecting handlers');
                assert.equal(after.estopLatched, true);
                assert.equal(after.estopInProgress, false);
                assert.equal(after.safetyEpoch, s0.safetyEpoch + 1);
                assert.ok(after.stateVersion > s0.stateVersion);
                assert.ok(after.lastHandlerErrors.some((e) => e.handler === 'hung-handler' && /timed out/i.test(e.error)));
                assert.ok(after.lastHandlerErrors.some((e) => e.handler === 'rejecting-handler' && /usb pipe broken/i.test(e.error)));

                // Once teardown settled and temps nominal, deliberate clear succeeds
                const cleared = sharedHardwareSafetyService.clearSafetyLatch();
                assert.equal(cleared.estopLatched, false);
                assert.ok(cleared.stateVersion > after.stateVersion);
            } finally {
                releaseSlow?.();
                unregSlow();
                unregHung();
                unregReject();
                unregFast();
                sharedHardwareSafetyService.resetForTest();
            }
        });

        it('aborts mid-flight XmassService.updateBoard PA arming and forces P1.RF_EN=0 if E-STOP fires mid-register-write', async () => {
            sharedHardwareSafetyService.resetForTest();
            const prevRxOnly = process.env.OSMOTRON_SAFE_RX_ONLY;
            process.env.OSMOTRON_SAFE_RX_ONLY = 'false';
            const xmass = new XmassService();
            try {
                // Inject controlled async delay inside register write hook to simulate slow PCIe write
                let resumeWrite;
                let writeStarted;
                const startedPromise = new Promise((r) => { writeStarted = r; });
                xmass.applyHardwareRegistersIfPresent = async () => {
                    writeStarted();
                    await new Promise((r) => { resumeWrite = r; });
                };

                const armPromise = xmass.updateBoard({
                    rfContainmentConfirmed: true,
                    p1: { rfEn: true },
                });

                await startedPromise;
                // Fire Hardware E-STOP while updateBoard is awaiting hardware registers!
                await sharedHardwareSafetyService.triggerEmergencyStop('Mid-arm E-STOP race');
                resumeWrite?.();

                await assert.rejects(
                    () => armPromise,
                    (err) => err?.getStatus?.() === 409 && /E-STOP/i.test(err.message),
                );
                assert.equal(xmass.getState().p1.rfEn, false, 'PA remained armed after mid-flight E-STOP!');
            } finally {
                xmass.onModuleDestroy();
                if (prevRxOnly === undefined) delete process.env.OSMOTRON_SAFE_RX_ONLY;
                else process.env.OSMOTRON_SAFE_RX_ONLY = prevRxOnly;
                sharedHardwareSafetyService.resetForTest();
            }
        });

        it('aborts in-flight UsdrService.startRx immediately if E-STOP fires during discovery before spawn', async () => {
            sharedHardwareSafetyService.resetForTest();
            sharedWaveletBusRegistry.clear();
            const lte = new LteService();
            const usdr = new UsdrService(lte);
            try {
                usdr.python3Bin = '/usr/bin/python3';
                usdr.pythonSoapyReady = true;
                let resumeDiscover;
                let discoverStarted;
                const startedPromise = new Promise((r) => { discoverStarted = r; });
                usdr.discoverHardwareUnlocked = async () => {
                    discoverStarted();
                    await new Promise((r) => { resumeDiscover = r; });
                    usdr.devices = [{ id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-RACE', transport: 'usb' }];
                    usdr.config.bus = 'usb@1/4';
                    return usdr.getState();
                };

                const startPromise = usdr.startRx();
                await startedPromise;
                await sharedHardwareSafetyService.triggerEmergencyStop('Mid-startRX E-STOP');
                resumeDiscover?.();

                await assert.rejects(
                    () => startPromise,
                    (err) => err?.getStatus?.() === 409 && /E-STOP/i.test(err.message),
                );
                assert.equal(usdr.getState().status, 'stopped');
                assert.equal(usdr.getState().pid, null);
                assert.equal(sharedWaveletBusRegistry.getHolder('usb@1/4'), undefined);
            } finally {
                usdr.onModuleDestroy();
                lte.onModuleDestroy();
                sharedWaveletBusRegistry.clear();
                sharedHardwareSafetyService.resetForTest();
            }
        });
    });

    describe('Workstream 3: Canonical Hardware Identity & Measurement Provenance', () => {
        it('canonicalizes Wavelet IDs without inventing serials and rejects missing/zero acquisition timestamps', () => {
            assert.equal(canonicalWaveletDeviceId('usb@1/4', 'USDR-0042'), 'wavelet:usb@1/4:USDR-0042');
            assert.equal(canonicalWaveletDeviceId('/dev/usdr1', ''), 'wavelet:pci/dev/usdr1');
            assert.equal(canonicalWaveletDeviceId('bus=pci/dev/usdr2', 'unknown'), 'wavelet:pci/dev/usdr2');
            assert.equal(canonicalWaveletDeviceId('usb@1/4', '00000000'), 'wavelet:usb@1/4');
            assert.equal(canonicalWaveletDeviceId('', 'USDR-0042'), null);

            assert.equal(sanitizeAcquisitionTimestampMs(undefined), null);
            assert.equal(sanitizeAcquisitionTimestampMs(0), null);
            assert.equal(sanitizeAcquisitionTimestampMs(NaN), null);
            assert.equal(sanitizeAcquisitionTimestampMs(12345), null);
            const now = Date.now();
            assert.equal(sanitizeAcquisitionTimestampMs(now), Math.round(now));
        });

        it('reports hardwareBacked=false for ZMQ loopback and null sessionId when xMASS spectrum is idle', () => {
            const lte = new LteService();
            const xmass = new XmassService();
            try {
                lte.updateConfig({ backend: 'zmq-loopback' });
                const ls = lte.getState();
                assert.equal(ls.hardwareBacked, false);
                assert.equal(ls.canonicalDeviceId, null);
                assert.equal(ls.sessionId, null);

                const xs = xmass.getState();
                assert.equal(xs.spectrumStream.sessionId, null);
            } finally {
                lte.onModuleDestroy();
                xmass.onModuleDestroy();
            }
        });
    });

    describe('Workstream 4: Adversarial Server-Side Telemetry Redaction & Privacy', () => {
        it('redacts compound keys, zero-width Unicode, hyphenated IMSI, E.164 MSISDN, JWT, PEM, URL creds, spaced hex, JSON-in-string, and URL-encoded secrets', async () => {
            const pemBlock = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ==\n-----END PRIVATE KEY-----';
            const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI5MDE3MDAwMDAwMDAwNDIifQ.signatureTokenValue987654';

            const ai = new AiCopilotService({ get: () => undefined });
            let capturedUpstreamBody = null;
            const origFetch = globalThis.fetch;
            globalThis.fetch = async (_url, init) => {
                capturedUpstreamBody = JSON.parse(init.body);
                return new Response(JSON.stringify({
                    model: 'mock-vl',
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                severity: 'low',
                                triage: { summary: 'ok', rfSignalQuality: 'ok', transportHealth: 'ok' },
                                visualFindings: [],
                                correlations: [],
                                hypotheses: [],
                                recommendedActions: [],
                            }),
                        },
                    }],
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            };

            try {
                const res = await ai.analyze({
                    prompt: `Investigate 100.100 MHz peak for IMSI 901-70-0000000042 caller +1-555-867-5309 token=${jwt}`,
                    history: [
                        { role: 'user', content: 'Previous turn Ki=00112233445566778899AABBCCDDEEFF imsi%3D901700000000077' },
                    ],
                    telemetry: {
                        spectrum: {
                            centerFreqHz: 100_100_000,
                            sampleRateHz: 2_000_000,
                            peakDbfs: -24.5,
                            obsClock: '05:26:37',
                        },
                        signaling: {
                            subscriberImsi: '90170\u200b0000000042',
                            ['im\u200bsi']: '901700000000088',
                            simKi: 'FFEEDDCCBBAA99887766554433221100',
                            authOpc: '11223344556677889900AABBCCDDEEFF',
                            accessToken: 'tok-live-secret-9911',
                            pduHex: '01020304AABBCCDD11223344',
                            pcapBase64: '1MOyoQIABAAAAAAAAAAAAP//AAA=',
                            nestedJsonString: '{"msisdn":"+44 20 7946 0958","rand":"99887766554433221100AABBCCDDEEFF"}',
                            spacedHexDump: '01 02 03 04 AA BB CC DD EE FF 11 22',
                            colonHexDump: '01:02:03:04:AA:BB:CC:DD:EE:FF',
                            urlCreds: 'https://admin:hunter2@127.0.0.1:8000/v1',
                            pemLeak: pemBlock,
                            summary: 'Paging TMSI=0xDEADBEEF on ARFCN 975',
                        },
                        recentLogs: [
                            'Authorization: Basic dXNlcjpwYXNzMTIz',
                            'Cookie: wsdr_token=secret_cookie_value_123',
                        ],
                    },
                });

                const wire = JSON.stringify(capturedUpstreamBody);
                const forbidden = [
                    '901700000000042',
                    '901-70-0000000042',
                    '901700000000077',
                    '901700000000088',
                    '867-5309',
                    '7946 0958',
                    '00112233445566778899AABBCCDDEEFF',
                    'FFEEDDCCBBAA99887766554433221100',
                    '11223344556677889900AABBCCDDEEFF',
                    '99887766554433221100AABBCCDDEEFF',
                    'tok-live-secret-9911',
                    '01020304AABBCCDD11223344',
                    '1MOyoQIABAAAAAAAAAAAAP//AAA=',
                    'AA BB CC DD',
                    'AA:BB:CC:DD',
                    'hunter2',
                    'MIIEvQIBADAN',
                    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
                    'DEADBEEF',
                    'dXNlcjpwYXNzMTIz',
                    'secret_cookie_value_123',
                ];
                for (const secret of forbidden) {
                    assert.ok(!wire.includes(secret), `Secret leaked to upstream VL endpoint: "${secret}"`);
                }

                // Benign RF telemetry must remain intact!
                assert.ok(wire.includes('100.100 MHz'), 'Benign frequency text was corrupted');
                assert.ok(wire.includes('100100000'), 'Benign centerFreqHz was corrupted');
                assert.ok(wire.includes('05:26:37'), 'Benign clock timestamp was falsely redacted as hex');
                assert.ok(wire.includes('ARFCN 975'), 'Benign ARFCN text was corrupted');

                assert.ok(res.redactionSummary && res.redactionSummary.redactedCount >= 12);
                assert.ok(res.redactionSummary.strippedRawPayloads >= 2);
            } finally {
                globalThis.fetch = origFetch;
            }
        });

        it('keeps StateVersionTracker strict on non-integer expectedVersion', () => {
            const tracker = new StateVersionTracker();
            assert.throws(() => tracker.assertExpectedVersion('abc', 'test'), (err) => err?.getStatus?.() === 409);
            assert.throws(() => tracker.assertExpectedVersion(0, 'test'), (err) => err?.getStatus?.() === 409);
            const { value, report } = redactSensitiveTelemetry({ a: 'plain 925.200 MHz' });
            assert.equal(value.a, 'plain 925.200 MHz');
            assert.equal(report.redactedCount, 0);
            assert.equal(redactSensitiveString('normal text 2.000 MS/s'), 'normal text 2.000 MS/s');
            assert.ok(sanitizeForPrompt('A'.repeat(200), 100).startsWith('A'.repeat(100)));
        });
    });
});
