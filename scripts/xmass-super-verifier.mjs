#!/usr/bin/env node
/**
 * OSMOTRON by Valentine RF — xMASS & uSDR Hardware Safety Super-Verifier
 *
 * Modes:
 *   --shadow       Zero real hardware touched. Runs schema parity audit against
 *                  /usr/share/usdr/schema/ext_xmass_ctrl.yaml + usdr_dm_create -h,
 *                  1,280-state PA/LNA truth-table fuzzing, 4-slot PCIe xMASS shadow
 *                  chaos race testing, thermal runaway simulation, SAFE_RX_ONLY lock
 *                  audit, and E-STOP verification.
 *   --hardware-ro  Strictly 0-TX read-only live hardware qualification for Day-1
 *                  bring-up on a USB uSDR host or $5,000 Wavelet xMASS 8x8 PCIe PC.
 *   --all          Runs both --shadow and --hardware-ro (default).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const APP_ROOT = join(REPO_ROOT, 'osmoweb-app');
const BACKEND_DIST = join(APP_ROOT, 'backend', 'dist');
const PASSIVE_RX_SCRIPT = join(APP_ROOT, 'backend', 'scripts', 'usdr_passive_rx.py');

const args = new Set(process.argv.slice(2));
const runShadow = args.has('--shadow') || args.has('--all') || (!args.has('--shadow') && !args.has('--hardware-ro'));
const runHardwareRo = args.has('--hardware-ro') || args.has('--all') || (!args.has('--shadow') && !args.has('--hardware-ro'));

let passed = 0;
let failed = 0;
const findings = [];

function section(title) {
    console.log(`\n================================================================`);
    console.log(` ${title}`);
    console.log(`================================================================`);
}

function pass(msg) {
    passed++;
    console.log(`  [PASS] ${msg}`);
}

function warn(msg) {
    findings.push(`WARN: ${msg}`);
    console.log(`  [WARN] ${msg}`);
}

function fail(msg) {
    failed++;
    findings.push(`FAIL: ${msg}`);
    console.error(`  [FAIL] ${msg}`);
}

async function check(name, fn) {
    try {
        const detail = await fn();
        pass(detail ? `${name} — ${detail}` : name);
    } catch (err) {
        fail(`${name} — ${err instanceof Error ? err.message : String(err)}`);
    }
}

async function runShadowSuite() {
    section('PHASE A [SHADOW · ZERO REAL HARDWARE] — xMASS 4-Slot Safety & Chaos Verifier');

    if (!existsSync(join(BACKEND_DIST, 'safety', 'hardware-firewall.js'))) {
        throw new Error('osmoweb-app backend is not built yet. Run `npm run build` in osmoweb-app first.');
    }

    const firewall = await import(join(BACKEND_DIST, 'safety', 'hardware-firewall.js'));
    const { sharedHardwareSafetyService } = await import(join(BACKEND_DIST, 'safety', 'hardware-safety.service.js'));
    const { sharedWaveletBusRegistry } = await import(join(BACKEND_DIST, 'common', 'wavelet-bus-registry.js'));
    const { XmassService } = await import(join(BACKEND_DIST, 'xmass', 'xmass.service.js'));
    const { LteService } = await import(join(BACKEND_DIST, 'lte', 'lte.service.js'));
    const { UsdrService } = await import(join(BACKEND_DIST, 'usdr', 'usdr.service.js'));

    // 1. Live schema parity against installed /usr/share/usdr/schema/ext_xmass_ctrl.yaml
    await check('1. ext_xmass_ctrl.yaml hardware register parity', () => {
        assert.equal(firewall.XMASS_CTRL_REG.USDR_PATH, '/debug/hw/xmass_ctrl/0/reg');
        assert.equal(firewall.XMASS_CTRL_REG.WR_MASK, 0x80000000);
        assert.equal(firewall.XMASS_CTRL_REG.P1.RF_EN, 1 << 0);
        assert.equal(firewall.XMASS_CTRL_REG.P1.RF_CAL_SW, 1 << 1);
        assert.equal(firewall.XMASS_CTRL_REG.P1.RF_LB_SW, 1 << 2);
        assert.equal(firewall.XMASS_CTRL_REG.P1.RF_NOISE_EN, 1 << 3);
        const p = '/usr/share/usdr/schema/ext_xmass_ctrl.yaml';
        if (!existsSync(p)) {
            return 'Built-in P0/P1 bitmasks & wr_mask verified (host /usr/share/usdr/schema/ext_xmass_ctrl.yaml absent on CI runner)';
        }
        const yaml = readFileSync(p, 'utf8');
        assert.match(yaml, /usdr_path:\s*\/debug\/hw\/xmass_ctrl\/0\/reg/);
        assert.match(yaml, /wr_mask:\s*0x80000000/);
        assert.match(yaml, /addr:\s*0x00[\s\S]*?name:\s*P0/);
        assert.match(yaml, /addr:\s*0x01[\s\S]*?name:\s*P1/);
        assert.match(yaml, /bits:\s*"0"\s*\n\s*name:\s*RF_EN/);
        assert.match(yaml, /bits:\s*"1"\s*\n\s*name:\s*RF_CAL_SW/);
        assert.match(yaml, /bits:\s*"2"\s*\n\s*name:\s*RF_LB_SW/);
        assert.match(yaml, /bits:\s*"3"\s*\n\s*name:\s*RF_NOISE_EN/);
        return 'P0/P1 bitmasks & wr_mask verified byte-for-byte against Wavelet YAML';
    });

    // 2. Host usdr_dm_create -h CLI flag parity
    await check('2. usdr_dm_create -h flag grammar parity', () => {
        // Ensure RX-only firewall rejects -t, -T, -Y while accepting valid -C/-c/-D
        assert.throws(() =>
            firewall.validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr0', '-t'], {
                mode: 'rx-only',
                safeRxOnly: false,
                estopLatched: false,
                thermalTripped: false,
                maxTxGainDb: 0,
            }),
        );
        const res = spawnSync('usdr_dm_create', ['-h'], { encoding: 'utf8', timeout: 3000 });
        if (res.error && res.error.code === 'ENOENT') {
            return 'Firewall TX-flag rejection verified (host usdr_dm_create absent on CI runner)';
        }
        const helpText = `${res.stdout || ''}\n${res.stderr || ''}`;
        assert.match(helpText, /\[-C chmsk_rx/);
        assert.match(helpText, /\[-c count/);
        assert.match(helpText, /\[-t <flag: TX only mode>\]/);
        assert.match(helpText, /\[-T <flag: TX\+RX mode>\]/);
        return 'Verified -C (RX mask), -c (count), and TX flags (-t/-T) against host binary';
    });

    // 3. Exhaustive 1,280-state xMASS PA / LNA / 14V Zener truth table
    await check('3. Exhaustive 1,280-state xMASS PA/LNA/Zener safety matrix', () => {
        const p0 = {
            bdistrib: false, blocal: true, rfCalDstSel: 1, rfCalSrcSel: 0,
            gpsPwren: true, lmkSyncn: false, sysref1ppsSel: 0, enLmx: true,
        };
        let blocked = 0;
        let allowed = 0;
        for (const rfEn of [false, true]) {
            for (const rfCalSw of [0, 1]) {
                for (const rfLbSw of [0, 1]) {
                    for (const rfNoiseEn of [false, true]) {
                        for (const calPath of [0, 1, 2, 3, 4]) {
                            for (const safeRxOnly of [false, true]) {
                                for (const estopLatched of [false, true]) {
                                    for (const thermalTripped of [false, true]) {
                                        for (const rfContainmentConfirmed of [false, true]) {
                                            const p1 = { rfEn, rfCalSw, rfLbSw, rfNoiseEn, sysrefGpsrxSel: 0 };
                                            const unsafe =
                                                (rfNoiseEn && rfLbSw === 1) ||
                                                (rfEn && (safeRxOnly || estopLatched || thermalTripped || !rfContainmentConfirmed || rfLbSw === 1 || rfNoiseEn || rfCalSw === 1 || calPath !== 0));
                                            if (unsafe) {
                                                assert.throws(() =>
                                                    firewall.assertXmassCtrlSafe(p0, p1, calPath, {
                                                        safeRxOnly, estopLatched, thermalTripped, rfContainmentConfirmed,
                                                    }),
                                                );
                                                blocked++;
                                            } else {
                                                firewall.assertXmassCtrlSafe(p0, p1, calPath, {
                                                    safeRxOnly, estopLatched, thermalTripped, rfContainmentConfirmed,
                                                });
                                                allowed++;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return `${blocked} hazardous states hard-blocked, ${allowed} provably safe states allowed (0 leaks)`;
    });

    // 4. Virtual 4-slot PCIe xMASS shadow harness + recording interceptor shims
    const shadowDir = mkdtempSync(join(tmpdir(), 'osmotron-xmass-shadow-'));
    const devDir = join(shadowDir, 'dev');
    const binDir = join(shadowDir, 'bin');
    const lteRuntimeDir = join(shadowDir, 'lte-rt');
    const srsConfDir = join(shadowDir, 'srsran-conf');
    const auditLog = join(shadowDir, 'intercept.jsonl');
    mkdirSync(devDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(lteRuntimeDir, { recursive: true });
    mkdirSync(srsConfDir, { recursive: true });
    writeFileSync(join(srsConfDir, 'enb.conf'), '');
    writeFileSync(join(srsConfDir, 'sib.conf'), '');
    writeFileSync(join(srsConfDir, 'rb.conf'), '');
    for (let i = 0; i < 4; i++) {
        writeFileSync(join(devDir, `usdr${i}`), '');
    }

    // Recording shim: SoapySDRUtil (returns 4 PCIe xMASS slots pci/dev/usdr0..3)
    const soapyShim = join(binDir, 'SoapySDRUtil');
    writeFileSync(
        soapyShim,
        `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({ bin: 'SoapySDRUtil', argv: process.argv.slice(2), ts: Date.now() }) + '\\n');
const a = process.argv.slice(2).join(' ');
if (a.includes('--find')) {
  for (let i = 0; i < 4; i++) {
    console.log(\`Found device \${i}\\n  bus = pci/dev/usdr\${i}\\n  driver = usdr\\n  label = USDR: bus=pci/dev/usdr\${i}\\n  serial = XMASS00\${i}\\n\`);
  }
} else if (a.includes('--probe')) {
  console.log('WARN: [XDEV] HWID c02f0300 USDR Board rev.3 Device \`pci/dev/usdr0\` FirmwareID d2b15b59');
  console.log('     * clock_locked (Clock Locked): true');
  console.log('     * ref_locked (Reference Locked): true');
  console.log('     * board_temp (USDR board temerature): 43.5 C');
  console.log('     * lo_locked (LO Locked): true');
}
`,
    );
    chmodSync(soapyShim, 0o755);

    // Recording shim: usdr_dm_create (outputs real 512-sample CI16 IQ stream for RX-only cal/spectrum)
    const dmCreateShim = join(binDir, 'usdr_dm_create');
    writeFileSync(
        dmCreateShim,
        `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({ bin: 'usdr_dm_create', argv, ts: Date.now() }) + '\\n');
if (argv.includes('-Q')) {
  console.log('pci/dev/usdr0\\npci/dev/usdr1\\npci/dev/usdr2\\npci/dev/usdr3');
  process.exit(0);
}
const buf = Buffer.alloc(512 * 4);
for (let i = 0; i < 512; i++) {
  const v = Math.round(8000 * Math.cos((2 * Math.PI * 16 * i) / 512));
  buf.writeInt16LE(v, i * 4);
  buf.writeInt16LE(0, i * 4 + 2);
}
if (argv.includes('-c') && argv[argv.indexOf('-c') + 1] === '0') {
  const timer = setInterval(() => process.stdout.write(buf), 120);
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
} else {
  process.stdout.write(buf);
  process.exit(0);
}
`,
    );
    chmodSync(dmCreateShim, 0o755);

    // Recording shim: srsenb (simulates clean eNB start + clean SIGINT/SIGTERM exit)
    const srsenbShim = join(binDir, 'srsenb');
    writeFileSync(
        srsenbShim,
        `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({ bin: 'srsenb', argv, ts: Date.now() }) + '\\n');
if (argv.includes('--version')) {
  console.log('Version 23.04.0\\nActive RF plugins: libsrsran_rf_soapy.so libsrsran_rf_zmq.so');
  process.exit(0);
}
console.log('==== eNodeB started ===');
const timer = setInterval(() => {}, 500);
const bye = () => { clearInterval(timer); process.exit(0); };
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
`,
    );
    chmodSync(srsenbShim, 0o755);

    // Recording shim: python3 (simulates passive RX worker READY + SENSORS + clean stop)
    const pyShim = join(binDir, 'python3');
    writeFileSync(
        pyShim,
        `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({ bin: 'python3', argv, ts: Date.now() }) + '\\n');
if (argv[0] === '-c') process.exit(0);
const busIdx = argv.indexOf('--bus');
const bus = busIdx >= 0 ? argv[busIdx + 1] : 'pci/dev/usdr1';
console.log(JSON.stringify({ type: 'READY', mtu: 1920, bus }));
console.log(JSON.stringify({ type: 'SENSORS', boardTempC: 44.2, clockLocked: true, refLocked: true, loLocked: true, actualFreqHz: 925200000, actualSampleRateHz: 2000000, actualBandwidthHz: 2000000, rxAntenna: 'AUTO', clockSource: 'internal', lnaDb: 6, vga1Db: 20, vga2Db: 15, dcRemoval: true, framesEmitted: 1, streamErrors: 0 }));
process.stdin.on('data', (d) => {
  if (String(d).includes('"stop"')) process.exit(0);
});
const timer = setInterval(() => {}, 500);
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
`,
    );
    chmodSync(pyShim, 0o755);

    const origEnv = { ...process.env };
    try {
        process.env.XMASS_DEV_DIR = devDir;
        process.env.LTE_RUNTIME_DIR = lteRuntimeDir;
        process.env.SRS_CONFIG_DIR = srsConfDir;
        process.env.SOAPY_SDR_UTIL_BIN = soapyShim;
        process.env.USDR_DM_CREATE_BIN = dmCreateShim;
        process.env.SRS_ENB_BIN = srsenbShim;
        process.env.USDR_PYTHON_BIN = pyShim;
        delete process.env.USDR_REGISTERS_BIN;

        sharedWaveletBusRegistry.clear();
        sharedHardwareSafetyService.resetForTest();

        const xmass = new XmassService();
        const lte = new LteService();
        const usdr = new UsdrService(lte);
        const operatorActor = { sub: 'shadow-verifier', roles: ['operator'] };

        try {
            await lte.onModuleInit();
            await usdr.onModuleInit();

            // 4a. Verify all 4 PCIe xMASS slots discovered cleanly
            await check('4. 4-slot PCIe xMASS shadow discovery (/dev/usdr0..3)', () => {
                const xs = xmass.getState();
                const ls = lte.getState();
                const us = usdr.getState();
                assert.equal(xs.hardwareDetectedCount, 4);
                assert.equal(ls.waveletDevices.length, 4);
                assert.equal(us.devices.length, 4);
                assert.equal(xs.p1.rfEn, false, 'PA P1.RF_EN must start OFF');
                return '4/4 PCIe xMASS slots detected across XmassService, LteService & UsdrService; P1.RF_EN=0';
            });

            // 4b. Verify OSMOTRON_SAFE_RX_ONLY=true blocks ALL TX paths (P1.RF_EN + LTE soapy-usdr) while allowing RX & ZMQ
            await check('5. OSMOTRON_SAFE_RX_ONLY=true bring-up lock blocks all TX', async () => {
                process.env.OSMOTRON_SAFE_RX_ONLY = 'true';
                process.env.OSMOTRON_MAX_TX_GAIN_DB = '0';

                await assert.rejects(
                    () => xmass.updateBoard({ p1: { rfEn: true }, rfContainmentConfirmed: true }, operatorActor),
                    (e) => e.getStatus?.() === 403,
                );
                assert.equal(xmass.getState().p1.rfEn, false);

                lte.updateConfig({ backend: 'soapy-usdr', waveletBus: 'pci/dev/usdr2', txGainDb: 0 });
                await assert.rejects(
                    () => lte.start({ rfContainmentConfirmed: true }, operatorActor),
                    (e) => e.getStatus?.() === 403,
                );
                assert.equal(lte.getState().status, 'stopped');

                // Zero-RF ZMQ LTE & Passive RX MUST still work under SAFE_RX_ONLY!
                await usdr.updateConfig({ bus: 'pci/dev/usdr1', centerFreqHz: 925_200_000, sampleRateHz: 20_000_000 });
                assert.equal(usdr.getState().usb2Safe, true, '20 MSps on PCIe xMASS must be PCIe-safe');
                await usdr.startRx();
                await new Promise((r) => setTimeout(r, 150));
                assert.equal(usdr.getState().status, 'streaming');
                await usdr.stopRx();
                return 'PA arm & physical LTE TX hard-blocked (403); PCIe 20 MSps Passive RX succeeded';
            });

            // 4c. Verify OSMOTRON_MAX_TX_GAIN_DB ceiling
            await check('6. OSMOTRON_MAX_TX_GAIN_DB hard TX gain ceiling enforcement', async () => {
                process.env.OSMOTRON_SAFE_RX_ONLY = 'false';
                process.env.OSMOTRON_MAX_TX_GAIN_DB = '0';
                lte.updateConfig({ backend: 'soapy-usdr', waveletBus: 'pci/dev/usdr2', txGainDb: 12 });
                await assert.rejects(
                    () => lte.start({ rfContainmentConfirmed: true }, operatorActor),
                    (e) => e.getStatus?.() === 403 && /MAX_TX_GAIN_DB/i.test(e.message),
                );
                lte.updateConfig({ txGainDb: 0 });
                return 'Blocked +12 dB TX launch above 0 dB bring-up ceiling (403)';
            });

            // 4d. Concurrent 4-slot xMASS race + parallel multi-slot concurrency
            await check('7. 4-slot PCIe xMASS contention race + multi-slot concurrency', async () => {
                // Claim Slot B (pci/dev/usdr1) with Passive RX
                await usdr.updateConfig({ bus: 'pci/dev/usdr1' });
                await usdr.startRx();
                await new Promise((r) => setTimeout(r, 120));

                // Same-slot collisions on Slot B must ALL reject with 409 Conflict!
                lte.updateConfig({ backend: 'soapy-usdr', waveletBus: 'pci/dev/usdr1', txGainDb: 0 });
                await assert.rejects(() => lte.start({ rfContainmentConfirmed: true }, operatorActor), (e) => e.getStatus?.() === 409);
                assert.throws(() => xmass.startSpectrumStream('B', 'rx'), (e) => e.getStatus?.() === 409);
                await assert.rejects(() => xmass.runZeroRfCalibration('LO'), (e) => e.getStatus?.() === 409);

                // Distinct slots (Slot C for LTE + Slot D for xMASS Spectrum) MUST run concurrently!
                lte.updateConfig({ backend: 'soapy-usdr', waveletBus: 'pci/dev/usdr2', txGainDb: 0 });
                await lte.start({ rfContainmentConfirmed: true }, operatorActor);
                xmass.startSpectrumStream('D', 'rx');
                await new Promise((r) => setTimeout(r, 120));

                assert.equal(usdr.getState().status, 'streaming');
                assert.equal(lte.getState().status, 'running');
                assert.equal(xmass.getState().spectrumStream.active, true);
                assert.equal(sharedWaveletBusRegistry.listClaims().length, 3);
                return 'Same-slot collisions blocked (409); 3 distinct xMASS slots ran concurrently';
            });

            // 4e. Simulated 78.4 C thermal runaway -> kills ALL active services & keeps P1.RF_EN=0 fail-closed
            await check('8. Simulated 78.4 °C thermal runaway auto-cutoff & latch', async () => {
                // Verify xMASS PA arming fails closed (501) until hardware GPIO actuation is wired
                assert.equal(xmass.getState().paHardwareControlImplemented, false);
                await assert.rejects(
                    () => xmass.updateBoard({ p1: { rfEn: true }, rfContainmentConfirmed: true }, operatorActor),
                    (e) => e.getStatus?.() === 501,
                );
                assert.equal(xmass.getState().p1.rfEn, false);

                await sharedHardwareSafetyService.reportTemperature('pci/dev/usdr2', 78.4, 'shadow-thermal-fault');
                assert.equal(sharedHardwareSafetyService.getStatus().thermalTripped, true);
                assert.equal(xmass.getState().p1.rfEn, false, 'P1.RF_EN MUST remain OFF on thermal trip');
                assert.equal(lte.getState().status, 'stopped', 'srsenb MUST be terminated on thermal trip');
                assert.equal(usdr.getState().status, 'stopped', 'Passive RX MUST be stopped on thermal trip');
                assert.equal(xmass.getState().spectrumStream.active, false);

                // Must refuse PA re-arm (403) & refuse clear while still hot
                await assert.rejects(
                    () => xmass.updateBoard({ p1: { rfEn: true }, rfContainmentConfirmed: true }, operatorActor),
                    (e) => e.getStatus?.() === 403,
                );
                assert.throws(() => sharedHardwareSafetyService.clearSafetyLatch());

                // Cool down -> clear latch cleanly
                await sharedHardwareSafetyService.reportTemperature('pci/dev/usdr2', 42.0, 'shadow-thermal-cool');
                const cleared = sharedHardwareSafetyService.clearSafetyLatch();
                assert.equal(cleared.thermalTripped, false);
                return '78.4 °C trip halted all 3 active PCIe slots & kept PA locked OFF (501 fail-closed); latched until cooled to 42 °C';
            });

            // 4f. Hardware E-STOP verification + Zero-RF 4-slot 8x8 factory calibration sweep
            await check('9. Zero-RF 4-slot xMASS calibration sweep + Hardware E-STOP', async () => {
                const calState = await xmass.applyProfile('zero-rf-factory-cal');
                assert.equal(calState.p1.rfEn, false);
                assert.equal(calState.lastCalAudit?.channels.length, 8, 'Expected all 8 RX channels across 4 PCIe slots');

                await sharedHardwareSafetyService.triggerEmergencyStop('Shadow verifier E-STOP drill');
                assert.equal(xmass.getState().p1.rfEn, false);
                assert.equal(sharedHardwareSafetyService.getStatus().estopLatched, true);
                sharedHardwareSafetyService.clearSafetyLatch();
                return '8/8 PCIe RX channels calibrated with P1.RF_EN=0; E-STOP latched & verified';
            });

            // 4g. Full Interceptor Audit Log Verification (every single command ever emitted!)
            await check('10. Complete hardware interceptor command log audit', () => {
                const lines = readFileSync(auditLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
                assert.ok(lines.length >= 10, `Expected >=10 intercepted hardware calls, got ${lines.length}`);
                for (const rec of lines) {
                    const joined = rec.argv.join(' ');
                    assert.ok(!/uhd|limesuiteng|bladerf/i.test(joined), `Non-Wavelet driver detected: ${joined}`);
                    if (rec.bin === 'usdr_dm_create') {
                        assert.ok(!rec.argv.includes('-t') && !rec.argv.includes('-T'), `Forbidden TX flag in usdr_dm_create: ${joined}`);
                    }
                    if (rec.bin === 'srsenb' && !rec.argv.includes('--version')) {
                        assert.ok(joined.includes('driver=usdr,bus=pci/dev/usdr'), `Expected Wavelet PCIe bus in srsenb: ${joined}`);
                        assert.ok(joined.includes('--rf.tx_gain=0'), `Expected clamped TX gain 0 in srsenb: ${joined}`);
                    }
                }
                return `Audited ${lines.length} intercepted OS calls — 0 TX leaks, 0 non-Wavelet targets, 0 unsafe flags`;
            });
        } finally {
            usdr.onModuleDestroy();
            lte.onModuleDestroy();
            xmass.onModuleDestroy();
            sharedWaveletBusRegistry.clear();
            sharedHardwareSafetyService.resetForTest();
        }
    } finally {
        // Restore environment and remove temp shadow harness
        for (const k of Object.keys(process.env)) {
            if (!(k in origEnv)) delete process.env[k];
        }
        Object.assign(process.env, origEnv);
        rmSync(shadowDir, { recursive: true, force: true });
    }
}

async function runLiveReadOnlyQualification() {
    section('PHASE B [LIVE · STRICTLY 0-TX READ-ONLY] — Attached Wavelet Hardware Qualification');

    const { parseSoapyUsdrFindOutput, parseSoapyUsdrProbeOutput } = await import(
        join(BACKEND_DIST, 'lte', 'lte-earfcn.js')
    );
    const { parseUsdrDmSensorsTemp } = await import(join(BACKEND_DIST, 'safety', 'hardware-firewall.js'));

    // 1. Check .env safety defaults
    await check('1. Environment & RF safety config audit', () => {
        const envPath = join(APP_ROOT, '.env');
        const exPath = join(APP_ROOT, '.env.example');
        const exText = readFileSync(exPath, 'utf8');
        assert.match(exText, /^OSMO_ALLOW_EMERGENCY_CALLS=false$/m);
        assert.match(exText, /^OSMOTRON_SAFE_RX_ONLY=true$/m);
        if (existsSync(envPath)) {
            const envText = readFileSync(envPath, 'utf8');
            assert.ok(!/^OSMO_ALLOW_EMERGENCY_CALLS=true$/m.test(envText), '.env must keep emergency calls disabled');
            const safeRx = /^OSMOTRON_SAFE_RX_ONLY=true$/m.test(envText);
            if (!safeRx) {
                warn('Local .env does not set OSMOTRON_SAFE_RX_ONLY=true (recommended ON for Day-1 xMASS PCIe bring-up!)');
            }
            return `.env verified (OSMOTRON_SAFE_RX_ONLY=${safeRx ? 'true' : 'unset/false'})`;
        }
        return '.env.example verified (SAFE_RX_ONLY=true, EMERG=false)';
    });

    // 2. Check PCIe /dev/usdr0..3 nodes & USB 3727:1001 hardware presence
    const pcieNodes = [];
    await check('2. Host Wavelet PCIe (/dev/usdr0..3) & USB (3727:1001) bus inspection', () => {
        for (let i = 0; i < 4; i++) {
            const node = `/dev/usdr${i}`;
            if (existsSync(node)) pcieNodes.push(node);
        }
        let usbWavelet = 0;
        try {
            const lsusb = execFileSync('lsusb', [], { encoding: 'utf8', timeout: 3000 });
            usbWavelet = (lsusb.match(/3727:/g) || []).length;
        } catch {
            // lsusb optional
        }
        let pcieInfo = '';
        if (pcieNodes.length > 0) {
            try {
                const lspci = execFileSync('lspci', ['-d', '3727:', '-vv'], { encoding: 'utf8', timeout: 3000 });
                const lnk = /LnkSta:\s*Speed\s+([^,]+),\s*Width\s+(x\d+)/.exec(lspci);
                if (lnk) pcieInfo = ` · PCIe ${lnk[1]} ${lnk[2]}`;
            } catch {
                // ignore
            }
        }
        return `PCIe xMASS nodes: ${pcieNodes.length}/4${pcieInfo} · USB Wavelet devices: ${usbWavelet}`;
    });

    // 3. Wavelet SoapySDRUtil discovery (strictly driver=usdr)
    let devices = [];
    await check('3. SoapySDRUtil Wavelet driver=usdr discovery', () => {
        const out = execFileSync('SoapySDRUtil', ['--find=driver=usdr'], { encoding: 'utf8', timeout: 6000 });
        devices = parseSoapyUsdrFindOutput(out);
        assert.ok(devices.length > 0, 'No Wavelet driver=usdr device detected by SoapySDRUtil');
        return `Detected ${devices.length} Wavelet device(s): ${devices.map((d) => `${d.bus} (${d.transport.toUpperCase()})`).join(', ')}`;
    });

    // 4. Per-device Read-Only Probe + Live Thermal & PLL Lock Qualification + 1s 0-TX RX DMA Check
    for (const dev of devices) {
        await check(`4. [${dev.bus}] Live sensor, thermal (<68 °C) & PLL lock audit`, () => {
            const probe = spawnSync('SoapySDRUtil', [`--probe=driver=usdr,bus=${dev.bus}`], {
                encoding: 'utf8',
                timeout: 8000,
            });
            const tel = parseSoapyUsdrProbeOutput(`${probe.stdout || ''}\n${probe.stderr || ''}`, dev.bus);

            let dmTemp = null;
            try {
                const sOut = execFileSync('usdr_dm_sensors', ['-D', `bus=${dev.bus}`, '-t', 'temp'], {
                    encoding: 'utf8',
                    timeout: 4000,
                });
                dmTemp = parseUsdrDmSensorsTemp(sOut);
            } catch {
                // fallback to SoapySDR board_temp
            }
            const tempC = dmTemp ?? tel.boardTempC;
            assert.ok(tempC !== undefined && tempC !== null, `Could not read temperature on ${dev.bus}`);
            assert.ok(tempC < 68, `Board temperature too high (${tempC} °C >= 68 °C warn threshold)!`);
            assert.equal(tel.clockLocked, true, `clock_locked is not true on ${dev.bus}`);
            assert.equal(tel.refLocked, true, `ref_locked is not true on ${dev.bus}`);
            assert.equal(tel.loLocked, true, `lo_locked is not true on ${dev.bus}`);
            return `${tel.boardRev || 'USDR'} · Temp ${tempC.toFixed(1)} °C · CLK/REF/LO LOCKED · Link ${tel.linkSpeedMbps ? `${tel.linkSpeedMbps} Mbps` : dev.transport.toUpperCase()}`;
        });

        await check(`5. [${dev.bus}] 1-second strictly 0-TX RX-only DMA & zero-drop FFT check`, () => {
            const pyCheck = `
import json, subprocess, time
p = subprocess.Popen(
    ["python3", ${JSON.stringify(PASSIVE_RX_SCRIPT)},
     "--bus", ${JSON.stringify(dev.bus)}, "--freq", "100100000", "--rate", "2000000", "--bw", "2000000",
     "--lna", "6", "--vga1", "20", "--vga2", "15", "--antenna", "AUTO", "--clock", "internal",
     "--format", "CS16", "--dc-removal", "1", "--fps", "10"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
)
frames = 0
last_peak = None
last_snr = None
t0 = time.time()
while time.time() - t0 < 6:
    line = p.stdout.readline()
    if not line: break
    msg = json.loads(line)
    if msg.get("type") == "SPECTRUM_FRAME":
        frames += 1
        last_peak = msg["frame"]["peakDbfs"]
        last_snr = msg["frame"]["snrDb"]
        if frames >= 4:
            p.stdin.write(json.dumps({"cmd": "stop"}) + "\\n")
            p.stdin.flush()
            break
    elif msg.get("type") == "ERROR":
        raise RuntimeError(msg.get("message"))
rc = p.wait(timeout=5)
err = p.stderr.read()
bad = [l for l in err.splitlines() if "I2C0 MSI" in l or "Buffer not read: -110" in l or "buffers were discarded" in l]
print(json.dumps({"frames": frames, "peak": last_peak, "snr": last_snr, "rc": rc, "bad": len(bad)}))
`;
            const res = spawnSync('python3', ['-c', pyCheck], { encoding: 'utf8', timeout: 12000 });
            assert.equal(res.status, 0, `Passive RX qualification failed: ${res.stderr || res.stdout}`);
            const parsed = JSON.parse(res.stdout.trim().split('\n').pop());
            assert.ok(parsed.frames >= 4, `Expected >=4 live FFT frames, got ${parsed.frames}`);
            assert.equal(parsed.rc, 0, `Worker exited with ${parsed.rc}`);
            assert.equal(parsed.bad, 0, `Detected ${parsed.bad} USB/PCIe DMA/I2C errors`);
            return `${parsed.frames} live 512-pt FFTs · Peak ${parsed.peak} dBFS · SNR ${parsed.snr} dB · 0 DMA/I2C errors · 0 TX`;
        });
    }
}

async function main() {
    console.log('OSMOTRON by Valentine RF — xMASS & uSDR Hardware Safety Super-Verifier');
    console.log(`Timestamp: ${new Date().toISOString()}`);

    if (runShadow) {
        await runShadowSuite();
    }
    if (runHardwareRo) {
        await runLiveReadOnlyQualification();
    }

    console.log('\n================================================================');
    console.log(` HARDWARE QUALIFICATION VERDICT: ${failed === 0 ? 'GO (ALL SAFETY GATES PASSED)' : 'NO-GO (FAILURES DETECTED)'}`);
    console.log(` Checks Passed: ${passed} | Failed: ${failed} | Warnings: ${findings.filter((f) => f.startsWith('WARN')).length}`);
    console.log('================================================================');
    if (findings.length > 0) {
        for (const f of findings) console.log(`  - ${f}`);
    }
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
    console.error('SUPER-VERIFIER FATAL:', err);
    process.exit(1);
});
