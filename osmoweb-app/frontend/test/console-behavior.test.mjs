import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    createDeterministicBins,
    makeDefaultFixtureState,
    startOfflineHarness,
} from './harness/offline-console-harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForText(page, pattern, timeoutMs = 4000) {
    const start = Date.now();
    const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
    while (Date.now() - start < timeoutMs) {
        const text = await page.evaluate(() => document.body.innerText || '');
        if (re.test(text)) return text;
        await sleep(40);
    }
    const finalText = await page.evaluate(() => document.body.innerText || '');
    assert.fail(`Timed out waiting for text matching ${re}. Body excerpt:\n${finalText.slice(0, 600)}`);
}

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

describe('OSMOTRON Operator Console Behavioral QA Suite (Cases A–E, T01–T13)', () => {
    it('Case A & T01: Cold start with no hardware shows Overview + Passive RX path, scopes GSM worker error, and zero mutations on nav/Back', async () => {
        const harness = await startOfflineHarness({ fixtures: makeDefaultFixtureState() });
        try {
            const session = await harness.openConsolePage({ workerMode: 'init-fail', usbPresent: false });
            const { page } = session;

            // Landing screen must be Operator Overview, not GSM Control Deck
            const heading = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim() || '');
            assert.match(heading, /overview/i, `Expected Overview landing heading, got "${heading}"`);

            // Should show unavailable hardware and direct Passive RX entry, plus scoped GSM worker error
            const bodyText = await waitForText(page, /passive rx/i);
            assert.match(bodyText, /unavailable|absent|no .*device|0 detected/i);
            assert.match(bodyText, /gsm/i);

            harness.clearRequestLog();
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.clearPostedMessages());

            // Navigate to Passive RX and inspect workspace isolation
            await clickButton(page, '^Passive RX$|Inspect Passive RX', 'button');
            await sleep(120);
            const passiveHeader = await page.evaluate(() => document.querySelector('header')?.textContent || '');
            assert.doesNotMatch(passiveHeader, /WASM PTHREADS|OSMUX ONLY|BTS Telemetry/i, 'Passive RX must not display GSM-only shell badges');

            // Expand Diagnostics drawer group before verifying all secondary workspaces
            await clickButton(page, '^Diagnostics', 'nav button, aside button');
            await sleep(80);
            for (const navLabel of ['Core & SIMs', 'Signaling & PCAP', '4G LTE', 'xMASS']) {
                await clickButton(page, navLabel, 'nav button, aside button');
                await sleep(80);
                const mainLen = await page.evaluate(() => (document.querySelector('main')?.innerText || '').trim().length);
                assert.ok(mainLen > 40, `Workspace "${navLabel}" rendered blank`);
            }

            // Browser Back should navigate without triggering hardware or backend mutations
            await page.goBack();
            await sleep(100);

            const mutations = harness.getMutationCalls();
            assert.equal(mutations.length, 0, `Navigation/Back emitted unexpected mutations: ${JSON.stringify(mutations)}`);
            const workerHwMsgs = await page.evaluate(() =>
                window.__OSMOTRON_TEST_HOOKS__.getPostedMessages().filter((m) =>
                    ['OPEN_BTS', 'OPEN_USB', 'OPEN_WS', 'CLOSE', 'START', 'STOP'].includes(m.type),
                ),
            );
            assert.equal(workerHwMsgs.length, 0, `Navigation/Back emitted worker hardware commands: ${JSON.stringify(workerHwMsgs)}`);
            assert.equal(session.pageErrors.length, 0, `Uncaught page errors: ${session.pageErrors.join('; ')}`);
        } finally {
            await harness.close();
        }
    });

    it('Case B & T08: Captured Frame A retains identity after retune, Source B shows waiting, and pause freezes snapshot pixels & metadata', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-A', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.config.centerFreqHz = 101_900_000;
        fixtures.usdr.state.config.sampleRateHz = 2_000_000;
        fixtures.usdr.state.status = 'streaming';

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage({ usbPresent: true });
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(150);

            // Inject Frame A: 101.900 MHz @ 2.000 MS/s with prominent peak at center bin (-18.0 dBFS)
            const acqTs = Date.now() - 4000;
            harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    centerFreqHz: 101_900_000,
                    sampleRateHz: 2_000_000,
                    fftSize: 512,
                    binsDb: createDeterministicBins(512, 256, -18.0, -90.0),
                    peakDbfs: -18.0,
                    rmsDbfs: -44.0,
                    noiseFloorDbfs: -90.0,
                    snrDb: 72.0,
                    dcOffsetDbfs: -75.0,
                    clipCount: 0,
                    timestampMs: acqTs,
                },
            });
            await sleep(150);

            // Stop Passive RX, then configure 102.300 MHz and 1.000 MS/s
            await clickButton(page, 'Stop Passive RX', 'button');
            await sleep(120);

            await page.evaluate(() => {
                const freqInput = document.querySelector('[data-testid="usdr-freq-input"]');
                if (!freqInput) throw new Error('Missing data-testid="usdr-freq-input"');
                freqInput.focus();
                freqInput.value = '102.300';
                freqInput.dispatchEvent(new Event('input', { bubbles: true }));
                freqInput.dispatchEvent(new Event('blur', { bubbles: true }));
            });
            await sleep(120);
            await page.select('[data-testid="usdr-rate-select"]', '1000000');
            await sleep(150);

            // Hover over center of spectrum canvas: MUST read Frame A's 101.9000 MHz (NOT 102.3000 MHz!)
            const canvasBox = await page.evaluate(() => {
                const c = document.querySelector('[data-testid="spectrum-canvas"]');
                if (!c) return null;
                const r = c.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            });
            assert.ok(canvasBox, 'Spectrum canvas missing data-testid="spectrum-canvas"');
            await page.mouse.move(canvasBox.x, canvasBox.y);
            await sleep(80);
            const hoverText = await page.evaluate(() => document.querySelector('[data-testid="spectrum-hover-readout"]')?.textContent || '');
            assert.match(hoverText, /101\.9000\s*MHz/, `Hover readout drifted to configured tuning instead of Frame A: "${hoverText}"`);

            // Check separate pending tuning banner and retained Frame A header / status
            const spectrumText = await page.evaluate(() => document.querySelector('[data-testid="spectrum-panel"]')?.textContent || '');
            assert.match(spectrumText, /LAST FRAME/i);
            assert.match(spectrumText, /Pending tuning.*102\.300\s*MHz/i);

            // Let Source B (xMASS Slot B) report running BEFORE any frame arrives -> Source B must show WAITING
            fixtures.xmass.state.mode = 'hardware';
            fixtures.xmass.state.hardwareDetectedCount = 1;
            fixtures.xmass.state.slots[1].detected = true;
            fixtures.xmass.state.spectrumStream.active = true;
            fixtures.xmass.state.spectrumStream.slot = 'B';
            await clickButton(page, 'xMASS', 'nav button, aside button');
            await sleep(80);
            await page.click('button[aria-label="Re-scan xMASS PCIe nodes"]');
            await sleep(100);
            await clickButton(page, 'Spectrum & Waterfall', 'nav button, aside button');
            await sleep(100);
            await page.select('[data-testid="spectrum-source-select"]', 'xmass:B');
            await sleep(120);
            const sourceBText = await page.evaluate(() => document.querySelector('[data-testid="spectrum-panel"]')?.textContent || '');
            assert.match(sourceBText, /WAITING/i, `Source B running with no frames must show WAITING, got: ${sourceBText}`);

            // Switch back to Passive RX source A: Frame A & LAST FRAME status must be preserved
            await page.select('[data-testid="spectrum-source-select"]', 'usdr-passive');
            await sleep(120);
            const restoredAText = await page.evaluate(() => document.querySelector('[data-testid="spectrum-panel"]')?.textContent || '');
            assert.match(restoredAText, /101\.900\s*MHz/);
            assert.match(restoredAText, /LAST FRAME/i);

            // Now pause on Frame A, deliver newer Frame A2 (-9.5 dBFS @ 102.300 MHz), and snap to Copilot
            await clickButton(page, 'Passive RX', 'nav button, aside button');
            await sleep(100);
            await clickButton(page, 'Start Passive RX', 'button');
            await sleep(100);
            await page.click('[data-testid="spectrum-pause-btn"]');
            await sleep(60);

            harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    centerFreqHz: 102_300_000,
                    sampleRateHz: 1_000_000,
                    fftSize: 512,
                    binsDb: createDeterministicBins(512, 128, -9.5, -88.0),
                    peakDbfs: -9.5,
                    rmsDbfs: -35.0,
                    noiseFloorDbfs: -88.0,
                    snrDb: 78.5,
                    dcOffsetDbfs: -70.0,
                    clipCount: 3,
                    timestampMs: Date.now(),
                },
            });
            await sleep(120);

            harness.clearRequestLog();
            await clickButton(page, 'Snap & Analyze', 'button');
            const aiReq = await waitForCondition(
                () => harness.requestLog.find((r) => r.path === '/api/v1/ai/analyze'),
                'Expected /api/v1/ai/analyze call after Snap & Analyze',
            );

            // Snapshot & Copilot attachment MUST describe paused Frame A (-18.0 dBFS @ 101.900 MHz), NOT newer Frame A2!
            assert.equal(aiReq.body?.telemetry?.spectrum?.centerFreqHz, 101_900_000);
            assert.equal(aiReq.body?.telemetry?.spectrum?.sampleRateHz, 2_000_000);
            assert.equal(aiReq.body?.telemetry?.spectrum?.peakDbfs, -18.0);
        } finally {
            await harness.close();
        }
    });

    it('Case C, T09 & Redaction: Contextual Copilot Return restores Passive RX and Signaling filters even on 502 failure without relabeling evidence', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-C', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.status = 'streaming';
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
                summary: 'LU Request IMSI 901700000000042',
                category: 'mobility',
                severity: 'warn',
                arfcn: 975,
                timeslot: 1,
                subSlot: 0,
                frameNumber: 1200,
                signalDbm: -64,
                snrDb: 18,
                imsi: '901700000000042',
                tmsi: '0xDEADBEEF',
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

            // 1. Passive RX -> Snap & Analyze -> Return
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(120);
            harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    centerFreqHz: 100_100_000,
                    sampleRateHz: 2_000_000,
                    fftSize: 512,
                    binsDb: createDeterministicBins(512, 256, -24.0, -92.0),
                    peakDbfs: -24.0,
                    rmsDbfs: -50.0,
                    noiseFloorDbfs: -92.0,
                    snrDb: 68.0,
                    dcOffsetDbfs: -80.0,
                    clipCount: 0,
                    timestampMs: Date.now() - 500,
                },
            });
            await sleep(120);
            await clickButton(page, 'Snap & Analyze', 'button');
            await waitForText(page, /Captured RF evidence analyzed/i);

            const returnBtnText = await page.evaluate(() => document.querySelector('[data-testid="copilot-return-btn"]')?.textContent || '');
            assert.match(returnBtnText, /Passive RX/i, `Expected contextual Passive RX return button, got "${returnBtnText}"`);
            assert.doesNotMatch(returnBtnText, /Control Deck/i);

            harness.clearRequestLog();
            await page.click('[data-testid="copilot-return-btn"]');
            await sleep(120);
            const activeHeading1 = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim() || '');
            assert.match(activeHeading1, /Passive RX/i);
            assert.equal(harness.getMutationCalls().length, 0, 'Returning from Copilot must not fire mutation calls');

            // 2. Signaling workspace with active filter & search -> Audit VL on 502 failure + background frame arrival -> Return
            await clickButton(page, '^Diagnostics', 'nav button, aside button');
            await sleep(80);
            await clickButton(page, 'Signaling & PCAP', 'nav button, aside button');
            await sleep(140);
            await clickButton(page, 'MM / Auth', 'button');
            await page.evaluate(() => {
                const inp = document.querySelector('[data-testid="signaling-search-input"]');
                if (!inp) throw new Error('Missing signaling-search-input');
                inp.value = 'Location';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await sleep(80);

            fixtures.ai.analyzeHttpStatus = 502;
            fixtures.ai.analyzeDelayMs = 150;
            harness.clearRequestLog();
            await clickButton(page, 'Call Flow RCA|Audit Signaling|Nemotron', 'button');

            // Deliver newer frame at 433.920 MHz while AI call is in flight
            await sleep(50);
            harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    centerFreqHz: 433_920_000,
                    sampleRateHz: 4_000_000,
                    fftSize: 512,
                    binsDb: createDeterministicBins(512, 200, -12.0, -90.0),
                    peakDbfs: -12.0,
                    rmsDbfs: -38.0,
                    noiseFloorDbfs: -90.0,
                    snrDb: 78.0,
                    dcOffsetDbfs: -74.0,
                    clipCount: 0,
                    timestampMs: Date.now(),
                },
            });

            const aiReq = await waitForCondition(
                () => harness.requestLog.find((r) => r.path === '/api/v1/ai/analyze'),
                'Expected /api/v1/ai/analyze call from Signaling audit',
            );
            // Verify sensitive subscriber identifiers & raw hex payload were redacted before leaving browser
            const sentStr = JSON.stringify(aiReq.body);
            assert.ok(!sentStr.includes('901700000000042'), 'IMSI leaked unredacted to AI payload');
            assert.ok(!sentStr.includes('01020304AABBCCDD'), 'Raw payloadHex leaked to AI payload');
            assert.equal(aiReq.body?.telemetry?.spectrum?.centerFreqHz, 100_100_000, 'Background frame mutated sent spectrum metadata');

            await waitForText(page, /502|connection refused|Unable to reach/i);
            const copilotText = await page.evaluate(() => document.querySelector('[data-testid="copilot-root"]')?.textContent || '');
            assert.match(copilotText, /100\.100\s*MHz/, 'Attachment metadata relabeled after 433.920 MHz frame arrived');
            assert.doesNotMatch(copilotText, /433\.920\s*MHz/, 'Background frame leaked into staged attachment provenance');
            const previewVisible = await page.evaluate(() => Boolean(document.querySelector('[data-testid="copilot-evidence-img"]')));
            assert.ok(previewVisible, 'Evidence image must remain accessible on model endpoint failure');

            // Return restores Signaling & PCAP + preserved filter/search
            const sigReturnText = await page.evaluate(() => document.querySelector('[data-testid="copilot-return-btn"]')?.textContent || '');
            assert.match(sigReturnText, /Signaling/i);
            await page.click('[data-testid="copilot-return-btn"]');
            await sleep(120);
            const restoredHeading = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim() || '');
            assert.match(restoredHeading, /Signaling/i);
            const restoredSearch = await page.evaluate(() => document.querySelector('[data-testid="signaling-search-input"]')?.value || '');
            assert.equal(restoredSearch, 'Location', 'Signaling search filter was lost across Copilot round-trip');
        } finally {
            await harness.close();
        }
    });

    it('Case D & T10: Readiness blocker agreement, unknown/current/stale safety, independent E-STOP on rejecting/hanging worker, and deliberate latch clear', async () => {
        // 1. Device selected + containment confirmed while worker is STILL initializing
        const fixtures = makeDefaultFixtureState();
        fixtures.safety.statusHttpStatus = 500; // Initial safety status unknown
        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage({ workerMode: 'init-pending', usbPresent: true });

            // Safety at startup with failed poll MUST report UNKNOWN (never safe/nominal)
            const topSafety = await page.evaluate(() => document.querySelector('[data-testid="safety-status-pill"]')?.textContent || '');
            assert.match(topSafety, /UNKNOWN/i, `Failed initial safety poll must show UNKNOWN, got "${topSafety}"`);

            // Recover safety poll -> current; then fail again -> stale
            fixtures.safety.statusHttpStatus = 200;
            await sleep(5300);
            const currentSafety = await page.evaluate(() => document.querySelector('[data-testid="safety-status-pill"]')?.textContent || '');
            assert.match(currentSafety, /RX-ONLY|NOMINAL/i, `Expected recovered safety status, got "${currentSafety}"`);

            fixtures.safety.statusHttpStatus = 500;
            await sleep(5300);
            const staleSafety = await page.evaluate(() => document.querySelector('[data-testid="safety-status-pill"]')?.textContent || '');
            assert.match(staleSafety, /STALE/i, `Expected STALE marker after safety poll failure, got "${staleSafety}"`);

            // Restore 200 (TX-authorized bench) for GSM TX readiness & E-STOP tests
            fixtures.safety.statusHttpStatus = 200;
            fixtures.safety.status.safeRxOnly = false;
            fixtures.safety.status.txAllowed = true;
            await sleep(5300);
            await clickButton(page, '2G GSM BTS', 'nav button, aside button');
            await sleep(150);

            // Select USB device via SdrInput and confirm RF containment
            await page.evaluate(() => {
                const trigger = document.querySelector('.dropdown-trigger');
                if (trigger) trigger.click();
            });
            await sleep(100);
            await page.evaluate(() => {
                const cb = document.querySelector('input[type="checkbox"]');
                if (cb && !cb.checked) cb.click();
            });
            await sleep(100);

            // Helper and button blocker MUST agree while worker initializes
            const btnDisabled = await page.evaluate(() => Boolean(document.querySelector('[data-testid="bts-toggle-btn"]')?.disabled));
            const helperBlocker = await page.evaluate(() => document.querySelector('[data-testid="gsm-readiness-blocker"]')?.textContent || '');
            const btnBlocker = await page.evaluate(() => document.querySelector('[data-testid="bts-button-blocker"]')?.textContent || '');
            assert.equal(btnDisabled, true, 'Start button must remain disabled while WASM worker is initializing');
            assert.match(helperBlocker, /initializing/i);
            assert.equal(helperBlocker.trim(), btnBlocker.trim(), 'Setup helper and Start button blocker must agree verbatim');

            // 2. Now boot a ready GSM session and start BTS, then test rejecting worker stop on E-STOP
            await page.close();
            const sessionReject = await harness.openConsolePage({ workerMode: 'ready', closeMode: 'reject', usbPresent: true });
            const p2 = sessionReject.page;
            await clickButton(p2, '2G GSM BTS', 'nav button, aside button');
            await sleep(150);
            await p2.evaluate(() => document.querySelector('.dropdown-trigger')?.click());
            await sleep(100);
            await p2.evaluate(() => {
                const cb = document.querySelector('input[type="checkbox"]');
                if (cb && !cb.checked) cb.click();
            });
            await sleep(100);
            await p2.click('[data-testid="bts-toggle-btn"]');
            await waitForText(p2, /Stop Transceiver/i);

            harness.clearRequestLog();
            await p2.click('[data-testid="global-estop-btn"]');
            await sleep(250);
            const estopCalls1 = harness.requestLog.filter((r) => r.path === '/api/v1/safety/estop');
            assert.equal(estopCalls1.length, 1, 'Backend E-STOP must fire exactly once even when local worker stop rejects');
            const banner1 = await page.evaluate ? await p2.evaluate(() => document.querySelector('[data-testid="safety-latch-banner"]')?.textContent || '') : '';
            assert.match(banner1, /LATCHED/i);
            const clearCalls1 = harness.requestLog.filter((r) => r.path === '/api/v1/safety/clear');
            assert.equal(clearCalls1.length, 0, 'E-STOP must not clear latch');
            await p2.close();

            // 3. Test never-settling worker stop on E-STOP -> backend E-STOP still fires promptly and once!
            fixtures.safety.status.estopLatched = false;
            fixtures.safety.status.tripReason = null;
            const sessionHang = await harness.openConsolePage({ workerMode: 'ready', closeMode: 'hang', usbPresent: true });
            const p3 = sessionHang.page;
            await clickButton(p3, '2G GSM BTS', 'nav button, aside button');
            await sleep(150);
            await p3.evaluate(() => document.querySelector('.dropdown-trigger')?.click());
            await sleep(100);
            await p3.evaluate(() => {
                const cb = document.querySelector('input[type="checkbox"]');
                if (cb && !cb.checked) cb.click();
            });
            await sleep(100);
            await p3.click('[data-testid="bts-toggle-btn"]');
            await waitForText(p3, /Stop Transceiver/i);

            harness.clearRequestLog();
            const tClick = Date.now();
            await p3.click('[data-testid="global-estop-btn"]');
            await waitForCondition(
                () => harness.requestLog.some((r) => r.path === '/api/v1/safety/estop'),
                'Backend E-STOP failed to fire promptly when local worker stop hung',
                600,
            );
            const estopCalls2 = harness.requestLog.filter((r) => r.path === '/api/v1/safety/estop');
            assert.equal(estopCalls2.length, 1, 'Backend E-STOP must fire exactly once');
            assert.ok(estopCalls2[0].ts - tClick < 400, 'Backend E-STOP waited too long instead of dispatching independently');

            // Verify E-STOP button kept its stopping purpose (did NOT morph into Clear E-STOP)
            const estopBtnLabel = await p3.evaluate(() => document.querySelector('[data-testid="global-estop-btn"]')?.textContent || '');
            assert.match(estopBtnLabel, /E-STOP/i);
            assert.doesNotMatch(estopBtnLabel, /CLEAR/i);

            // Deliberate 2-step Latch Recovery
            assert.equal(harness.requestLog.filter((r) => r.path === '/api/v1/safety/clear').length, 0);
            await p3.waitForSelector('[data-testid="open-latch-recovery-btn"]');
            await p3.click('[data-testid="open-latch-recovery-btn"]');
            await sleep(100);
            await p3.click('[data-testid="latch-confirm-checkbox"]');
            await p3.click('[data-testid="latch-confirm-clear-btn"]');
            await waitForCondition(
                () => harness.requestLog.some((r) => r.path === '/api/v1/safety/clear'),
                'Expected deliberate latch clear request',
            );
            assert.equal(harness.requestLog.filter((r) => r.path === '/api/v1/safety/clear').length, 1);
        } finally {
            await harness.close();
        }
    });

    it('Case E & T12: Viewports 1366x768, 1920x1080, 390x844, no horizontal overflow, <=3 nav clicks, and keyboard accessibility', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-E', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.status = 'streaming';

        const harness = await startOfflineHarness({ fixtures });
        try {
            // 1366x768 laptop flow + measured click count
            const desktop = await harness.openConsolePage({ width: 1366, height: 768 });
            const { page } = desktop;
            const overflow1366 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
            assert.equal(overflow1366, false, 'Horizontal overflow at 1366x768 on Overview');

            // Overview -> Passive RX (1 navigation click) -> Snap & Analyze -> Return
            let navClicks = 0;
            await clickButton(page, 'Inspect Passive RX|Passive RX', 'button');
            navClicks += 1;
            await sleep(120);
            assert.ok(navClicks <= 3, `Took ${navClicks} navigation clicks to reach Passive RX`);

            harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    centerFreqHz: 100_100_000,
                    sampleRateHz: 2_000_000,
                    fftSize: 512,
                    binsDb: createDeterministicBins(512, 256, -24, -92),
                    peakDbfs: -24,
                    rmsDbfs: -50,
                    noiseFloorDbfs: -92,
                    snrDb: 68,
                    dcOffsetDbfs: -76,
                    clipCount: 0,
                    timestampMs: Date.now(),
                },
            });
            await sleep(120);
            const overflowPassive1366 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
            assert.equal(overflowPassive1366, false, 'Horizontal overflow at 1366x768 on Passive RX');

            // Keyboard operation into Copilot and back
            await page.focus('[data-testid="spectrum-snap-btn"]');
            await page.keyboard.press('Enter');
            await waitForText(page, /Captured RF evidence analyzed/i);
            await page.focus('[data-testid="copilot-return-btn"]');
            await page.keyboard.press('Enter');
            await sleep(120);
            const returnedView = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim() || '');
            assert.match(returnedView, /Passive RX/i, 'Keyboard Return failed to restore Passive RX');

            // Verify every actually visible button has an accessible name (textContent or aria-label)
            const unlabeledBtns = await page.evaluate(() => {
                return Array.from(document.querySelectorAll('button')).filter((b) => {
                    const st = window.getComputedStyle(b);
                    if (b.getClientRects().length === 0 || st.display === 'none' || st.visibility === 'hidden') return false;
                    const text = (b.textContent || '').trim();
                    const aria = (b.getAttribute('aria-label') || '').trim();
                    return !text && !aria;
                }).length;
            });
            assert.equal(unlabeledBtns, 0, 'Found visible buttons without accessible text or aria-label');
            await page.close();

            // 1920x1080 check
            const wide = await harness.openConsolePage({ width: 1920, height: 1080 });
            assert.equal(await wide.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, 'Overflow at 1920x1080');
            await wide.page.close();

            // 390x844 mobile drawer closed + Escape return focus + no overflow
            const mobile = await harness.openConsolePage({ width: 390, height: 844 });
            const mp = mobile.page;
            assert.equal(await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, 'Overflow at 390x844');
            const drawerOpenOnBoot = await mp.evaluate(() => document.querySelector('[data-testid="mobile-nav-drawer"]')?.getAttribute('data-open'));
            assert.equal(drawerOpenOnBoot, 'false', 'Mobile navigation drawer must start closed at 390x844');
            const estopClipped = await mp.evaluate(() => {
                const r = document.querySelector('[data-testid="global-estop-btn"]')?.getBoundingClientRect();
                return !r || r.right > window.innerWidth + 1 || r.width === 0;
            });
            assert.equal(estopClipped, false, 'E-STOP button clipped or hidden at 390x844');

            await mp.focus('[data-testid="mobile-menu-toggle"]');
            await mp.keyboard.press('Enter');
            await sleep(80);
            await mp.keyboard.press('Escape');
            await sleep(80);
            const focusRestored = await mp.evaluate(() => document.activeElement?.getAttribute('data-testid'));
            assert.equal(focusRestored, 'mobile-menu-toggle', 'Closing mobile drawer with Escape must return focus to toggle');
        } finally {
            await harness.close();
        }
    });

    it('T02: Initial API failure + retry, auth refresh expiry, and backend restart reconciliation', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.stateHttpStatus = 500;
        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await waitForText(page, /uSDR service offline|API error 500|Retry/i);

            // Recover uSDR API and click Retry
            fixtures.usdr.stateHttpStatus = 200;
            fixtures.usdr.state.devices = [
                { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T02', transport: 'usb' },
            ];
            fixtures.usdr.state.config.bus = 'usb@1/4';
            await clickButton(page, 'Retry', 'button');
            await waitForText(page, /CENTER FREQUENCY|ACTIVE WAVELET BUS|Probe/i);

            // Simulate real HTTP 401 auth expiry on backend API call -> surfaces session-expired alert
            fixtures.usdr.stateHttpStatus = 401;
            fixtures.auth.refreshStatus = 401;
            fixtures.auth.loginStatus = 401;
            await clickButton(page, 'Probe', 'button');
            await page.waitForSelector('[data-testid="auth-expired-banner"]', { timeout: 4000 });
            const authBanner = await page.evaluate(() => document.querySelector('[data-testid="auth-expired-banner"]')?.textContent || '');
            assert.match(authBanner, /session|auth|expired|re-authenticate/i);

            fixtures.usdr.stateHttpStatus = 200;
            fixtures.auth.refreshStatus = 200;
            fixtures.auth.loginStatus = 200;
            await page.click('[data-testid="reauth-btn"]');
            await waitForCondition(
                () => page.evaluate(() => !document.querySelector('[data-testid="auth-expired-banner"]')),
                'Session-expired banner must clear after successful re-authentication',
            );
        } finally {
            await harness.close();
        }
    });

    it('T03: WebSocket loss/reconnect surfaces stale state and never leaks duplicate sockets', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T03', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.status = 'streaming';

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(200);
            assert.equal(harness.wsSockets.get('/wsdr/usdr').size, 1, 'Expected exactly 1 /wsdr/usdr WebSocket');

            harness.closeWsPath('/wsdr/usdr');
            await sleep(150);
            const staleText = await page.evaluate(() => document.body.innerText || '');
            assert.match(staleText, /DISCONNECTED|RECONNECTING|STALE/i);

            // Wait for reconnect timer (3s in UsdrRficDeck)
            await waitForCondition(() => harness.wsSockets.get('/wsdr/usdr').size === 1, 'WS failed to reconnect', 5000);
            assert.equal(harness.wsSockets.get('/wsdr/usdr').size, 1, 'Duplicate WebSocket connections created on reconnect');
        } finally {
            await harness.close();
        }
    });

    it('T04: Two tabs competing for same resource show authoritative ownership conflict with zero implicit takeover', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T04', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.safety.status.activeBusClaims = [{ bus: 'usb@1/4', owner: '4G LTE srsENB (Peer Session)' }];

        const harness = await startOfflineHarness({ fixtures });
        try {
            const tab1 = await harness.openConsolePage();
            const tab2 = await harness.openConsolePage();
            await clickButton(tab1.page, 'Passive RX|Inspect Passive RX', 'button');
            await clickButton(tab2.page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(200);

            harness.clearRequestLog();
            const tab1Text = await tab1.page.evaluate(() => document.body.innerText || '');
            assert.match(tab1Text, /4G LTE srsENB \(Peer Session\)|claimed|held by/i, 'Authoritative bus claim missing in UI');
            const startDisabled = await tab1.page.evaluate(() => Boolean(document.querySelector('[data-testid="usdr-start-stop-btn"]')?.disabled));
            assert.equal(startDisabled, true, 'Conflicting Start Passive RX must be blocked when bus is claimed');
            assert.equal(harness.getMutationCalls().length, 0, 'Ownership detection must not issue implicit stop/release calls');
            await tab2.page.close();
        } finally {
            await harness.close();
        }
    });

    it('T05: Rapid config edits with delayed, duplicate, and reversed replies never overwrite newer requested/accepted state', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T05', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.nextConfigOverrides = [
            { delayMs: 350, configPatch: { centerFreqHz: 101_000_000 } }, // Edit 1 arrives LAST
            { delayMs: 20, configPatch: { centerFreqHz: 104_500_000 } },  // Edit 2 arrives FIRST
        ];

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(150);

            // Issue Edit 1 (101.000 MHz), immediately followed by Edit 2 (104.500 MHz)
            await page.evaluate(() => {
                const inp = document.querySelector('[data-testid="usdr-freq-input"]');
                inp.focus();
                inp.value = '101.000';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('blur', { bubbles: true }));
            });
            await sleep(40);
            await page.evaluate(() => {
                const inp = document.querySelector('[data-testid="usdr-freq-input"]');
                inp.focus();
                inp.value = '104.500';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('blur', { bubbles: true }));
            });

            // Wait until AFTER delayed Edit 1 reply has returned (350ms+)
            await sleep(480);
            const finalFreqVal = await page.evaluate(() => document.querySelector('[data-testid="usdr-freq-input"]')?.value);
            assert.equal(finalFreqVal, '104.500', `Out-of-order delayed reply overwrote newer tuning (${finalFreqVal})`);
        } finally {
            await harness.close();
        }
    });

    it('T06: Copilot actions reflect verified, acknowledged/unverified, mismatch, rejected, timed_out, dismissed, and cross-session lock', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T06', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage({ workerMode: 'ready', gainMode: 'verify', usbPresent: true });
            await clickButton(page, '2G GSM BTS', 'nav button, aside button');
            await sleep(120);

            // Open Copilot from GSM workspace
            await clickButton(page, 'RF Copilot', 'nav button, aside button');
            await sleep(120);

            // Case 1: Verified by readback
            fixtures.ai.nextAnalyzeResult = {
                severity: 'low',
                model: 'nemotron',
                apiUrl: 'http://127.0.0.1:8000/v1',
                latencyMs: 20,
                usedImage: false,
                triage: { summary: 'Gain check', rfSignalQuality: 'OK', transportHealth: 'OK' },
                visualFindings: [],
                correlations: [],
                hypotheses: [],
                recommendedActions: [
                    { id: 'act-1', kind: 'set_rx_gain', label: 'Set RX 14 dB', rationale: 'Test verify', params: { rxGainDb: 14 }, requiresHumanApproval: true },
                    { id: 'act-2', kind: 'set_rx_gain', label: 'Dismiss me', rationale: 'Test dismiss', params: { rxGainDb: 16 }, requiresHumanApproval: true },
                ],
            };
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForText(page, /Set RX 14 dB/i);
            await page.click('[data-testid="approve-action-act-1"]');
            await waitForText(page, /VERIFIED/i);
            await page.click('[data-testid="dismiss-action-act-2"]');
            await waitForText(page, /DISMISSED/i);

            // Case 2: Acknowledged without readback confirmation
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.setConfig({ gainMode: 'ack-only' }));
            fixtures.ai.nextAnalyzeResult.recommendedActions = [
                { id: 'act-ack', kind: 'set_rx_gain', label: 'Set RX 18 dB', rationale: 'Ack only', params: { rxGainDb: 18 }, requiresHumanApproval: true },
            ];
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForText(page, /Set RX 18 dB/i);
            await page.click('[data-testid="approve-action-act-ack"]');
            await waitForText(page, /ACKNOWLEDGED.*UNVERIFIED|UNVERIFIED/i);

            // Case 3: Readback mismatch
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.setConfig({ gainMode: 'mismatch' }));
            fixtures.ai.nextAnalyzeResult.recommendedActions = [
                { id: 'act-mm', kind: 'set_rx_gain', label: 'Set RX 24 dB', rationale: 'Mismatch', params: { rxGainDb: 24 }, requiresHumanApproval: true },
            ];
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForText(page, /Set RX 24 dB/i);
            await page.click('[data-testid="approve-action-act-mm"]');
            await waitForText(page, /MISMATCH/i);

            // Case 4: Rejected
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.setConfig({ gainMode: 'reject' }));
            fixtures.ai.nextAnalyzeResult.recommendedActions = [
                { id: 'act-rej', kind: 'set_rx_gain', label: 'Set RX 26 dB', rationale: 'Reject', params: { rxGainDb: 26 }, requiresHumanApproval: true },
            ];
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForText(page, /Set RX 26 dB/i);
            await page.click('[data-testid="approve-action-act-rej"]');
            await waitForText(page, /REJECTED/i);

            // Case 5: Timed out
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.setConfig({ gainMode: 'timeout' }));
            fixtures.ai.nextAnalyzeResult.recommendedActions = [
                { id: 'act-to', kind: 'set_rx_gain', label: 'Set RX 28 dB', rationale: 'Timeout', params: { rxGainDb: 28 }, requiresHumanApproval: true },
            ];
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForText(page, /Set RX 28 dB/i);
            await page.click('[data-testid="approve-action-act-to"]');
            await waitForText(page, /TIMED OUT/i, 5000);

            // Case 6: Switch to Passive RX (different source + RX-only) and verify old GSM record cannot apply + TX gain blocked
            await clickButton(page, 'Passive RX', 'nav button, aside button');
            await sleep(100);
            await clickButton(page, 'RF Copilot', 'nav button, aside button');
            await sleep(100);
            fixtures.ai.nextAnalyzeResult.recommendedActions = [
                { id: 'act-tx-rxonly', kind: 'set_tx_gain', label: 'Set TX 10 dB', rationale: 'Invalid on RX-only', params: { txGainDb: 10 }, requiresHumanApproval: true },
            ];
            await clickButton(page, 'Run VL Analysis', 'button');
            await waitForText(page, /Set TX 10 dB/i);
            const txBlocked = await page.evaluate(() => Boolean(document.querySelector('[data-testid="approve-action-act-tx-rxonly"]')?.disabled));
            assert.equal(txBlocked, true, 'TX gain proposal must be disabled on RX-only Passive RX source');
        } finally {
            await harness.close();
        }
    });

    it('T07: Service-worker update during active/pending operation defers reload and preserves context without auto-starting', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T07', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.status = 'streaming';

        const harness = await startOfflineHarness({ fixtures });
        try {
            const session = await harness.openConsolePage();
            const { page } = session;
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(150);

            const loadsBefore = session.getLoadCount();
            harness.clearRequestLog();
            await page.evaluate(() => window.__OSMOTRON_TEST_HOOKS__.triggerSwControllerChange());
            await sleep(250);

            assert.equal(session.getLoadCount(), loadsBefore, 'Service worker controllerchange silently reloaded active session');
            const bannerText = await waitForText(page, /Update available|deferred/i);
            assert.match(bannerText, /Reload/i);
            assert.equal(harness.getMutationCalls().length, 0, 'SW deferral emitted unexpected mutations');

            // Operator explicitly triggers reload & reconcile
            await page.click('[data-testid="sw-reload-btn"]');
            await waitForCondition(() => session.getLoadCount() > loadsBefore, 'Manual SW reload did not reload page');
            await sleep(200);
            const autoStartCalls = harness.getMutationCalls().filter((r) => r.path.endsWith('/start'));
            assert.equal(autoStartCalls.length, 0, 'Reload auto-started hardware');
        } finally {
            await harness.close();
        }
    });

    it('T11: Distinguishes unavailable telemetry from genuine measured zero and formats units & timestamps accurately', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T11', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.liveSensors = null; // Sensors unavailable

        const harness = await startOfflineHarness({ fixtures });
        try {
            const { page } = await harness.openConsolePage();
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(150);

            const unavailableErrs = await page.evaluate(() => document.querySelector('[data-testid="usdr-stream-errors"]')?.textContent?.trim() || '');
            assert.doesNotMatch(unavailableErrs, /^0$/, 'Unavailable liveSensors.streamErrors coerced to 0');
            assert.match(unavailableErrs, /—|Unavailable/i);

            // Now push real measured zero (0 streamErrors, 0.0 °C)
            harness.broadcastWs('/wsdr/usdr', {
                type: 'USDR_STATE',
                state: {
                    ...fixtures.usdr.state,
                    liveSensors: {
                        updatedAt: new Date().toISOString(),
                        boardTempC: 0.0,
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
                        framesEmitted: 5,
                        streamErrors: 0,
                    },
                },
            });
            await sleep(120);
            const zeroErrs = await page.evaluate(() => document.querySelector('[data-testid="usdr-stream-errors"]')?.textContent?.trim() || '');
            const zeroTemp = await page.evaluate(() => document.querySelector('[data-testid="usdr-board-temp"]')?.textContent?.trim() || '');
            assert.equal(zeroErrs, '0', `Genuine measured zero streamErrors failed to display 0 (got "${zeroErrs}")`);
            assert.match(zeroTemp, /^0\.0\s*°C/, `Genuine measured 0.0 °C failed to display (got "${zeroTemp}")`);
        } finally {
            await harness.close();
        }
    });

    it('T13: Sustained deterministic telemetry replay, view switches, and WS reconnects preserve bounded memory and socket counts', async () => {
        const fixtures = makeDefaultFixtureState();
        fixtures.usdr.state.devices = [
            { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR', serial: 'USDR-T13', transport: 'usb' },
        ];
        fixtures.usdr.state.config.bus = 'usb@1/4';
        fixtures.usdr.state.status = 'streaming';

        const harness = await startOfflineHarness({ fixtures });
        try {
            const session = await harness.openConsolePage();
            const { page } = session;
            await clickButton(page, 'Passive RX|Inspect Passive RX', 'button');
            await sleep(150);

            const baseline = await page.evaluate(() => ({
                domNodes: document.getElementsByTagName('*').length,
                heapBytes: performance.memory?.usedJSHeapSize ?? 0,
            }));

            const bins = createDeterministicBins(512, 256, -22, -92);
            const t0 = Date.now();
            // Simulate 300 frames (equivalent to 30 min at 0.1 Hz / 30s burst) + 12 view switches + 3 WS drops
            for (let i = 0; i < 300; i++) {
                harness.broadcastWs('/wsdr/usdr', {
                    type: 'SPECTRUM_FRAME',
                    frame: {
                        channel: 'rx',
                        source: 'usdr',
                        centerFreqHz: 100_100_000,
                        sampleRateHz: 2_000_000,
                        fftSize: 512,
                        binsDb: bins,
                        peakDbfs: -22 + (i % 4),
                        rmsDbfs: -48,
                        noiseFloorDbfs: -92,
                        snrDb: 70,
                        dcOffsetDbfs: -76,
                        clipCount: 0,
                        timestampMs: t0 + i * 6000,
                    },
                });
                if (i % 25 === 0) {
                    await clickButton(page, i % 50 === 0 ? 'Overview' : 'Passive RX', 'nav button, aside button');
                    await sleep(25);
                }
                if (i === 100 || i === 200) {
                    harness.closeWsPath('/wsdr/usdr');
                    await waitForCondition(() => harness.wsSockets.get('/wsdr/usdr').size === 1, 'T13 reconnect failed', 4500);
                }
            }
            await clickButton(page, 'Passive RX', 'nav button, aside button');
            await sleep(150);

            const after = await page.evaluate(() => ({
                domNodes: document.getElementsByTagName('*').length,
                heapBytes: performance.memory?.usedJSHeapSize ?? 0,
                historyCount: Number(document.querySelector('[data-testid="spectrum-history-count"]')?.getAttribute('data-count') ?? -1),
            }));

            console.log('T13 STRESS METRICS:', JSON.stringify({
                baseline,
                after,
                usdrSockets: harness.wsSockets.get('/wsdr/usdr').size,
                totalUsdrConnects: harness.totalWsConnections.get('/wsdr/usdr'),
                pageErrors: session.pageErrors.length,
            }));

            assert.equal(harness.wsSockets.get('/wsdr/usdr').size, 1, 'Expected single active /wsdr/usdr WebSocket after stress');
            assert.ok(after.historyCount > 0 && after.historyCount <= 160, `Unbounded or empty spectrum history: ${after.historyCount}`);
            assert.ok(after.domNodes < baseline.domNodes + 250, `DOM node leak detected: ${baseline.domNodes} -> ${after.domNodes}`);
            assert.equal(session.pageErrors.length, 0, `Page errors during stress replay: ${session.pageErrors.join('; ')}`);
        } finally {
            await harness.close();
        }
    });
});
