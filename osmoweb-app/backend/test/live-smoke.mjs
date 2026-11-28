import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import WebSocket from 'ws';
import { buildAttachGsmtapTestSequence } from './helpers/gsmtap-fixtures.mjs';

const base = (process.env.OSMOWEB_URL || 'http://localhost:4000').replace(/\/+$/, '');
const wsBase = base.replace(/^http/, 'ws');

function pass(msg) {
    console.log(`PASS: ${msg}`);
}

async function run() {
    // 1. Health & Security headers
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200, 'GET /api/health must be 200');
    assert.equal(health.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(health.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    pass('Health endpoint + COOP/COEP + security headers');

    // 2. Unauthenticated rejection across all protected API surfaces
    for (const path of [
        '/api/v1/ai/status',
        '/api/v1/xmass/state',
        '/api/v1/xmass/profiles',
        '/api/v1/core/overview',
        '/api/v1/core/subscribers',
        '/api/v1/signaling/status',
        '/api/v1/signaling/events',
        '/api/v1/signaling/pcap',
        '/api/v1/lte/state',
        '/api/v1/usdr/state',
        '/api/v1/safety/status',
    ]) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 401, `Unauth ${path} must return 401 (got ${res.status})`);
    }
    pass('Unauthenticated requests rejected with 401 across AI, xMASS, Core Ops, Signaling, LTE, uSDR, and Safety');

    // 3. Guest JWT session
    const guestRes = await fetch(`${base}/api/auth/guest`, { method: 'POST' });
    assert.equal(guestRes.status, 201);
    const cookie = (guestRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie && cookie.includes('='), 'Guest login must issue JWT cookie');
    const hdrs = { Cookie: cookie, 'Content-Type': 'application/json' };
    pass('Guest JWT cookie issued');

    // 4. xMASS PA safety interlock (zero-RF safe — never arms PA!)
    const xState = await (await fetch(`${base}/api/v1/xmass/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(xState.p1.rfEn, false, 'xMASS P1.RF_EN must default OFF');
    const paBlocked = await fetch(`${base}/api/v1/xmass/board`, {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({ p1: { rfEn: true } }),
    });
    assert.equal(paBlocked.status, 400, 'Arming PA without containment confirmation must return 400');

    // Phase 5 turnkey profile switch + zero-RF factory cal check (zero fake data in standby)
    const calProfRes = await fetch(`${base}/api/v1/xmass/profile/zero-rf-factory-cal`, {
        method: 'POST',
        headers: { Cookie: cookie },
    });
    assert.equal(calProfRes.status, 201);
    const calProfState = await calProfRes.json();
    assert.equal(calProfState.p1.rfEn, false);
    assert.equal(calProfState.activeProfileId, 'zero-rf-factory-cal');
    assert.equal(calProfState.calPath, 3);
    if (calProfState.mode === 'standby') {
        assert.equal(calProfState.lastCalAudit, null, 'Standby mode must not fabricate calibration data');
        const calBlocked = await fetch(`${base}/api/v1/xmass/calibrate`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ calSource: 'LO' }),
        });
        assert.equal(calBlocked.status, 400, 'Calibration without PCIe hardware must return 400');

        const specBlocked = await fetch(`${base}/api/v1/xmass/spectrum/start`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ slot: 'B', channel: 'rx' }),
        });
        assert.equal(specBlocked.status, 400, 'xMASS spectrum stream without PCIe hardware must return 400');
    }

    const restoreProfRes = await fetch(`${base}/api/v1/xmass/profile/gsm-tri-rat-guard`, {
        method: 'POST',
        headers: { Cookie: cookie },
    });
    assert.equal(restoreProfRes.status, 201);
    const restoredState = await restoreProfRes.json();
    assert.equal(restoredState.p1.rfEn, false);
    assert.equal(restoredState.activeProfileId, 'gsm-tri-rat-guard');
    pass('xMASS P1.RF_EN hardware PA interlock, real-hardware-only guards & multi-RAT zero-RF profiles enforced');

    // 5. /wsdr/spectrum WS Origin & Auth gate
    await new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/wsdr/spectrum`, { headers: { Origin: 'https://evil.example' } });
        ws.on('close', (code) => {
            try {
                assert.equal(code, 1008);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        ws.on('error', () => {});
    });
    pass('/wsdr/spectrum rejects disallowed Origin with 1008');

    // 6. Live 5-daemon Osmocom Core overview + HLR CRUD + cleanup
    const ovRes = await fetch(`${base}/api/v1/core/overview`, { headers: { Cookie: cookie } });
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.onlineCount, 5, `Expected 5/5 Osmocom daemons online, got ${ov.onlineCount}/${ov.totalCount}`);
    assert.equal(ov.plmn.mcc, '901');
    assert.equal(ov.plmn.mnc, '70');
    assert.equal(ov.plmn.emergencyCallsAllowed, false);
    pass('All 5 Osmocom daemons online (PLMN 901-70, RACH EMERG 0)');

    // VTY injection guard
    const inj = await fetch(`${base}/api/v1/core/subscribers`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ imsi: '901700001\nexit', algorithm: 'none' }),
    });
    assert.equal(inj.status, 400);
    pass('Core HLR rejects VTY newline injection (400)');

    // Safe create -> list -> update -> delete smoke cycle
    const smokeImsi = '901709999999991';
    await fetch(`${base}/api/v1/core/subscribers/${smokeImsi}`, { method: 'DELETE', headers: { Cookie: cookie } });
    try {
        const cr = await fetch(`${base}/api/v1/core/subscribers`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ imsi: smokeImsi, msisdn: '9991', algorithm: 'none' }),
        });
        assert.equal(cr.status, 201);
        const created = await cr.json();
        assert.equal(created.imsi, smokeImsi);
        assert.equal(created.msisdn, '9991');
        assert.ok(!('imei' in created) || !/^-+$/.test(created.imei), 'Dashed IMEI placeholder should be filtered');

        const up = await fetch(`${base}/api/v1/core/subscribers/${smokeImsi}`, {
            method: 'PUT',
            headers: hdrs,
            body: JSON.stringify({ msisdn: '9992' }),
        });
        assert.equal(up.status, 200);
        const updated = await up.json();
        assert.equal(updated.msisdn, '9992');
    } finally {
        const del = await fetch(`${base}/api/v1/core/subscribers/${smokeImsi}`, {
            method: 'DELETE',
            headers: { Cookie: cookie },
        });
        assert.equal(del.status, 200);
    }
    pass('Live OsmoHLR CRUD cycle passed and cleaned up');

    // 7. Phase 4 Live GSMTAP UDP :4729 capture, /wsdr/signaling auth gate & Wireshark PCAP export
    await new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/wsdr/signaling`, { headers: { Origin: 'https://evil.example' } });
        ws.on('close', (code) => {
            try {
                assert.equal(code, 1008);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        ws.on('error', () => {});
    });
    pass('/wsdr/signaling rejects disallowed Origin with 1008');

    const sigStatus = await (await fetch(`${base}/api/v1/signaling/status`, { headers: { Cookie: cookie } })).json();
    assert.equal(sigStatus.listening, true, `Expected GSMTAP UDP listener active: ${JSON.stringify(sigStatus)}`);
    assert.equal(sigStatus.abisTapEnabled, true, 'Expected OSMO_GSMTAP_ABIS_TAP=true');

    // Confirm removed /api/v1/signaling/demo endpoint returns 404
    const demoRemoved = await fetch(`${base}/api/v1/signaling/demo`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({}),
    });
    assert.equal(demoRemoved.status, 404, 'Removed /api/v1/signaling/demo must return 404');

    // Send a real UDP GSMTAP v2 packet (Location Updating Request) to 127.0.0.1:4729 and verify decode + PCAP
    const udpPkt = buildAttachGsmtapTestSequence('901708888888881', 975)[3];
    await new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        sock.send(udpPkt, sigStatus.bindPort, sigStatus.bindHost, (err) => {
            sock.close();
            if (err) reject(err);
            else resolve();
        });
    });
    await new Promise((r) => setTimeout(r, 120));

    const sigEvents = await (
        await fetch(`${base}/api/v1/signaling/events?search=901708888888881`, { headers: { Cookie: cookie } })
    ).json();
    assert.ok(sigEvents.events.length >= 1, 'Expected live UDP GSMTAP packet to be decoded in ring buffer');
    assert.equal(sigEvents.events[0].imsi, '901708888888881');
    assert.equal(sigEvents.events[0].messageType, 'Location Updating Request');

    const pcapRes = await fetch(`${base}/api/v1/signaling/pcap?search=901708888888881`, { headers: { Cookie: cookie } });
    assert.equal(pcapRes.status, 200);
    const pcapBuf = Buffer.from(await pcapRes.arrayBuffer());
    assert.equal(pcapBuf.readUInt32LE(0), 0xa1b2c3d4, 'PCAP download must have valid libpcap v2.4 magic');

    await fetch(`${base}/api/v1/signaling/clear`, { method: 'POST', headers: { Cookie: cookie } });
    pass('Live GSMTAP UDP :4729 capture -> L3 IMSI decode -> Wireshark .pcap export verified and cleared');

    // 8. Phase 6 4G LTE (srsenb) Wavelet SoapyUSDR probe, /wsdr/lte auth gate & RF interlock (zero RF!)
    await new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/wsdr/lte`, { headers: { Origin: 'https://evil.example' } });
        ws.on('close', (code) => {
            try {
                assert.equal(code, 1008);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        ws.on('error', () => {});
    });
    pass('/wsdr/lte rejects disallowed Origin with 1008');

    const lteState = await (await fetch(`${base}/api/v1/lte/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(lteState.status, 'stopped', 'LTE eNB must start stopped by default');
    assert.equal(lteState.rfRadiating, false);
    assert.equal(lteState.toolchain.srsenb, true, 'Expected host /usr/local/bin/srsenb detected');
    assert.ok(
        lteState.waveletDevices.every((d) => d.id.startsWith('usdr:')),
        'LTE hardware list must strictly contain Wavelet driver=usdr devices only',
    );
    const origLteBackend = lteState.config.backend;
    if (origLteBackend !== 'soapy-usdr') {
        await fetch(`${base}/api/v1/lte/config`, {
            method: 'PUT',
            headers: hdrs,
            body: JSON.stringify({ backend: 'soapy-usdr' }),
        });
    }
    const lteBlocked = await fetch(`${base}/api/v1/lte/start`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ rfContainmentConfirmed: false }),
    });
    assert.equal(lteBlocked.status, 400, 'Starting physical LTE RF without containment confirmation must return 400');
    if (origLteBackend !== 'soapy-usdr') {
        await fetch(`${base}/api/v1/lte/config`, {
            method: 'PUT',
            headers: hdrs,
            body: JSON.stringify({ backend: origLteBackend }),
        });
    }
    pass(`4G LTE srsENB v${lteState.toolchain.srsenbVersion ?? '?'} ready (${lteState.waveletDevices.length} Wavelet USDR detected, RF interlock enforced)`);

    // 9. Phase 7 Zero-RF Passive Wavelet uSDR RX Spectrum & Deep RFIC smoke (RX-only, zero TX)
    await new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/wsdr/usdr`, { headers: { Origin: 'https://evil.example' } });
        ws.on('close', (code) => {
            try {
                assert.equal(code, 1008);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        ws.on('error', () => {});
    });
    pass('/wsdr/usdr rejects disallowed Origin with 1008');

    const usdrState = await (await fetch(`${base}/api/v1/usdr/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(usdrState.txCapable, false, 'Passive RX analyzer must report txCapable=false');
    if (usdrState.devices.length > 0 && usdrState.pythonSoapyReady) {
        let gotFrame = null;
        const rxWs = new WebSocket(`${wsBase}/wsdr/usdr`, {
            headers: { Origin: base, Cookie: cookie },
        });
        await new Promise((resolve) => rxWs.once('open', resolve));
        rxWs.on('message', (raw) => {
            try {
                const msg = JSON.parse(String(raw));
                if (msg?.type === 'SPECTRUM_FRAME' && msg.frame?.fftSize === 512) {
                    gotFrame = msg.frame;
                }
            } catch {
                // ignore
            }
        });
        try {
            const started = await fetch(`${base}/api/v1/usdr/rx/start`, { method: 'POST', headers: { Cookie: cookie } });
            assert.equal(started.status, 201, 'Starting zero-RF passive RX on physical Wavelet uSDR must succeed');
            const deadline = Date.now() + 5000;
            while (!gotFrame && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 100));
            }
            assert.ok(gotFrame, 'Expected live 512-pt FFT SPECTRUM_FRAME from physical Wavelet uSDR');
            assert.equal(gotFrame.source, 'usdr');
            assert.equal(gotFrame.binsDb.length, 512);
        } finally {
            await fetch(`${base}/api/v1/usdr/rx/stop`, { method: 'POST', headers: { Cookie: cookie } });
            rxWs.close();
        }
        pass(`Live Zero-RF Passive Wavelet uSDR RX FFT verified (${gotFrame.centerFreqHz / 1e6} MHz · Peak ${gotFrame.peakDbfs} dBFS · SNR ${gotFrame.snrDb} dB)`);
    }

    // 10. Hardware Safety Kernel & E-STOP drill (zero-RF safe)
    const safety0Res = await fetch(`${base}/api/v1/safety/status`, { headers: { Cookie: cookie } });
    assert.equal(safety0Res.status, 200, `GET /api/v1/safety/status must return 200 (got ${safety0Res.status})`);
    const safety0 = await safety0Res.json();
    assert.equal(safety0.estopLatched, false, 'E-STOP must start unlatched');
    assert.equal(safety0.thermalTripped, false, 'Thermal cutoff must start unlatched');
    assert.ok(safety0.thermalCutoffC <= 80, 'Thermal cutoff ceiling must be <= 80 C');

    const estopRes = await fetch(`${base}/api/v1/safety/estop`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ reason: 'live-smoke E-STOP drill' }),
    });
    assert.equal(estopRes.status, 201);
    const estopState = await estopRes.json();
    assert.equal(estopState.estopLatched, true);
    assert.equal(estopState.txAllowed, false);

    const clearRes = await fetch(`${base}/api/v1/safety/clear`, {
        method: 'POST',
        headers: { Cookie: cookie },
    });
    assert.equal(clearRes.status, 201);
    const clearedSafety = await clearRes.json();
    assert.equal(clearedSafety.estopLatched, false);
    pass(`Hardware Safety Kernel & E-STOP drill verified (safeRxOnly=${safety0.safeRxOnly}, maxTxGain=${safety0.maxTxGainDb} dB, thermalCutoff=${safety0.thermalCutoffC} °C)`);

    // 11. Local Nemotron VL endpoint reachability (non-mutating /models check)
    const aiStatus = await (await fetch(`${base}/api/v1/ai/status`, { headers: { Cookie: cookie } })).json();
    assert.equal(aiStatus.reachable, true, `Expected Nemotron VL reachable: ${JSON.stringify(aiStatus)}`);
    pass(`Nemotron VL reachable (${aiStatus.model})`);

    console.log('ALL LIVE SMOKE REGRESSION CHECKS PASSED!');
}

run().catch((err) => {
    console.error('LIVE SMOKE FAILED:', err);
    process.exit(1);
});
