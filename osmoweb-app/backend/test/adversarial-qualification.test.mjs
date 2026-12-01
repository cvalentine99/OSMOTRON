import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AsyncResourceSerializer, StateVersionTracker } = require('../dist/common/command-coordinator.js');
const { canonicalWaveletDeviceId, sanitizeAcquisitionTimestampMs } = require('../dist/common/hardware-identity.js');
const { OperatorRoleGuard, hasOperatorRole } = require('../dist/common/operator-role.guard.js');
const { sharedHardwareSafetyService } = require('../dist/safety/hardware-safety.service.js');
const { HardwareSafetyController } = require('../dist/safety/hardware-safety.controller.js');
const { sharedWaveletBusRegistry } = require('../dist/common/wavelet-bus-registry.js');
const { UsdrService } = require('../dist/usdr/usdr.service.js');
const { LteService } = require('../dist/lte/lte.service.js');
const { LteController } = require('../dist/lte/lte.controller.js');
const { XmassService } = require('../dist/xmass/xmass.service.js');
const { XmassController } = require('../dist/xmass/xmass.controller.js');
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
        it('increments safetyEpoch, bounds response latency, AND retains clearSafetyLatch lock until timed-out handlers actually settle', async () => {
            sharedHardwareSafetyService.resetForTest();
            sharedHardwareSafetyService.setHandlerTimeoutForTest(100);

            let releaseSlow;
            let releaseDelayed;
            let fastRan = false;
            const unregSlow = sharedHardwareSafetyService.registerEmergencyStopHandler('slow-teardown', () =>
                new Promise((resolve) => { releaseSlow = resolve; }),
            );
            const unregDelayed = sharedHardwareSafetyService.registerEmergencyStopHandler('delayed-handler', () =>
                new Promise((resolve) => { releaseDelayed = resolve; }),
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

                // Release slow-teardown before timeout; delayed-handler intentionally exceeds 100ms timeout
                releaseSlow?.();
                const after = await estopPromise;

                assert.equal(fastRan, true, 'Fast E-STOP handler must still execute alongside delayed/rejecting handlers');
                assert.equal(after.estopLatched, true);
                // CRITICAL (Codex P1 #1): response returned promptly at 100ms, yet teardown lock MUST stay active until delayed-handler settles!
                assert.equal(after.estopInProgress, true, 'Teardown lock must remain active while delayed handler is still unsettled');
                assert.deepEqual(after.pendingTeardownHandlers, ['delayed-handler']);
                assert.equal(after.txAllowed, false);
                assert.equal(after.safetyEpoch, s0.safetyEpoch + 1);
                assert.ok(after.stateVersion > s0.stateVersion);
                assert.ok(after.lastHandlerErrors.some((e) => e.handler === 'delayed-handler' && /timed out/i.test(e.error)));
                assert.ok(after.lastHandlerErrors.some((e) => e.handler === 'rejecting-handler' && /usb pipe broken/i.test(e.error)));

                // clearSafetyLatch MUST STILL throw 409 Conflict even after triggerEmergencyStop() returned!
                assert.throws(
                    () => sharedHardwareSafetyService.clearSafetyLatch(),
                    (err) => err?.getStatus?.() === 409 && /delayed-handler/i.test(err.message),
                );

                // Now settle delayed-handler -> teardown lock releases and deliberate clear succeeds
                releaseDelayed?.();
                await sleep(20);
                const settled = sharedHardwareSafetyService.getStatus();
                assert.equal(settled.estopInProgress, false);
                assert.deepEqual(settled.pendingTeardownHandlers, []);
                assert.ok(settled.stateVersion > after.stateVersion);

                const cleared = sharedHardwareSafetyService.clearSafetyLatch();
                assert.equal(cleared.estopLatched, false);
                assert.ok(cleared.stateVersion > settled.stateVersion);
            } finally {
                releaseSlow?.();
                releaseDelayed?.();
                unregSlow();
                unregDelayed();
                unregReject();
                unregFast();
                sharedHardwareSafetyService.resetForTest();
            }
        });

        it('forcibly kills SIGINT/SIGTERM-ignoring srsENB inside the 4s E-STOP deadline and confirms process exit before returning', async () => {
            sharedHardwareSafetyService.resetForTest();
            sharedWaveletBusRegistry.clear();
            const dir = mkdtempSync(join(tmpdir(), 'osmotron-lte-estop-'));
            const prevEnv = {
                LTE_RUNTIME_DIR: process.env.LTE_RUNTIME_DIR,
                SRS_ENB_BIN: process.env.SRS_ENB_BIN,
            };
            const shimPath = join(dir, 'srsenb-stubborn');
            const confDir = join(dir, 'etc');
            mkdirSync(confDir, { recursive: true });
            writeFileSync(
                shimPath,
                `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('Version 23.04.0\\nActive RF plugins: libsrsran_rf_zmq.so');
  process.exit(0);
}
// Deliberately ignore SIGINT and SIGTERM to force E-STOP SIGKILL escalation
process.on('SIGINT', () => {});
process.on('SIGTERM', () => {});
console.log('==== eNodeB started ===');
setInterval(() => {}, 1000);
`,
            );
            chmodSync(shimPath, 0o755);

            process.env.LTE_RUNTIME_DIR = dir;
            process.env.SRS_ENB_BIN = shimPath;
            const lte = new LteService();
            // Point base configs at temp files so test runs cleanly even without /etc/srsran on CI runners
            writeFileSync(join(confDir, 'enb.conf'), '');
            writeFileSync(join(confDir, 'sib.conf'), '');
            writeFileSync(join(confDir, 'rb.conf'), '');
            const origGetPaths = lte.getRuntimePaths.bind(lte);
            lte.getRuntimePaths = () => ({
                ...origGetPaths(),
                baseConf: join(confDir, 'enb.conf'),
                sibConf: join(confDir, 'sib.conf'),
                rbConf: join(confDir, 'rb.conf'),
            });
            lte.setEmergencyKillDelayForTest(250);

            try {
                lte.updateConfig({ backend: 'zmq-loopback' });
                const started = await lte.start({});
                const pid = started.pid;
                assert.ok(pid && pid > 0, 'Expected running stubborn srsENB shim PID');
                await sleep(120);

                // General proc.on('error') on a live child (e.g. kill EPERM) MUST preserve this.child & active status
                lte.child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' }));
                assert.ok(lte.child, 'Live child handle must not be cleared on runtime EPERM error');
                assert.equal(lte.getState().pid, pid);

                const t0 = Date.now();
                const status = await sharedHardwareSafetyService.triggerEmergencyStop('Stubborn srsENB E-STOP test');
                const elapsedMs = Date.now() - t0;

                assert.ok(elapsedMs < 2000, `Expected E-STOP to kill stubborn srsENB well inside 4s deadline, took ${elapsedMs}ms`);
                assert.equal(status.estopLatched, true);
                assert.equal(status.estopInProgress, false, 'E-STOP teardown must be fully settled once SIGKILL completes');
                assert.deepEqual(status.pendingTeardownHandlers, []);
                assert.equal(lte.getState().status, 'stopped');
                assert.equal(lte.getState().pid, null);

                // Verify OS process is genuinely dead (ESRCH)
                let stillAlive = false;
                try {
                    process.kill(pid, 0);
                    stillAlive = true;
                } catch (err) {
                    assert.equal(err.code, 'ESRCH');
                }
                assert.equal(stillAlive, false, `Stubborn srsENB PID ${pid} survived E-STOP!`);
            } finally {
                lte.onModuleDestroy();
                for (const [k, v] of Object.entries(prevEnv)) {
                    if (v === undefined) delete process.env[k];
                    else process.env[k] = v;
                }
                sharedWaveletBusRegistry.clear();
                sharedHardwareSafetyService.resetForTest();
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it('aborts mid-flight XmassService.updateBoard register write on E-STOP and hard-blocks P1.RF_EN hardware arming fail-closed (501)', async () => {
            sharedHardwareSafetyService.resetForTest();
            const prevRxOnly = process.env.OSMOTRON_SAFE_RX_ONLY;
            process.env.OSMOTRON_SAFE_RX_ONLY = 'false';
            const xmass = new XmassService();
            try {
                assert.equal(xmass.getState().paHardwareControlImplemented, false);
                // Even with SAFE_RX_ONLY=false and containment confirmed, PA arming fails closed (501) until GPIO writes are wired
                const operatorActor = { sub: 'adv-op', roles: ['operator'] };
                await assert.rejects(
                    () => xmass.updateBoard({ rfContainmentConfirmed: true, p1: { rfEn: true } }, operatorActor),
                    (err) => err?.getStatus?.() === 501 && /not implemented/i.test(err.message),
                );
                assert.equal(xmass.getState().p1.rfEn, false);

                // Inject controlled async delay inside register write hook to simulate slow PCIe write
                let resumeWrite;
                let writeStarted;
                const startedPromise = new Promise((r) => { writeStarted = r; });
                xmass.applyHardwareRegistersIfPresent = async () => {
                    writeStarted();
                    await new Promise((r) => { resumeWrite = r; });
                };

                const boardPromise = xmass.updateBoard({
                    calPath: 2,
                });

                await startedPromise;
                // Fire Hardware E-STOP while updateBoard is awaiting hardware registers!
                await sharedHardwareSafetyService.triggerEmergencyStop('Mid-write E-STOP race');
                resumeWrite?.();

                await assert.rejects(
                    () => boardPromise,
                    (err) => err?.getStatus?.() === 409 && /E-STOP/i.test(err.message),
                );
                assert.equal(xmass.getState().p1.rfEn, false, 'PA must stay disarmed after mid-flight E-STOP');
                assert.equal(xmass.getState().p1.rfNoiseEn, false, 'Noise generator must be forced OFF after mid-flight E-STOP');
            } finally {
                xmass.onModuleDestroy();
                if (prevRxOnly === undefined) delete process.env.OSMOTRON_SAFE_RX_ONLY;
                else process.env.OSMOTRON_SAFE_RX_ONLY = prevRxOnly;
                sharedHardwareSafetyService.resetForTest();
            }
        });

        it('fails closed when OSMOTRON_SAFE_RX_ONLY and OSMOTRON_MAX_TX_GAIN_DB are unset, and blocks guest role from latch clear & RF TX', async () => {
            sharedHardwareSafetyService.resetForTest();
            const prevRxOnly = process.env.OSMOTRON_SAFE_RX_ONLY;
            const prevMaxTx = process.env.OSMOTRON_MAX_TX_GAIN_DB;
            delete process.env.OSMOTRON_SAFE_RX_ONLY;
            delete process.env.OSMOTRON_MAX_TX_GAIN_DB;
            const xmass = new XmassService();
            const lte = new LteService();
            try {
                // 1. Fail-closed defaults with no .env variables
                const status = sharedHardwareSafetyService.getStatus();
                assert.equal(status.safeRxOnly, true, 'safeRxOnly MUST default true (fail-closed) when unset');
                assert.equal(status.maxTxGainDb, 0, 'maxTxGainDb MUST default 0 dB when unset');
                assert.equal(status.txAllowed, false, 'txAllowed MUST default false when unset');

                // 2. Role guard rejects anonymous guest tokens, empty roles, and missing user while allowing operator/admin/user
                const guard = new OperatorRoleGuard();
                const makeCtx = (user) => ({
                    switchToHttp: () => ({ getRequest: () => ({ user }) }),
                });
                assert.equal(hasOperatorRole({ sub: 'g1', roles: ['guest'] }), false);
                assert.equal(hasOperatorRole({ sub: 'a1', roles: ['admin'] }), true);
                assert.equal(hasOperatorRole({ sub: 'o1', roles: ['operator'] }), true);
                assert.equal(hasOperatorRole({ sub: 'u1', roles: ['user'] }), true);

                assert.throws(() => guard.canActivate(makeCtx({ sub: 'g1', roles: ['guest'] })), (e) => e?.getStatus?.() === 403);
                assert.throws(() => guard.canActivate(makeCtx({ sub: 'g2', roles: [] })), (e) => e?.getStatus?.() === 403);
                assert.throws(() => guard.canActivate(makeCtx(undefined)), (e) => e?.getStatus?.() === 403);
                assert.equal(guard.canActivate(makeCtx({ sub: 'a1', roles: ['admin'] })), true);

                // 3. HardwareSafetyController protects clearLatch with OperatorRoleGuard while keeping triggerEstop open to any JWT session
                const clearGuards = Reflect.getMetadata('__guards__', HardwareSafetyController.prototype.clearLatch) || [];
                const estopGuards = Reflect.getMetadata('__guards__', HardwareSafetyController.prototype.triggerEstop) || [];
                assert.ok(clearGuards.includes(OperatorRoleGuard), 'POST /api/v1/safety/clear MUST require OperatorRoleGuard');
                assert.ok(!estopGuards.includes(OperatorRoleGuard), 'POST /api/v1/safety/estop MUST remain callable by any authenticated session');

                // 4. XmassController & LteController reject guest tokens on TX-authorizing requests
                const xmassCtrl = new XmassController(xmass);
                await assert.rejects(
                    () => xmassCtrl.updateBoard({ user: { sub: 'g1', roles: ['guest'] } }, { p1: { rfEn: true }, rfContainmentConfirmed: true }),
                    (e) => e?.getStatus?.() === 403 && /guest/i.test(e.message),
                );
                const lteCtrl = new LteController(lte);
                lte.updateConfig({ backend: 'soapy-usdr' });
                await assert.rejects(
                    () => lteCtrl.start({ user: { sub: 'g1', roles: ['guest'] } }, { rfContainmentConfirmed: true }),
                    (e) => e?.getStatus?.() === 403 && /guest/i.test(e.message),
                );
            } finally {
                xmass.onModuleDestroy();
                lte.onModuleDestroy();
                if (prevRxOnly === undefined) delete process.env.OSMOTRON_SAFE_RX_ONLY;
                else process.env.OSMOTRON_SAFE_RX_ONLY = prevRxOnly;
                if (prevMaxTx === undefined) delete process.env.OSMOTRON_MAX_TX_GAIN_DB;
                else process.env.OSMOTRON_MAX_TX_GAIN_DB = prevMaxTx;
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

        it('retains teardown lock, process handles, and bus claims across LTE/uSDR/xMASS until OS exit is observed, and retries SIGKILL on subsequent E-STOP', async () => {
            sharedHardwareSafetyService.resetForTest();
            sharedWaveletBusRegistry.clear();
            sharedHardwareSafetyService.setHandlerTimeoutForTest(90);

            const makeStuckProc = (pid, emitEpermOnSigterm = false) => {
                const emitter = new EventEmitter();
                emitter.pid = pid;
                emitter.exitCode = null;
                emitter.signalCode = null;
                emitter.signals = [];
                emitter.kill = (sig) => {
                    emitter.signals.push(sig);
                    if (emitEpermOnSigterm && sig === 'SIGTERM') {
                        const err = Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' });
                        queueMicrotask(() => emitter.emit('error', err));
                        return false;
                    }
                    return true;
                };
                return emitter;
            };

            const lte = new LteService();
            const usdr = new UsdrService(lte);
            const xmass = new XmassService();
            lte.setEmergencyKillDelayForTest(25);
            usdr.setEmergencyKillDelayForTest(25);
            xmass.setEmergencyKillDelayForTest(25);

            // Emit EPERM error on SIGTERM to prove signal-delivery errors on live PIDs
            // NEVER settle teardown, skip SIGKILL escalation, or discard handles/bus claims!
            const stuckLte = makeStuckProc(41001, true);
            const stuckUsdr = makeStuckProc(41002, true);
            const stuckXmass = makeStuckProc(41003, true);

            try {
                // Simulate active processes stuck in uninterruptible driver I/O (ignoring SIGTERM and SIGKILL)
                lte.child = stuckLte;
                lte.status = 'running';
                sharedWaveletBusRegistry.claim('pci/dev/usdr0', '4G LTE srsENB');

                usdr.child = stuckUsdr;
                usdr.status = 'streaming';
                sharedWaveletBusRegistry.claim('pci/dev/usdr1', 'Passive RX Analyzer (uSDR)');

                xmass.hardwareProc = stuckXmass;
                xmass.spectrumState.active = true;
                sharedWaveletBusRegistry.claim('pci/dev/usdr2', 'xMASS PCIe Spectrum');

                // First E-STOP: response returns after 90ms timeout, yet ALL 3 handlers MUST remain pending!
                const afterFirst = await sharedHardwareSafetyService.triggerEmergencyStop('Driver D-state stuck E-STOP');
                assert.equal(afterFirst.estopLatched, true);
                assert.equal(afterFirst.estopInProgress, true, 'Teardown lock MUST stay active while processes have not exited');
                assert.ok(afterFirst.pendingTeardownHandlers.includes('LteService'));
                assert.ok(afterFirst.pendingTeardownHandlers.includes('UsdrService'));
                assert.ok(afterFirst.pendingTeardownHandlers.includes('XmassService'));

                // All three must have escalated SIGTERM -> SIGKILL
                assert.deepEqual(stuckLte.signals, ['SIGTERM', 'SIGKILL']);
                assert.deepEqual(stuckUsdr.signals, ['SIGTERM', 'SIGKILL']);
                assert.deepEqual(stuckXmass.signals, ['SIGTERM', 'SIGKILL']);

                // Handles, non-stopped statuses, and bus claims MUST remain retained
                assert.equal(lte.child, stuckLte);
                assert.equal(lte.getState().status, 'stopping');
                assert.equal(sharedWaveletBusRegistry.getHolder('pci/dev/usdr0'), '4G LTE srsENB');

                assert.equal(usdr.child, stuckUsdr);
                assert.equal(usdr.getState().status, 'stopping');
                assert.equal(sharedWaveletBusRegistry.getHolder('pci/dev/usdr1'), 'Passive RX Analyzer (uSDR)');

                assert.equal(xmass.hardwareProc, stuckXmass);
                assert.equal(xmass.getState().spectrumStream.active, true);
                assert.equal(sharedWaveletBusRegistry.getHolder('pci/dev/usdr2'), 'xMASS PCIe Spectrum');

                // Latch clear MUST still be rejected with 409 Conflict
                assert.throws(
                    () => sharedHardwareSafetyService.clearSafetyLatch(),
                    (e) => e?.getStatus?.() === 409 && /LteService/i.test(e.message),
                );

                // Second E-STOP MUST retry SIGKILL immediately against the retained handles
                await sharedHardwareSafetyService.triggerEmergencyStop('Retry E-STOP on stuck drivers');
                assert.equal(stuckLte.signals.filter((s) => s === 'SIGKILL').length, 2, 'Retry E-STOP must re-send SIGKILL to LTE');
                assert.equal(stuckUsdr.signals.filter((s) => s === 'SIGKILL').length, 2, 'Retry E-STOP must re-send SIGKILL to uSDR');
                assert.equal(stuckXmass.signals.filter((s) => s === 'SIGKILL').length, 2, 'Retry E-STOP must re-send SIGKILL to xMASS');

                // Now confirm OS process exit on all three -> handles, bus claims, and teardown locks finally clear
                for (const proc of [stuckLte, stuckUsdr, stuckXmass]) {
                    proc.signalCode = 'SIGKILL';
                    proc.emit('exit', null, 'SIGKILL');
                }
                await sleep(25);

                const settled = sharedHardwareSafetyService.getStatus();
                assert.equal(settled.estopInProgress, false, 'Teardown lock must clear once all OS exits are confirmed');
                assert.deepEqual(settled.pendingTeardownHandlers, []);
                assert.equal(lte.getState().status, 'stopped');
                assert.equal(usdr.getState().status, 'stopped');
                assert.equal(xmass.getState().spectrumStream.active, false);
                assert.equal(sharedWaveletBusRegistry.listClaims().length, 0);

                const cleared = sharedHardwareSafetyService.clearSafetyLatch();
                assert.equal(cleared.estopLatched, false);
            } finally {
                // Ensure stuck emitters settle if an assertion failed mid-test
                for (const proc of [stuckLte, stuckUsdr, stuckXmass]) {
                    if (proc.signalCode === null) {
                        proc.signalCode = 'SIGKILL';
                        proc.emit('exit', null, 'SIGKILL');
                    }
                }
                xmass.onModuleDestroy();
                usdr.onModuleDestroy();
                lte.onModuleDestroy();
                sharedWaveletBusRegistry.clear();
                sharedHardwareSafetyService.resetForTest();
            }
        });

        it('authorizes LTE soapy-usdr inside the serialized start operation even if config switches from loopback while discovery is in flight', async () => {
            sharedHardwareSafetyService.resetForTest();
            const prevRxOnly = process.env.OSMOTRON_SAFE_RX_ONLY;
            process.env.OSMOTRON_SAFE_RX_ONLY = 'false';
            const lte = new LteService();
            const lteCtrl = new LteController(lte);
            try {
                // 1. Start in Zero-RF loopback backend
                lte.updateConfig({ backend: 'zmq-loopback' });

                // 2. Hold serializer inside an in-flight discovery operation
                let releaseDiscover;
                let discoverStarted;
                const discoverStartedP = new Promise((r) => { discoverStarted = r; });
                lte.discoverHardwareUnlocked = async () => {
                    discoverStarted();
                    await new Promise((r) => { releaseDiscover = r; });
                    return lte.getState();
                };
                const discoverPromise = lte.discoverHardware();
                await discoverStartedP;

                // 3. Guest submits /api/v1/lte/start while backend is STILL zmq-loopback (queues behind discovery)
                const guestStartPromise = lteCtrl.start(
                    { user: { sub: 'guest-race', roles: ['guest'] } },
                    { rfContainmentConfirmed: true },
                );

                // 4. While discovery is still awaiting, switch config to physical soapy-usdr
                lte.updateConfig({ backend: 'soapy-usdr' });

                // 5. Release discovery -> queued guest start MUST evaluate role against soapy-usdr and reject 403!
                releaseDiscover?.();
                await discoverPromise;
                await assert.rejects(
                    () => guestStartPromise,
                    (e) => e?.getStatus?.() === 403 && /guest/i.test(e.message),
                );
                assert.equal(lte.getState().status, 'stopped');

                // 6. Also verify updateConfig is blocked (409) while an operator launch is awaiting checkEpcStatus()
                let releaseEpc;
                let epcStarted;
                const epcStartedP = new Promise((r) => { epcStarted = r; });
                lte.updateConfig({ backend: 'zmq-loopback' });
                const dir = mkdtempSync(join(tmpdir(), 'osmotron-lte-toctou-'));
                const fakeBin = join(dir, 'srsenb');
                writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
                chmodSync(fakeBin, 0o755);
                writeFileSync(join(dir, 'enb.conf'), '');
                writeFileSync(join(dir, 'sib.conf'), '');
                writeFileSync(join(dir, 'rb.conf'), '');
                const prevSrsBin = process.env.SRS_ENB_BIN;
                const prevSrsConf = process.env.SRS_CONFIG_DIR;
                process.env.SRS_ENB_BIN = fakeBin;
                process.env.SRS_CONFIG_DIR = dir;
                try {
                    lte.checkEpcStatus = async () => {
                        epcStarted();
                        await new Promise((r) => { releaseEpc = r; });
                    };
                    const launchP = lteCtrl.start(
                        { user: { sub: 'guest-loopback', roles: ['guest'] } },
                        {},
                    );
                    await epcStartedP;
                    assert.throws(
                        () => lte.updateConfig({ backend: 'soapy-usdr' }),
                        (e) => e?.getStatus?.() === 409,
                    );
                    releaseEpc?.();
                    await launchP;
                } finally {
                    releaseEpc?.();
                    await lte.stop();
                    if (prevSrsBin === undefined) delete process.env.SRS_ENB_BIN;
                    else process.env.SRS_ENB_BIN = prevSrsBin;
                    if (prevSrsConf === undefined) delete process.env.SRS_CONFIG_DIR;
                    else process.env.SRS_CONFIG_DIR = prevSrsConf;
                    rmSync(dir, { recursive: true, force: true });
                }
            } finally {
                lte.onModuleDestroy();
                if (prevRxOnly === undefined) delete process.env.OSMOTRON_SAFE_RX_ONLY;
                else process.env.OSMOTRON_SAFE_RX_ONLY = prevRxOnly;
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
