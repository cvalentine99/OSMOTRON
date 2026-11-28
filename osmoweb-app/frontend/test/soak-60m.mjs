#!/usr/bin/env node
/**
 * OSMOTRON Phase II Closure — Minimum 60-Minute Real Wall-Clock Offline Telemetry Soak Test
 *
 * Runs strictly offline against the built production frontend (`dist/`) served over 127.0.0.1:0
 * with deterministic mocked HTTP/WS/WebUSB/Worker adapters (zero live hardware, zero RF TX).
 *
 * Usage:
 *   node osmoweb-app/frontend/test/soak-60m.mjs --duration-sec=3600 --out-dir=/path/to/evidence/soak-60m
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    createDeterministicBins,
    makeDefaultFixtureState,
    startOfflineHarness,
} from './harness/offline-console-harness.mjs';

function parseArg(name, fallback) {
    const prefix = `--${name}=`;
    const hit = process.argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
}

const durationSec = Math.max(10, Number(parseArg('duration-sec', '3600')));
const sampleIntervalSec = Math.max(5, Number(parseArg('sample-interval-sec', '60')));
const frameIntervalMs = Math.max(50, Number(parseArg('frame-interval-ms', '200'))); // 5 Hz sustained telemetry
const switchIntervalMs = Math.max(1, Number(parseArg('switch-sec', '30'))) * 1000;
const pauseIntervalMs = Math.max(2, Number(parseArg('pause-sec', '120'))) * 1000;
const reconnectIntervalMs = Math.max(3, Number(parseArg('reconnect-sec', '300'))) * 1000;
const outDir = parseArg('out-dir', '/tmp/osmotron-soak-60m');

mkdirSync(outDir, { recursive: true });
const samplesPath = join(outDir, 'samples.jsonl');
const summaryPath = join(outDir, 'summary.json');
writeFileSync(samplesPath, '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function clickVisible(page, pattern, selector = 'nav button, aside button, button') {
    return page.evaluate((sel, pat) => {
        const re = new RegExp(pat, 'i');
        const el = Array.from(document.querySelectorAll(sel)).find((node) => {
            const st = window.getComputedStyle(node);
            return node.getClientRects().length > 0 && st.display !== 'none' && st.visibility !== 'hidden' && re.test((node.textContent || '').trim());
        });
        if (!el) return false;
        el.click();
        return true;
    }, selector, pattern);
}

async function run() {
    const startedAtMs = Date.now();
    const fixtures = makeDefaultFixtureState();
    fixtures.usdr.state.devices = [
        { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-SOAK60', transport: 'usb' },
    ];
    fixtures.usdr.state.config.bus = 'usb@1/4';
    fixtures.usdr.state.canonicalDeviceId = 'wavelet:usb@1/4:USDR-SOAK60';
    fixtures.usdr.state.sessionId = 'usdr-soak-001';
    fixtures.usdr.state.status = 'streaming';
    fixtures.usdr.state.liveSensors = {
        updatedAt: new Date().toISOString(),
        boardTempC: 44.0,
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
        framesEmitted: 0,
        streamErrors: 0,
    };

    const harness = await startOfflineHarness({ fixtures });
    const samples = [];
    let framesSent = 0;
    let viewSwitches = 0;
    let reconnectCycles = 0;
    let pauseCycles = 0;
    let frameTimer = null;
    let sensorTimer = null;

    try {
        const session = await harness.openConsolePage({ width: 1366, height: 768 });
        const { page } = session;

        // Track canvas draws (total & while hidden) and browser event-loop responsiveness
        await page.evaluate(() => {
            window.__SOAK_CANVAS__ = { total: 0, whileHidden: 0 };
            const origFillRect = CanvasRenderingContext2D.prototype.fillRect;
            CanvasRenderingContext2D.prototype.fillRect = function (...args) {
                try {
                    window.__SOAK_CANVAS__.total += 1;
                    const canvas = this.canvas;
                    if (!canvas || canvas.getClientRects().length === 0) {
                        window.__SOAK_CANVAS__.whileHidden += 1;
                    }
                } catch {}
                return origFillRect.apply(this, args);
            };
        });

        await clickVisible(page, 'Inspect Passive RX|Passive RX');
        await sleep(250);

        const baseBins = createDeterministicBins(512, 256, -22, -92);
        let frameSeq = 0;

        frameTimer = setInterval(() => {
            const now = Date.now();
            frameSeq += 1;
            const sent = harness.broadcastWs('/wsdr/usdr', {
                type: 'SPECTRUM_FRAME',
                frame: {
                    channel: 'rx',
                    source: 'usdr',
                    sourceKey: 'usdr-passive',
                    bus: 'usb@1/4',
                    canonicalDeviceId: 'wavelet:usb@1/4:USDR-SOAK60',
                    sessionId: 'usdr-soak-001',
                    frameSeq,
                    amplitudeUnit: 'dBFS',
                    calibrated: false,
                    centerFreqHz: 100_100_000,
                    sampleRateHz: 2_000_000,
                    fftSize: 512,
                    binsDb: baseBins,
                    peakDbfs: -22 + (frameSeq % 5) * 0.5,
                    rmsDbfs: -48,
                    noiseFloorDbfs: -92,
                    snrDb: 70,
                    dcOffsetDbfs: -76,
                    clipCount: 0,
                    timestampMs: now,
                    acquisitionTimestampMs: now,
                    serverEmitTimestampMs: now,
                },
            });
            if (sent > 0) framesSent += 1;
        }, frameIntervalMs);

        sensorTimer = setInterval(() => {
            fixtures.usdr.state.liveSensors = {
                ...fixtures.usdr.state.liveSensors,
                updatedAt: new Date().toISOString(),
                boardTempC: Number((44.0 + (frameSeq % 10) * 0.1).toFixed(1)),
                framesEmitted: framesSent,
            };
            harness.broadcastWs('/wsdr/usdr', {
                type: 'USDR_STATE',
                state: fixtures.usdr.state,
            });
        }, 5000);

        const collectSample = async (checkpointIdx) => {
            const elapsedSec = Number(((Date.now() - startedAtMs) / 1000).toFixed(2));
            const tEval0 = Date.now();
            const metrics = await page.evaluate(async () => {
                const t0 = performance.now();
                await new Promise((r) => setTimeout(r, 20));
                const eventLoopLagMs = Number(Math.max(0, performance.now() - t0 - 20).toFixed(2));
                const histEl = document.querySelector('[data-testid="spectrum-history-count"]');
                return {
                    domNodes: document.getElementsByTagName('*').length,
                    usedJSHeapSize: performance.memory?.usedJSHeapSize ?? 0,
                    totalJSHeapSize: performance.memory?.totalJSHeapSize ?? 0,
                    historyCount: histEl ? Number(histEl.getAttribute('data-count')) : null,
                    canvasDrawsTotal: window.__SOAK_CANVAS__?.total ?? 0,
                    canvasDrawsWhileHidden: window.__SOAK_CANVAS__?.whileHidden ?? 0,
                    activeHeading: document.querySelector('h1')?.textContent?.trim() ?? null,
                    eventLoopLagMs,
                };
            });
            const sample = {
                checkpoint: checkpointIdx,
                elapsedSec,
                wallClockIso: new Date().toISOString(),
                framesSent,
                viewSwitches,
                reconnectCycles,
                pauseCycles,
                activeUsdrSockets: harness.wsSockets.get('/wsdr/usdr')?.size ?? 0,
                totalUsdrConnects: harness.totalWsConnections.get('/wsdr/usdr') ?? 0,
                evalRoundTripMs: Date.now() - tEval0,
                consoleErrors: session.consoleErrors.length,
                pageErrors: session.pageErrors.length,
                ...metrics,
            };
            samples.push(sample);
            appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
            return sample;
        };

        // Initial t=0 checkpoint
        await collectSample(0);

        const viewRotation = [
            { pat: '^Overview$' },
            { pat: '^Passive RX' },
            { pat: 'Spectrum & Waterfall' },
            { pat: '^Passive RX' },
            { pat: 'RF Copilot' },
            { pat: '^Passive RX' },
        ];

        const endTargetMs = startedAtMs + durationSec * 1000;
        let nextSampleMs = startedAtMs + sampleIntervalSec * 1000;
        let nextSwitchMs = startedAtMs + switchIntervalMs;
        let nextPauseMs = startedAtMs + pauseIntervalMs;
        let nextReconnectMs = startedAtMs + reconnectIntervalMs;
        let viewIdx = 0;
        let checkpointIdx = 0;

        while (Date.now() < endTargetMs) {
            const now = Date.now();

            if (now >= nextSwitchMs) {
                const target = viewRotation[viewIdx % viewRotation.length];
                viewIdx += 1;
                if (await clickVisible(page, target.pat, 'nav button, aside button')) {
                    viewSwitches += 1;
                }
                nextSwitchMs += switchIntervalMs;
            }

            if (now >= nextPauseMs) {
                // Exercise pause & resume on Passive RX periodically
                await clickVisible(page, '^Passive RX', 'nav button, aside button');
                await sleep(120);
                const paused = await page.evaluate(() => {
                    const btn = document.querySelector('[data-testid="spectrum-pause-btn"]');
                    if (!btn) return false;
                    btn.click();
                    return true;
                });
                if (paused) {
                    await sleep(400);
                    await page.evaluate(() => document.querySelector('[data-testid="spectrum-pause-btn"]')?.click());
                    pauseCycles += 1;
                }
                nextPauseMs += pauseIntervalMs;
            }

            if (now >= nextReconnectMs) {
                harness.closeWsPath('/wsdr/usdr');
                const deadline = Date.now() + 8000;
                while (Date.now() < deadline && (harness.wsSockets.get('/wsdr/usdr')?.size ?? 0) < 1) {
                    await sleep(100);
                }
                reconnectCycles += 1;
                nextReconnectMs += reconnectIntervalMs;
            }

            if (now >= nextSampleMs) {
                checkpointIdx += 1;
                const s = await collectSample(checkpointIdx);
                if (checkpointIdx === 1 || checkpointIdx % 10 === 0) {
                    console.log(`SOAK_CHECKPOINT #${checkpointIdx} elapsed=${s.elapsedSec}s frames=${s.framesSent} dom=${s.domNodes} heapMB=${(s.usedJSHeapSize / (1024 * 1024)).toFixed(2)} sockets=${s.activeUsdrSockets} hist=${s.historyCount} hiddenDraws=${s.canvasDrawsWhileHidden} err=${s.pageErrors}`);
                }
                nextSampleMs += sampleIntervalSec * 1000;
            }

            await sleep(Math.min(500, Math.max(50, endTargetMs - Date.now())));
        }

        // Return to Passive RX for clean final measurement
        await clickVisible(page, '^Passive RX', 'nav button, aside button');
        await sleep(250);
        const finalSample = await collectSample(checkpointIdx + 1);

        clearInterval(frameTimer);
        clearInterval(sensorTimer);

        const actualWallClockSec = Number(((Date.now() - startedAtMs) / 1000).toFixed(2));
        const first = samples[0];
        const steadyStartIdx = samples.length >= 6 ? Math.min(5, samples.length - 2) : Math.min(1, samples.length - 1);
        const steadySamples = samples.slice(steadyStartIdx);
        const steadyFirst = steadySamples[0];
        const maxDomNodes = Math.max(...samples.map((s) => s.domNodes));
        const maxHeapBytes = Math.max(...samples.map((s) => s.usedJSHeapSize));
        const maxHistoryCount = Math.max(...samples.map((s) => s.historyCount ?? 0));
        const maxActiveSockets = Math.max(...samples.map((s) => s.activeUsdrSockets));
        const maxLagMs = Math.max(...samples.map((s) => s.eventLoopLagMs));
        const steadyDomDrift = finalSample.domNodes - steadyFirst.domNodes;
        const steadyHeapDeltaBytes = finalSample.usedJSHeapSize - steadyFirst.usedJSHeapSize;

        const checks = {
            metDurationTarget: actualWallClockSec >= durationSec,
            zeroPageErrors: finalSample.pageErrors === 0,
            boundedSockets: finalSample.activeUsdrSockets === 1 && maxActiveSockets <= 1,
            boundedHistory: maxHistoryCount > 0 && maxHistoryCount <= 160,
            boundedDomNodes: (maxDomNodes - first.domNodes) <= 600 && Math.abs(steadyDomDrift) <= 100,
            boundedHeapUnder150Mb: maxHeapBytes < 150 * 1024 * 1024 && steadyHeapDeltaBytes < 40 * 1024 * 1024,
            zeroHiddenCanvasDraws: finalSample.canvasDrawsWhileHidden === 0,
            receivedSustainedFrames: framesSent > Math.floor((durationSec * 1000) / frameIntervalMs * 0.5),
        };
        const passed = Object.values(checks).every(Boolean);

        const summary = {
            verdict: passed ? 'PASS' : 'FAIL',
            startedAtIso: new Date(startedAtMs).toISOString(),
            finishedAtIso: new Date().toISOString(),
            targetDurationSec: durationSec,
            actualWallClockSec,
            checkpointsRecorded: samples.length,
            framesSent,
            viewSwitches,
            reconnectCycles,
            pauseCycles,
            domNodes: {
                initial: first.domNodes,
                steadyBaseline: steadyFirst.domNodes,
                final: finalSample.domNodes,
                max: maxDomNodes,
                totalDelta: finalSample.domNodes - first.domNodes,
                steadyDrift: steadyDomDrift,
            },
            heapBytes: {
                initial: first.usedJSHeapSize,
                steadyBaseline: steadyFirst.usedJSHeapSize,
                final: finalSample.usedJSHeapSize,
                max: maxHeapBytes,
                steadyDelta: steadyHeapDeltaBytes,
            },
            historyCount: { final: finalSample.historyCount, max: maxHistoryCount, cap: 160 },
            sockets: { finalActive: finalSample.activeUsdrSockets, maxActive: maxActiveSockets, totalConnects: finalSample.totalUsdrConnects },
            canvasDraws: { total: finalSample.canvasDrawsTotal, whileHidden: finalSample.canvasDrawsWhileHidden },
            maxEventLoopLagMs: maxLagMs,
            pageErrors: finalSample.pageErrors,
            consoleErrors: finalSample.consoleErrors,
            checks,
            samplesPath,
        };

        writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
        console.log('SOAK_SUMMARY:', JSON.stringify(summary, null, 2));

        assert.equal(passed, true, `Soak test failed checks: ${JSON.stringify(checks)}`);
    } finally {
        if (frameTimer) clearInterval(frameTimer);
        if (sensorTimer) clearInterval(sensorTimer);
        await harness.close();
    }
}

run().catch((err) => {
    console.error('SOAK_FATAL:', err);
    process.exit(1);
});
