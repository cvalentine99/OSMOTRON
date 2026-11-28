<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
    Camera,
    Pause,
    Play,
    RotateCcw,
    Sparkles,
    Waves,
} from 'lucide-vue-next';
import type { SpectrumChannel, SpectrumFrame } from '@osmoweb/frontend-core/osmo';
import {
    BRIGHT,
    CYAN,
    GOLD,
    GREEN,
    MUTED,
    ORANGE,
    PURPLE,
    RED,
    SD,
    SECONDARY_INK,
    tintStyle,
} from '@/lib/obsidian';

const props = withDefaults(defineProps<{
    rxFrame?: SpectrumFrame | null;
    txFrame?: SpectrumFrame | null;
    running?: boolean;
    rxFrequencyKhz?: number;
    txFrequencyKhz?: number;
    sampleRateHz?: number;
    rxOnly?: boolean;
    compact?: boolean;
}>(), {
    rxFrame: null,
    txFrame: null,
    running: false,
    rxFrequencyKhz: undefined,
    txFrequencyKhz: undefined,
    sampleRateHz: undefined,
    rxOnly: false,
    compact: false,
});

const emit = defineEmits<{
    (event: 'snap-analyze', payload: { imageDataUrl: string; frame: SpectrumFrame | null }): void;
}>();

const DB_MIN = -115;
const DB_MAX = -5;

const activeChannel = ref<SpectrumChannel>('rx');
const paused = ref(false);
const peakHoldEnabled = ref(true);
const spectrumCanvas = ref<HTMLCanvasElement | null>(null);
const waterfallCanvas = ref<HTMLCanvasElement | null>(null);
const hoverInfo = ref<{ freqMhz: string; offsetKhz: string; db: string } | null>(null);

const peakHoldBins = ref<Float32Array | null>(null);

// Precomputed 256-entry Obsidian Thermal LUT (R, G, B)
// True-black obsidian -> deep indigo -> cyan -> warm instrument gold -> critical orange-red
const COLOR_LUT = new Uint8Array(256 * 3);
(() => {
    const stops: Array<[number, number, number, number]> = [
        [0.00, 8, 9, 14],       // L0 Obsidian floor
        [0.22, 16, 24, 52],     // Deep indigo shadow
        [0.48, 22, 148, 186],   // Telemetry Cyan
        [0.74, 212, 179, 106],  // Warm Instrument Gold
        [0.92, 232, 122, 54],   // High Orange
        [1.00, 235, 68, 56],    // Critical Red
    ];
    for (let i = 0; i < 256; i++) {
        const t = i / 255;
        let s0 = stops[0]!;
        let s1 = stops[stops.length - 1]!;
        for (let k = 0; k < stops.length - 1; k++) {
            if (t >= stops[k]![0] && t <= stops[k + 1]![0]) {
                s0 = stops[k]!;
                s1 = stops[k + 1]!;
                break;
            }
        }
        const f = s1[0] > s0[0] ? (t - s0[0]) / (s1[0] - s0[0]) : 0;
        COLOR_LUT[i * 3] = Math.round(s0[1] + (s1[1] - s0[1]) * f);
        COLOR_LUT[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * f);
        COLOR_LUT[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * f);
    }
})();

const activeFrame = computed<SpectrumFrame | null>(() => {
    const channel = props.rxOnly ? 'rx' : activeChannel.value;
    const live = channel === 'rx' ? props.rxFrame : props.txFrame;
    return live ?? null;
});

const sourceLabel = computed(() => {
    const f = activeFrame.value;
    if (!f) return 'AWAITING IQ';
    if (!props.running) return 'LAST FRAME';
    if (f.source === 'xmass') return 'xMASS PCIe';
    return 'LIVE uSDR';
});

const sourceColor = computed(() => {
    const f = activeFrame.value;
    if (!f) return MUTED;
    if (!props.running) return GOLD;
    return GREEN;
});

