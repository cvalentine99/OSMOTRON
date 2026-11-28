import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    createDeterministicBins,
    makeDefaultFixtureState,
    startOfflineHarness,
} from './harness/offline-console-harness.mjs';

const outDir = process.env.SCREENSHOT_DIR || '/tmp/osmotron-screenshots';
mkdirSync(outDir, { recursive: true });

async function clickByText(page, selector, pattern) {
    return page.evaluate((sel, pat) => {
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
}

async function measureLayout(page) {
    return page.evaluate(() => {
        const doc = document.documentElement;
        const body = document.body;
        const main = document.querySelector('main');
        return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            docScrollWidth: doc.scrollWidth,
            bodyScrollWidth: body.scrollWidth,
            horizontalOverflow: doc.scrollWidth > window.innerWidth + 1,
            mainScrollHeight: main ? main.scrollHeight : null,
            activeTitle: document.querySelector('h1')?.textContent?.trim() ?? null,
        };
    });
}

async function run() {
    const fixtures = makeDefaultFixtureState();
    fixtures.usdr.state.devices = [
        { id: 'usdr-0', bus: 'usb@1/4', label: 'Wavelet uSDR · USB 3.0', serial: 'USDR-0042', transport: 'usb' },
    ];
    fixtures.usdr.state.config.bus = 'usb@1/4';
    fixtures.usdr.state.status = 'streaming';
    fixtures.usdr.state.probeTelemetry = {
        probedAt: new Date().toISOString(),
        bus: 'usb@1/4',
        boardRev: 'revC',
        hwid: '0x37271001',
        firmwareId: 'v2.4.1',
        linkSpeedMbps: 5000,
        boardTempC: 44.2,
        clockLocked: true,
        refLocked: true,
        loLocked: true,
        rxGainRangeDb: [0, 73],
        txGainRangeDb: [0, 60],
    };
    fixtures.usdr.state.liveSensors = {
        updatedAt: new Date().toISOString(),
        boardTempC: 44.2,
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
        framesEmitted: 18,
        streamErrors: 0,
    };

    const harness = await startOfflineHarness({ fixtures });
    const metrics = {};

    const frameSample = {
        channel: 'rx',
        source: 'usdr',
        centerFreqHz: 100_100_000,
        sampleRateHz: 2_000_000,
        fftSize: 512,
        binsDb: createDeterministicBins(512, 256, -24, -92),
        peakDbfs: -24.0,
        rmsDbfs: -49.5,
        noiseFloorDbfs: -92.0,
        snrDb: 68.0,
        dcOffsetDbfs: -76.0,
        clipCount: 0,
        timestampMs: Date.now() - 1200,
    };

    try {
        // 1. Desktop 1366x768
        const desktop = await harness.openConsolePage({ width: 1366, height: 768 });
        await new Promise((r) => setTimeout(r, 200));
        metrics['1366_landing'] = await measureLayout(desktop.page);
        await desktop.page.screenshot({ path: join(outDir, '1366-landing.png') });

        // Navigate to Passive RX (matches both repaired "Passive RX" and baseline "uSDR RX & RFIC")
        const clickedUsdr = (await clickByText(desktop.page, 'button, a', 'Passive RX'))
            || (await clickByText(desktop.page, 'button, a', 'uSDR RX'));
        await new Promise((r) => setTimeout(r, 200));
        harness.broadcastWs('/wsdr/usdr', { type: 'SPECTRUM_FRAME', frame: frameSample });
        await new Promise((r) => setTimeout(r, 180));
        metrics['1366_passive_rx'] = { clickedUsdr, ...(await measureLayout(desktop.page)) };
        await desktop.page.screenshot({ path: join(outDir, '1366-passive-rx.png') });

        // Snap & Analyze -> Copilot
        await clickByText(desktop.page, 'button', 'Snap & Analyze');
        await new Promise((r) => setTimeout(r, 350));
        metrics['1366_copilot'] = await measureLayout(desktop.page);
        await desktop.page.screenshot({ path: join(outDir, '1366-copilot.png') });
        await desktop.page.close();

        // 2. Desktop 1920x1080
        const wide = await harness.openConsolePage({ width: 1920, height: 1080 });
        await new Promise((r) => setTimeout(r, 180));
        metrics['1920_landing'] = await measureLayout(wide.page);
        await wide.page.screenshot({ path: join(outDir, '1920-landing.png') });
        await ((await clickByText(wide.page, 'button, a', 'Passive RX')) || clickByText(wide.page, 'button, a', 'uSDR RX'));
        await new Promise((r) => setTimeout(r, 180));
        harness.broadcastWs('/wsdr/usdr', { type: 'SPECTRUM_FRAME', frame: frameSample });
        await new Promise((r) => setTimeout(r, 180));
        metrics['1920_passive_rx'] = await measureLayout(wide.page);
        await wide.page.screenshot({ path: join(outDir, '1920-passive-rx.png') });
        await wide.page.close();

        // 3. Narrow 390x844
        const mobile = await harness.openConsolePage({ width: 390, height: 844 });
        await new Promise((r) => setTimeout(r, 180));
        metrics['390_landing'] = await measureLayout(mobile.page);
        await mobile.page.screenshot({ path: join(outDir, '390-landing.png') });

        // Try opening mobile drawer if button exists, else click Passive RX directly
        const drawerOpened = await clickByText(mobile.page, 'button[aria-label*="menu" i], button[aria-label*="navigation" i]', '.*')
            || await mobile.page.evaluate(() => {
                const btn = document.querySelector('button[aria-label*="navigation" i], button[aria-label*="drawer" i], button[aria-label*="menu" i]');
                if (btn) { btn.click(); return true; }
                return false;
            });
        await new Promise((r) => setTimeout(r, 150));
        if (drawerOpened) {
            await mobile.page.screenshot({ path: join(outDir, '390-drawer-open.png') });
        }
        await ((await clickByText(mobile.page, 'button, a', 'Passive RX')) || clickByText(mobile.page, 'button, a', 'uSDR RX'));
        await new Promise((r) => setTimeout(r, 200));
        harness.broadcastWs('/wsdr/usdr', { type: 'SPECTRUM_FRAME', frame: frameSample });
        await new Promise((r) => setTimeout(r, 180));
        metrics['390_passive_rx'] = { drawerOpened, ...(await measureLayout(mobile.page)) };
        await mobile.page.screenshot({ path: join(outDir, '390-passive-rx.png') });
        await mobile.page.close();

        writeFileSync(join(outDir, 'metrics.json'), JSON.stringify(metrics, null, 2));
        console.log('Captured screenshots to', outDir);
        console.log(JSON.stringify(metrics, null, 2));
    } finally {
        await harness.close();
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
