import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    createDeterministicBins,
    makeDefaultFixtureState,
    startOfflineHarness,
} from './harness/offline-console-harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function clickButton(page, pattern, selector = 'button, a') {
    const clicked = await page.evaluate((sel, pat) => {
        const re = new RegExp(pat, 'i');
        const els = Array.from(document.querySelectorAll(sel));
        const match = els.find((el) => {
            const st = window.getComputedStyle(el);
            return el.getClientRects().length > 0 && st.display !== 'none' && st.visibility !== 'hidden' && re.test((el.textContent || '').trim());
        });
        if (!match) return false;
        match.click();
        return true;
    }, selector, pattern);
    assert.ok(clicked, `Expected clickable element matching /${pattern}/i`);
}

async function waitForCondition(fn, message, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const res = await fn();
        if (res) return res;
        await sleep(35);
    }
    assert.fail(message);
}

describe('Phase II Closure — Frontend Adversarial Release Qualification (AQ01–AQ06)', () => {
    it('AQ01: Rejects stale lower stateVersion WS pushes and reconciles authoritative backend state on HTTP 409 conflict without auto-retry', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-AQ1', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.config.centerFreqHz = 100_100_000;
        fixtures.usdr.state.stateVersion = 5;
        fixtures.usdr.enforceExpectedVersion = true;

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(160);

            // 1. Apply valid edit (stateVersion 5 -> 6, freq -> 105.500 MHz)
            await page.evaluate(() => {
                const inp = document.querySelector('[data-testid="usdr-freq-input"]');
                inp.focus();
                inp.value = '105.500';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('blur', { bubbles: true }));
            });
            await waitForCondition(
                () => page.evaluate(() => document.querySelector('[data-testid="usdr-freq-input"]')?.value === '105.500'),
                'Expected freq input to settle at 105.500',
            );

            // 2. Inject stale WS USDR_STATE push with older stateVersion=3 & 99.900 MHz -> MUST be ignored!
            harness.broadcastWs('/wsdr/usdr', {
                type: 'USDR_STATE',
                state: {
                    ...fixtures.usdr.state,
                    stateVersion: 3,
                    config: { ...fixtures.usdr.state.config, centerFreqHz: 99_900_000 },
                },
            });
            await sleep(140);
            const afterStaleWs = await page.evaluate(() => document.querySelector('[data-testid="usdr-freq-input"]')?.value);
            assert.equal(afterStaleWs, '105.500', `Stale stateVersion WS message overwrote newer config: ${afterStaleWs}`);

            // 3. Simulate another client advancing backend to stateVersion=9 @ 107.200 MHz
            fixtures.usdr.state = {
                ...fixtures.usdr.state,
                stateVersion: 9,
                config: { ...fixtures.usdr.state.config, centerFreqHz: 107_200_000 },
            };

            harness.clearRequestLog();
            await page.evaluate(() => {
                const inp = document.querySelector('[data-testid="usdr-freq-input"]');
                inp.focus();
                inp.value = '106.000';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('blur', { bubbles: true }));
            });

            // Client sends expectedVersion=6 -> backend rejects 409 -> client reconciles read-only via GET /state to 107.200 MHz WITHOUT auto-retrying PUT!
            await waitForCondition(
                () => page.evaluate(() => document.querySelector('[data-testid="usdr-freq-input"]')?.value === '107.200'),
                'Client failed to reconcile authoritative backend state (107.200 MHz) after HTTP 409 conflict',
            );
            const putCount = harness.requestLog.filter((r) => r.path === '/api/v1/usdr/config' && r.method === 'PUT').length;
            const getCount = harness.requestLog.filter((r) => r.path === '/api/v1/usdr/state' && r.method === 'GET').length;
            assert.equal(putCount, 1, `Client illegally auto-retried rejected PUT mutation (${putCount} calls)`);
            assert.ok(getCount >= 1, 'Expected read-only GET /api/v1/usdr/state reconciliation after 409');
        } finally {
            await harness.close();
        }
    });

    it('AQ02: Mid-start E-STOP tears down delayed GSM start, reports backend E-STOP 500 failure truthfully, and ignores stale pre-E-STOP safety polls', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.safety.status.safeRxOnly = false;
        fixtures.safety.status.txAllowed = true;
        fixtures.safety.status.stateVersion = 2;

        const harness = await startOfflineHarness({ fixtures });
        try {
            // Part 1: Delayed OPEN_BTS mid-start E-STOP race
            const s1 = await harness.openConsolePage({
                workerMode: 'ready',
                openBtsDelayMs: 450,
                usbPresent: true,
            });
            const p1 = s1.page;
            await clickButton(p1, '2G GSM BTS', 'nav button, aside button');
            await sleep(120);
            await p1.evaluate(() => document.querySelector('.dropdown-trigger')?.click());
            await sleep(80);
            await p1.evaluate(() => {
                const cb = document.querySelector('input[type="checkbox"]');
                if (cb && !cb.checked) cb.click();
            });
            await sleep(80);

            // Click Start Transceiver (takes 450ms in OPEN_BTS), then hit E-STOP 100ms later!
            await p1.click('[data-testid="bts-toggle-btn"]');
            await sleep(100);
            await p1.click('[data-testid="global-estop-btn"]');

            // Wait past the 450ms delayed worker OPEN_BTS resolution
            await sleep(650);

            const btsBtnText = await p1.evaluate(() => document.querySelector('[data-testid="bts-toggle-btn"]')?.textContent || '');
            assert.doesNotMatch(btsBtnText, /Stop Transceiver/i, `Delayed GSM start illegally entered running state after E-STOP: "${btsBtnText}"`);
            const latchText = await p1.evaluate(() => document.querySelector('[data-testid="safety-latch-banner"]')?.textContent || '');
            assert.match(latchText, /LATCHED/i);
            await p1.close();

            // Part 2: Backend E-STOP HTTP 500 failure reports failed honestly and stays re-clickable
            fixtures.safety.status.estopLatched = false;
            fixtures.safety.status.tripReason = null;
            fixtures.safety.status.stateVersion = 10;
            fixtures.safety.estopHttpStatus = 500;

            const s2 = await harness.openConsolePage({ workerMode: 'ready' });
            const p2 = s2.page;
            await p2.click('[data-testid="global-estop-btn"]');
            await waitForCondition(
                () => p2.evaluate(() => /failed|500|rejected/i.test(document.body.innerText || '')),
                'Expected explicit backend E-STOP failure feedback on HTTP 500',
            );
            const falseLatch = await p2.evaluate(() => Boolean(document.querySelector('[data-testid="safety-latch-banner"]')));
            assert.equal(falseLatch, false, 'UI falsely displayed LATCHED banner after backend E-STOP failed with 500');

            // Recover endpoint and verify E-STOP button is immediately re-clickable and succeeds
            fixtures.safety.estopHttpStatus = 200;
            await p2.click('[data-testid="global-estop-btn"]');
            await waitForCondition(
                () => p2.evaluate(() => Boolean(document.querySelector('[data-testid="safety-latch-banner"]'))),
                'Re-clicking E-STOP after 500 failure did not latch cleanly',
            );
            await p2.close();
        } finally {
            await harness.close();
        }
    });

    it('AQ03: Enforces canonical hardware identity, excludes ZMQ loopback from physical hardware count, avoids fabricated GSM Obs, and marks missing Acq Unavailable', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-AQ3', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.canonicalDeviceId = 'wavelet:usb@1/4:USDR-AQ3';
        fixtures.usdr.state.sessionId = 'usdr-1-aq300001';
        fixtures.usdr.state.status = 'streaming';
        fixtures.lte.state.hardwareBacked = false;
        fixtures.lte.state.canonicalDeviceId = null;

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage({ usbPresent: false });
            await sleep(220);

            const overviewText = await page.evaluate(() => document.body.innerText || '');
            assert.match(overviewText, /1\s*\/\s*4\s*BOUND/, `Expected 1 / 4 physical hardware bound (excluding ZMQ loopback), got:\n${overviewText.slice(0, 600)}`);
            assert.match(overviewText, /SOFTWARE LOOPBACK/i, 'ZMQ loopback should be explicitly labeled SOFTWARE LOOPBACK');
            assert.match(overviewText, /wavelet:usb@1\/4:USDR-AQ3/, 'Canonical Wavelet device ID missing on Overview');

            const gsmCardText = await page.evaluate(() => {
                const card = Array.from(document.querySelectorAll('.recessed-well')).find((el) =>
                    /2G GSM WebUSB BTS/i.test(el.textContent || ''),
                );
                return card ? (card.textContent || '').replace(/\s+/g, ' ').trim() : '';
            });
            assert.ok(gsmCardText.length > 0, 'Expected 2G GSM WebUSB BTS source card on Overview');
            assert.match(gsmCardText, /Hardware absent/i, `Expected absent GSM hardware indicator, got: "${gsmCardText}"`);
            assert.doesNotMatch(gsmCardText, /Obs:\s*\d{2}:\d{2}:\d{2}/, `Absent GSM hardware fabricated live clock timestamp: "${gsmCardText}"`);
            assert.match(gsmCardText, /Obs:\s*Unavailable/i, `Expected Obs: Unavailable on absent GSM card, got: "${gsmCardText}"`);

            // Passive RX frame with missing acquisition timestamp (timestampMs: 0) -> must display Acq: Unavailable & dBFS (uncalibrated)
            await clickButton(page, 'Inspect Passive RX|Passive RX', 'button');
            await sleep(160);
            harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    canonicalDeviceId: 'wavelet:usb@1/4:USDR-AQ3',
                    sessionId: 'usdr-1-aq300001',
                    frameSeq: 42,
                    amplitudeUnit: 'dBFS',
                    calibrated: false,
                    centerFreqHz: 100_100_000,
                    sampleRateHz: 2_000_000,
                    fftSize: 512,
                    binsDb: createDeterministicBins(512, 256, -25, -92),
                    peakDbfs: -25,
                    rmsDbfs: -50,
                    noiseFloorDbfs: -92,
                    snrDb: 67,
                    dcOffsetDbfs: -76,
                    clipCount: 0,
                    timestampMs: 0,
                    acquisitionTimestampMs: null,
                },
            });
            await sleep(140);
            const specText = await page.evaluate(() => document.querySelector('[data-testid="spectrum-panel"]')?.textContent || '');
            assert.match(specText, /Acq:\s*Unavailable/i, `Missing acquisition timestamp was fabricated instead of Unavailable: "${specText}"`);
            assert.match(specText, /dBFS \(uncalibrated\)/i, 'Missing uncalibrated dBFS scale provenance');
            assert.match(specText, /Seq:\s*#42/i, 'Missing backend frame sequence number');
            assert.match(specText, /wavelet:usb@1\/4:USDR-AQ3/, 'Missing canonical device ID on spectrum provenance line');
        } finally {
            await harness.close();
        }
    });

    it('AQ04: Adversarial browser-side redaction blocks compound keys, zero-width Unicode, JWT, PEM, URL creds, spaced hex, and sensitive custom prompts before POST /api/v1/ai/analyze', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.signaling.events = [
            {
                seq: 1,
                timestamp: new Date().toISOString(),
                timestampMs: Date.now() - 1000,
                source: 'gsmtap-udp',
                direction: 'UL',
                gsmtapType: 'UM',
                channel: 'SDCCH/8',
                protocol: 'GSM MM',
                messageType: 'Location Updating Request',
                summary: 'IMSI=901-70-0000000042 MSISDN=+1-555-867-5309 TMSI=0xDEADBEEF Ki=00112233445566778899AABBCCDDEEFF raw=01 02 03 04 AA BB CC DD EE FF url=https://admin:hunter2@127.0.0.1:8000',
                category: 'mobility',
                severity: 'warn',
                arfcn: 975,
                timeslot: 1,
                subSlot: 0,
                frameNumber: 1200,
                signalDbm: -64,
                snrDb: 18,
                imsi: '90170\u200b0000000042',
                tmsi: '0xDEADBEEF',
                subscriberImsi: '901700000000099',
                simKi: 'FFEEDDCCBBAA99887766554433221100',
                pduHex: 'DE AD BE EF 01 02 03 04 05 06',
                cause: 'Location update',
                lengthBytes: 24,
                payloadHex: '01020304AABBCCDD',
            },
        ];
        fixtures.signaling.status.stats.totalCaptured = 1;
        fixtures.signaling.status.stats.bufferedCount = 1;

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();

            // 1. Trigger Call Flow RCA from Signaling & PCAP
            await clickButton(page, '^Diagnostics', 'nav button, aside button');
            await sleep(80);
            await clickButton(page, 'Signaling & PCAP', 'nav button, aside button');
            await sleep(200);

            harness.clearRequestLog();
            await clickButton(page, 'Call Flow RCA', 'button');
            const req1 = await waitForCondition(
                () => harness.requestLog.find((r) => r.path === '/api/v1/ai/analyze'),
                'Expected Signaling Call Flow RCA POST /api/v1/ai/analyze',
            );
            const body1 = JSON.stringify(req1.body);
            for (const secret of [
                '901700000000042',
                '901-70-0000000042',
                '901700000000099',
                '867-5309',
                'DEADBEEF',
                '00112233445566778899AABBCCDDEEFF',
                'FFEEDDCCBBAA99887766554433221100',
                'AA BB CC DD',
                '01020304AABBCCDD',
                'hunter2',
            ]) {
                assert.ok(!body1.includes(secret), `Secret leaked in Call Flow RCA request: "${secret}"`);
            }

            // 2. Submit sensitive custom prompt containing JWT + PEM + URL-encoded IMSI + benign frequency
            await sleep(250);
            harness.clearRequestLog();
            await page.evaluate(() => {
                const inp = document.querySelector('input[placeholder*="question" i], textarea');
                if (!inp) throw new Error('Copilot custom prompt input missing');
                inp.value = 'Check 100.100 MHz JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigToken987654 imsi%3D901700000000077 -----BEGIN PRIVATE KEY----- SECRETKEYDATA -----END PRIVATE KEY-----';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await clickButton(page, 'Run VL Analysis', 'button');
            const req2 = await waitForCondition(
                () => harness.requestLog.find((r) => r.path === '/api/v1/ai/analyze'),
                'Expected custom prompt POST /api/v1/ai/analyze',
            );
            const body2 = JSON.stringify(req2.body);
            assert.ok(!body2.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT leaked from custom prompt');
            assert.ok(!body2.includes('901700000000077'), 'URL-encoded IMSI leaked from custom prompt');
            assert.ok(!body2.includes('SECRETKEYDATA'), 'PEM private key leaked from custom prompt');
            assert.ok(body2.includes('100.100 MHz'), 'Benign frequency corrupted in custom prompt');
        } finally {
            await harness.close();
        }
    });

    it('AQ05: Copilot gain recommendations from LTE or xMASS sessions are strictly rejected and never mutate the GSM WASM worker', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.safety.status.safeRxOnly = false;
        fixtures.safety.status.txAllowed = true;
        fixtures.lte.state.status = 'running';
        fixtures.lte.state.sessionId = 'lte-aq05-sess';
        fixtures.ai.nextAnalyzeResult = {
            severity: 'medium',
            model: 'nemotron',
            apiUrl: 'http://127.0.0.1:8000/v1',
            latencyMs: 25,
            usedImage: false,
            triage: { summary: 'LTE gain check', rfSignalQuality: 'Nominal', transportHealth: 'OK' },
            visualFindings: [],
            correlations: [],
            hypotheses: [],
            recommendedActions: [
                {
                    id: 'lte-rx-gain-1',
                    label: 'Set LTE RX Gain 38 dB',
                    rationale: 'Test cross-source worker isolation',
                    kind: 'set_rx_gain',
                    params: { rxGainDb: 38 },
                    requiresHumanApproval: true,
                },
                {
                    id: 'lte-tx-gain-2',
                    label: 'Set LTE TX Gain -5 dB',
                    rationale: 'Test cross-source TX worker isolation',
                    kind: 'set_tx_gain',
                    params: { txGainDb: -5 },
                    requiresHumanApproval: true,
                },
            ],
        };

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage({ workerMode: 'ready', gainMode: 'verify', usbPresent: true });
            // Navigate to 4G LTE workspace so selectedSourceKey becomes 'lte-enb' while GSM worker is READY
            await clickButton(page, '4G LTE', 'nav button, aside button');
            await sleep(140);
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.clearPostedMessages());

            // Open RF Copilot from LTE context and run analysis
            await clickButton(page, 'RF Copilot', 'nav button, aside button');
            await sleep(140);
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForCondition(
                () => page.evaluate(() => /Set LTE RX Gain 38 dB/i.test(document.body.innerText || '')),
                'Expected LTE recommended actions to render in Copilot',
            );

            // Approve both recommendations -> BOTH MUST be rejected and send ZERO SET_RX_GAIN / SET_TX_GAIN to GSM worker!
            await page.click('[data-testid="approve-action-lte-rx-gain-1"]');
            await sleep(120);
            await page.click('[data-testid="approve-action-lte-tx-gain-2"]');
            await sleep(120);

            const body = await page.evaluate(() => document.body.innerText || '');
            assert.match(body, /only targets the 2G GSM WebUSB BTS worker/i, 'Expected explicit GSM-target isolation rejection');
            const gsmGainMsgs = await page.evaluate(() =>
                window.__OSMOTRON_TEST_HOOKS__
                    .getPostedMessages()
                    .filter((m) => m.type === 'SET_RX_GAIN' || m.type === 'SET_TX_GAIN'),
            );
            assert.equal(gsmGainMsgs.length, 0, `LTE Copilot recommendation illegally mutated GSM worker: ${JSON.stringify(gsmGainMsgs)}`);
        } finally {
            await harness.close();
        }
    });

    it('AQ06: UsdrRficDeck verifies every requested RFIC field against liveSensors and leaves non-readback fields unverified', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-AQ6', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.status = 'streaming';
        fixtures.usdr.state.stateVersion = 2;
        fixtures.usdr.state.liveSensors = {
            updatedAt: new Date().toISOString(),
            boardTempC: 42.0,
            clockLocked: true,
            refLocked: true,
            loLocked: true,
            actualFreqHz: 100_100_000,
            actualSampleRateHz: 2_000_000,
            actualBandwidthHz: 2_000_000,
            rxAntenna: 'AUTO',
            clockSource: 'internal',
            lnaDb: 6,
            vga1Db: 20,
            vga2Db: 15,
            dcRemoval: true,
            framesEmitted: 10,
            streamErrors: 0,
        };

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(160);

            // Expand RFIC inspector so LNA slider and wire format select are visible
            await clickButton(page, 'Open RFIC Inspector', 'button');
            await sleep(100);

            // 1. Change LNA from 6 -> 3 dB while liveSensors STILL reports lnaDb=6 (even though freq & rate match!)
            await page.evaluate(() => {
                const slider = document.querySelector('input[aria-label="LNA Stage Gain dB"]');
                if (!slider) throw new Error('Missing LNA slider');
                slider.value = '3';
                slider.dispatchEvent(new Event('change', { bubbles: true }));
            });

            // MUST report READBACK_MISMATCH, NEVER green VERIFIED!
            await waitForCondition(
                () => page.evaluate(() => /CMD:\s*READBACK_MISMATCH/i.test(document.body.innerText || '')),
                'Expected CMD: READBACK_MISMATCH when liveSensors.lnaDb disagrees with requested lnaDb (even when freq/rate match)',
            );

            // 2. Push WS state update where liveSensors.lnaDb actually converges to 3 -> MUST transition to CMD: VERIFIED!
            fixtures.usdr.state.stateVersion += 1;
            fixtures.usdr.state.liveSensors = { ...fixtures.usdr.state.liveSensors, lnaDb: 3 };
            harness.broadcastWs('/wsdr/usdr', { type: 'USDR_STATE', state: fixtures.usdr.state });
            await waitForCondition(
                () => page.evaluate(() => /CMD:\s*VERIFIED/i.test(document.body.innerText || '')),
                'Expected CMD: VERIFIED once liveSensors.lnaDb matched requested 3 dB',
            );

            // 3. Change Wire Format (CS16 -> CS12), which has NO liveSensors readback -> MUST stay ACKNOWLEDGED (unverified), NOT VERIFIED!
            await page.evaluate(() => {
                const sel = document.querySelector('#usdr-wire-format');
                if (!sel) throw new Error('Missing wire format select');
                sel.value = 'CS12';
                sel.dispatchEvent(new Event('change', { bubbles: true }));
            });
            await waitForCondition(
                () => page.evaluate(() => /CMD:\s*ACKNOWLEDGED/i.test(document.body.innerText || '')),
                'Expected non-readback linkFormat edit to stay CMD: ACKNOWLEDGED rather than falsely VERIFIED',
            );
            const textAfterFormat = await page.evaluate(() => document.body.innerText || '');
            assert.doesNotMatch(textAfterFormat, /CMD:\s*VERIFIED/i, 'Non-readback linkFormat edit falsely claimed CMD: VERIFIED');
        } finally {
            await harness.close();
        }
    });
});