const displayCenterFreqHz = computed<number | null>(() => {
    if (activeFrame.value && props.running) return activeFrame.value.centerFreqHz;
    const channel = props.rxOnly ? 'rx' : activeChannel.value;
    const khz = channel === 'rx' ? props.rxFrequencyKhz : props.txFrequencyKhz;
    if (khz !== undefined) return khz * 1000;
    return activeFrame.value ? activeFrame.value.centerFreqHz : null;
});

const displaySampleRateHz = computed(() => {
    if (activeFrame.value && props.running) return activeFrame.value.sampleRateHz;
    return props.sampleRateHz ?? activeFrame.value?.sampleRateHz ?? 1_083_333;
});

const spectrumHeight = computed(() => (props.compact ? 148 : 220));
const waterfallHeight = computed(() => (props.compact ? 132 : 240));

watch(
    () => props.rxOnly,
    (rxOnly) => {
        if (rxOnly && activeChannel.value !== 'rx') {
            activeChannel.value = 'rx';
        }
    },
    { immediate: true },
);

watch(
    () => [displayCenterFreqHz.value, displaySampleRateHz.value, props.running],
    () => {
        if (!activeFrame.value) {
            drawIdleCanvases();
        }
    },
);

watch(activeChannel, () => {
    resetPeakHold();
    clearWaterfall();
    if (activeFrame.value) {
        renderFrame(activeFrame.value);
    } else {
        drawIdleCanvases();
    }
});

// Canvas bitmap resets whenever its height attribute changes (e.g. compact <-> full view switch)
watch([spectrumHeight, waterfallHeight, () => props.rxFrequencyKhz, () => props.txFrequencyKhz, () => props.running], async () => {
    await nextTick();
    if (activeFrame.value) {
        renderFrame(activeFrame.value);
    } else {
        drawIdleCanvases();
    }
});

function resetPeakHold() {
    peakHoldBins.value = null;
}

function clearWaterfall() {
    const wf = waterfallCanvas.value;
    if (!wf) return;
    const ctx = wf.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#08090e';
    ctx.fillRect(0, 0, wf.width, wf.height);
}

function dbToY(db: number, height: number, padTop: number, padBottom: number): number {
    const norm = Math.max(0, Math.min(1, (db - DB_MIN) / (DB_MAX - DB_MIN)));
    const plotH = height - padTop - padBottom;
    return padTop + (1 - norm) * plotH;
}

function drawGridAndAxes(ctx: CanvasRenderingContext2D, w: number, h: number, centerHz: number | null, spanHz: number) {
    const padTop = 10;
    const padBottom = 20;
    const plotH = h - padTop - padBottom;

    ctx.fillStyle = '#090a10';
    ctx.fillRect(0, 0, w, h);

    // Horizontal dBFS gridlines
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
    ctx.lineWidth = 1;
    ctx.font = '10px "JetBrains Mono Variable", "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(154, 160, 178, 0.72)';
    ctx.textBaseline = 'middle';

    const dbSteps = [-20, -40, -60, -80, -100];
    for (const db of dbSteps) {
        const y = Math.round(dbToY(db, h, padTop, padBottom)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        const label = `${db} dB`;
        const lw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(9, 10, 16, 0.78)';
        ctx.fillRect(4, y - 12, lw + 4, 11);
        ctx.fillStyle = 'rgba(154, 160, 178, 0.78)';
        ctx.fillText(label, 6, y - 6);
    }

    // Vertical frequency divisions
    const divisions = 8;
    ctx.textBaseline = 'bottom';
    for (let i = 1; i < divisions; i++) {
        const x = Math.round((w * i) / divisions) + 0.5;
        ctx.strokeStyle = i === divisions / 2 ? 'rgba(212, 179, 106, 0.22)' : 'rgba(255, 255, 255, 0.045)';
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();

        if (i % 2 === 0) {
            const offsetHz = ((i / divisions) - 0.5) * spanHz;
            const centerLabel = centerHz !== null ? `${((centerHz + offsetHz) / 1_000_000).toFixed(3)} MHz` : 'DC (0 kHz)';
            const label = i === divisions / 2 ? centerLabel : `${offsetHz >= 0 ? '+' : ''}${(offsetHz / 1000).toFixed(0)}k`;
            ctx.fillStyle = i === divisions / 2 ? 'rgba(212, 179, 106, 0.92)' : 'rgba(154, 160, 178, 0.65)';
            const tw = ctx.measureText(label).width;
            ctx.fillText(label, Math.max(4, Math.min(w - tw - 4, x - tw / 2)), h - 4);
        }
    }
}

function drawIdleCanvases() {
    const sp = spectrumCanvas.value;
    if (sp) {
        const ctx = sp.getContext('2d');
        if (ctx) {
            drawGridAndAxes(ctx, sp.width, sp.height, displayCenterFreqHz.value, displaySampleRateHz.value);
            ctx.font = '11px "JetBrains Mono Variable", "JetBrains Mono", monospace';
            ctx.fillStyle = 'rgba(154, 160, 178, 0.55)';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                props.running
                    ? 'AWAITING FIRST LIVE IQ FFT FRAME FROM WAVELET uSDR...'
                    : 'NO LIVE IQ STREAM — CONNECT WAVELET uSDR OR xMASS PCIe TO START CAPTURE',
                sp.width / 2,
                sp.height / 2 - 4,
            );
            ctx.textAlign = 'left';
        }
    }
    clearWaterfall();
}

function renderFrame(frame: SpectrumFrame) {
    if (paused.value) return;
    const sp = spectrumCanvas.value;
    const wf = waterfallCanvas.value;
    const bins = frame.binsDb;
    const n = bins.length;
    if (!n) return;

    // Update peak hold
    if (!peakHoldBins.value || peakHoldBins.value.length !== n) {
        peakHoldBins.value = new Float32Array(bins);
    } else if (peakHoldEnabled.value) {
        const ph = peakHoldBins.value;
        for (let i = 0; i < n; i++) {
            if (bins[i]! > ph[i]!) ph[i] = bins[i]!;
        }
    }

    // 1. Render Spectrum Trace
    if (sp) {
        const ctx = sp.getContext('2d');
        if (ctx) {
            const w = sp.width;
            const h = sp.height;
            const padTop = 10;
            const padBottom = 20;
            drawGridAndAxes(ctx, w, h, frame.centerFreqHz, frame.sampleRateHz);

            // Peak hold envelope in Warm Instrument Gold
            if (peakHoldEnabled.value && peakHoldBins.value) {
                const ph = peakHoldBins.value;
                ctx.beginPath();
                for (let i = 0; i < n; i++) {
                    const x = (i / (n - 1)) * w;
                    const y = dbToY(ph[i]!, h, padTop, padBottom);
                    if (i === 0) ctx.moveTo(x, y);
                    else ctx.lineTo(x, y);
                }
                ctx.strokeStyle = 'rgba(212, 179, 106, 0.72)';
                ctx.lineWidth = 1.25;
                ctx.stroke();
            }

            // Live FFT curve in Telemetry Cyan + translucent fill
            ctx.beginPath();
            for (let i = 0; i < n; i++) {
                const x = (i / (n - 1)) * w;
                const y = dbToY(bins[i]!, h, padTop, padBottom);
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.strokeStyle = '#3ad6ee';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            ctx.lineTo(w, h - padBottom);
            ctx.lineTo(0, h - padBottom);
            ctx.closePath();
            const grad = ctx.createLinearGradient(0, padTop, 0, h - padBottom);
            grad.addColorStop(0, 'rgba(58, 214, 238, 0.24)');
            grad.addColorStop(1, 'rgba(58, 214, 238, 0.01)');
            ctx.fillStyle = grad;
            ctx.fill();
        }
    }

    // 2. Scroll & append top row to Thermal Waterfall
    if (wf) {
        const ctx = wf.getContext('2d', { willReadFrequently: true });
        if (ctx) {
            const w = wf.width;
            const h = wf.height;
            const rowHeight = 2;
            ctx.drawImage(wf, 0, 0, w, h - rowHeight, 0, rowHeight, w, h - rowHeight);

            const rowImg = ctx.createImageData(w, rowHeight);
            const data = rowImg.data;
            for (let x = 0; x < w; x++) {
                const binIdx = Math.min(n - 1, Math.floor((x / w) * n));
                const norm = Math.max(0, Math.min(1, (bins[binIdx]! - DB_MIN) / (DB_MAX - DB_MIN)));
                const lutIdx = Math.min(255, Math.floor(norm * 255)) * 3;
                const r = COLOR_LUT[lutIdx]!;
                const g = COLOR_LUT[lutIdx + 1]!;
                const b = COLOR_LUT[lutIdx + 2]!;
                for (let ry = 0; ry < rowHeight; ry++) {
                    const p = (ry * w + x) * 4;
                    data[p] = r;
                    data[p + 1] = g;
                    data[p + 2] = b;
                    data[p + 3] = 255;
                }
            }
            ctx.putImageData(rowImg, 0, 0);
        }
    }
}

watch(activeFrame, (frame) => {
    if (frame) {
        renderFrame(frame);
    }
});

function handleSpectrumMouseMove(event: MouseEvent) {
    const canvas = spectrumCanvas.value;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const relX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const offsetHz = (relX - 0.5) * displaySampleRateHz.value;
    const freqMhz = displayCenterFreqHz.value !== null
        ? `${((displayCenterFreqHz.value + offsetHz) / 1_000_000).toFixed(4)} MHz`
        : '— MHz';
    const offsetKhz = `${offsetHz >= 0 ? '+' : ''}${(offsetHz / 1000).toFixed(1)} kHz`;

    let db = '—';
    const f = activeFrame.value;
    if (f && f.binsDb.length > 0) {
        const idx = Math.min(f.binsDb.length - 1, Math.floor(relX * f.binsDb.length));
        db = `${f.binsDb[idx]!.toFixed(1)} dBFS`;
    }
    hoverInfo.value = { freqMhz, offsetKhz, db };
}

function handleSpectrumMouseLeave() {
    hoverInfo.value = null;
}

/**
 * Composites Spectrum + Waterfall + Obsidian telemetry header bar into one annotated PNG
 * ready for local Nemotron 3.5 Super VL 120B visual inspection.
 */
function captureCompositePng(): string {
    const sp = spectrumCanvas.value;
    const wf = waterfallCanvas.value;
    const width = sp?.width ?? 900;
    const headerH = 34;
    const spH = sp?.height ?? 180;
    const wfH = wf?.height ?? 160;
    const out = document.createElement('canvas');
    out.width = width;
    out.height = headerH + spH + wfH + 2;
    const ctx = out.getContext('2d');
    if (!ctx) return '';

    ctx.fillStyle = '#08090e';
    ctx.fillRect(0, 0, out.width, out.height);

    // Header annotation bar for VL grounding
    ctx.fillStyle = '#10121a';
    ctx.fillRect(0, 0, out.width, headerH);
    ctx.fillStyle = '#d4b36a';
    ctx.font = 'bold 11px "JetBrains Mono Variable", "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';
    const f = activeFrame.value;
    const centerStr = displayCenterFreqHz.value !== null
        ? `${(displayCenterFreqHz.value / 1_000_000).toFixed(3)} MHz`
        : 'UNALLOCATED';
    const spanStr = `${(displaySampleRateHz.value / 1_000_000).toFixed(3)} Msps`;
    const metricsStr = f
        ? `PEAK ${f.peakDbfs.toFixed(1)} dBFS | FLOOR ${f.noiseFloorDbfs.toFixed(1)} dBFS | SNR ${f.snrDb.toFixed(1)} dB | CLIPS ${f.clipCount}`
        : 'IDLE (NO LIVE IQ)';
    ctx.fillText(
        `OSMOTRON // VALENTINE RF  [${sourceLabel.value}]  ${activeChannel.value.toUpperCase()}  FC=${centerStr}  FS=${spanStr}  |  ${metricsStr}`,
        10,
        headerH / 2,
    );

    if (sp) ctx.drawImage(sp, 0, headerH);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(0, headerH + spH, width, 2);
    if (wf) ctx.drawImage(wf, 0, headerH + spH + 2);

    return out.toDataURL('image/png');
}

function handleSnapAnalyze() {
    const imageDataUrl = captureCompositePng();
    emit('snap-analyze', { imageDataUrl, frame: activeFrame.value });
}

defineExpose({
    captureCompositePng,
    getActiveFrame: () => activeFrame.value,
});

onMounted(() => {
    drawIdleCanvases();
});

const fmtDb = (v?: number) => (v === undefined ? '—' : `${v.toFixed(1)} dBFS`);
</script>

<template>
    <section class="glass-card gold-accent-top p-5 space-y-3.5" aria-label="Live RF Spectrum and Waterfall">
        <!-- Header & Controls -->
        <div class="flex flex-wrap items-center justify-between gap-2.5">
            <div>
                <div class="flex items-center gap-2 flex-wrap">
                    <Waves class="w-4 h-4" :style="{ color: CYAN }" />
                    <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                        RF Spectrum &amp; Thermal Waterfall
                    </h2>
                    <span class="status-pill font-mono" :style="tintStyle(sourceColor, 12, 28)">
                        <span class="w-1.5 h-1.5 rounded-full" :style="{ background: sourceColor }" />
                        {{ sourceLabel }}
                    </span>
                </div>
                <p class="text-[11px] mt-0.5 font-mono tabular-nums" :style="{ color: MUTED }">
                    FC {{ displayCenterFreqHz !== null ? `${(displayCenterFreqHz / 1_000_000).toFixed(3)} MHz` : '— MHz' }} · Span {{ (displaySampleRateHz / 1_000_000).toFixed(3) }} MHz · 512-pt Hann FFT
                </p>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
                <!-- RX / TX Channel Switcher (or locked RX-ONLY badge for Zero-RF Passive RX) -->
                <span
                    v-if="rxOnly"
                    class="px-2 py-1 rounded text-[10px] font-mono font-semibold"
                    :style="tintStyle(GREEN, 10, 26)"
                >
                    RX-ONLY
                </span>
                <div
                    v-else
                    class="inline-flex rounded p-0.5"
                    :style="{ background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                >
                    <button
                        type="button"
                        class="runtime-tab px-2 py-1 text-[10px] font-mono font-semibold rounded"
                        :aria-selected="activeChannel === 'rx'"
                        @click="activeChannel = 'rx'"
                    >
                        RX UL
                    </button>
                    <button
                        type="button"
                        class="runtime-tab px-2 py-1 text-[10px] font-mono font-semibold rounded"
                        :aria-selected="activeChannel === 'tx'"
                        @click="activeChannel = 'tx'"
                    >
                        TX DL
                    </button>
                </div>

                <!-- Peak Hold Toggle + Reset -->
                <button
                    type="button"
                    class="px-2 py-1 rounded text-[10px] font-mono font-semibold transition-colors"
                    :style="peakHoldEnabled
                        ? tintStyle(GOLD, 12, 26)
                        : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: MUTED }"
                    @click="peakHoldEnabled = !peakHoldEnabled"
                >
                    PEAK HOLD
                </button>
                <button
                    type="button"
                    class="p-1.5 rounded transition-colors hover:bg-white/[0.06]"
                    :style="{ background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: MUTED }"
                    title="Reset peak hold"
                    @click="resetPeakHold"
                >
                    <RotateCcw class="w-3.5 h-3.5" />
                </button>

                <!-- Pause / Resume -->
                <button
                    type="button"
                    class="p-1.5 rounded transition-colors hover:bg-white/[0.06]"
                    :style="paused
                        ? tintStyle(ORANGE, 12, 28)
                        : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: MUTED }"
                    :title="paused ? 'Resume trace' : 'Freeze trace'"
                    @click="paused = !paused"
                >
                    <Play v-if="paused" class="w-3.5 h-3.5" />
                    <Pause v-else class="w-3.5 h-3.5" />
                </button>

                <!-- 1-Click Snap & Analyze with Local Nemotron VL -->
                <button
                    type="button"
                    class="inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[10.5px] font-semibold transition-colors"
                    :style="tintStyle(PURPLE, 14, 34)"
                    @click="handleSnapAnalyze"
                >
                    <Camera class="w-3.5 h-3.5" />
                    <span>Snap &amp; Analyze (VL)</span>
                    <Sparkles class="w-3 h-3" />
                </button>
            </div>
        </div>

        <!-- Dual Canvas Viewport on Recessed L1 SD Well -->
        <div
            class="rounded-lg overflow-hidden relative"
            :style="{ background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
        >
            <!-- Hover Crosshair Readout -->
            <div
                v-if="hoverInfo"
                class="absolute top-2 right-2 z-10 pointer-events-none px-2.5 py-1 rounded text-[10px] font-mono tabular-nums flex items-center gap-2.5"
                :style="{
                    background: 'oklch(0.11 0.008 260 / 90%)',
                    border: '1px solid oklch(0.769 0.108 85.805 / 30%)',
                    color: BRIGHT,
                }"
            >
                <span :style="{ color: GOLD }">{{ hoverInfo.freqMhz }}</span>
                <span :style="{ color: MUTED }">{{ hoverInfo.offsetKhz }}</span>
                <span :style="{ color: CYAN }">{{ hoverInfo.db }}</span>
            </div>

            <canvas
                ref="spectrumCanvas"
                width="960"
                :height="spectrumHeight"
                class="w-full block cursor-crosshair"
                :style="{ height: `${spectrumHeight}px` }"
                @mousemove="handleSpectrumMouseMove"
                @mouseleave="handleSpectrumMouseLeave"
            />
            <div style="height: 1px; background: oklch(1 0 0 / 8%)" />
            <canvas
                ref="waterfallCanvas"
                width="960"
                :height="waterfallHeight"
                class="w-full block"
                :style="{ height: `${waterfallHeight}px` }"
            />
        </div>

        <!-- Live IQ Health Strip -->
        <dl class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    Peak Power
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: GOLD }">
                    {{ fmtDb(activeFrame?.peakDbfs) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    RMS Level
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: CYAN }">
                    {{ fmtDb(activeFrame?.rmsDbfs) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    Noise Floor
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: SECONDARY_INK }">
                    {{ fmtDb(activeFrame?.noiseFloorDbfs) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    Est. SNR
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: GREEN }">
                    {{ activeFrame ? `${activeFrame.snrDb.toFixed(1)} dB` : '—' }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    DC Offset
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: SECONDARY_INK }">
                    {{ fmtDb(activeFrame?.dcOffsetDbfs) }}
                </dd>
            </div>
            <div
                class="rounded px-2.5 py-1.5"
                :class="{ 'pulse-critical': (activeFrame?.clipCount ?? 0) > 0 }"
                :style="(activeFrame?.clipCount ?? 0) > 0
                    ? tintStyle(RED, 14, 32)
                    : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
            >
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    ADC Clips
                </dt>
                <dd
                    class="text-xs font-bold font-mono tabular-nums mt-0.5"
                    :style="{ color: (activeFrame?.clipCount ?? 0) > 0 ? RED : GREEN }"
                >
                    {{ activeFrame ? activeFrame.clipCount : '—' }}
                </dd>
            </div>
        </dl>
    </section>
</template>
