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
import type { SpectrumChannel } from '@osmoweb/frontend-core/osmo';
import type { SourceSpectrumSession } from '@/composables/useSpectrumStore';
import {
    formatAge,
    formatClockTime,
    formatDbfs,
    formatDb,
    formatFreqMhz,
    formatSampleRate,
} from '@/lib/telemetryFormat';
import type {
    CapturedSpectrumFrame,
    OperatorSourceKey,
    PendingTuningState,
    SpectrumDisplayStatus,
} from '@/types/console';
import {
    AMBER,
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
    session: SourceSpectrumSession;
    visible?: boolean;
    compact?: boolean;
    availableSources?: Array<{ key: OperatorSourceKey; label: string }>;
    showSourceSelector?: boolean;
}>(), {
    visible: true,
    compact: false,
    availableSources: () => [],
    showSourceSelector: false,
});

const emit = defineEmits<{
    (event: 'select-source', sourceKey: OperatorSourceKey): void;
    (event: 'reset-peak', channel: SpectrumChannel): void;
    (event: 'snap-analyze', payload: {
        imageDataUrl: string;
        capturedFrame: CapturedSpectrumFrame | null;
        displayStatus: SpectrumDisplayStatus;
        pendingTuning: PendingTuningState;
        headerText: string;
    }): void;
}>();

const DB_MIN = -115;
const DB_MAX = -5;

const activeChannel = ref<SpectrumChannel>('rx');
const paused = ref(false);
const frozenFrame = ref<CapturedSpectrumFrame | null>(null);
const frozenPeakHold = ref<Float32Array | null>(null);
const bufferedWhilePausedCount = ref(0);
const peakHoldEnabled = ref(true);
const spectrumCanvas = ref<HTMLCanvasElement | null>(null);
const waterfallCanvas = ref<HTMLCanvasElement | null>(null);
const hoverInfo = ref<{ freqMhz: string; offsetKhz: string; db: string } | null>(null);
let hiddenDrawSkippedCount = 0;

// Precomputed 256-entry Obsidian Thermal LUT (R, G, B)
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

const effectiveChannel = computed<SpectrumChannel>(() =>
    props.session.rxOnly ? 'rx' : activeChannel.value,
);

const liveChannelFrame = computed<CapturedSpectrumFrame | null>(() =>
    effectiveChannel.value === 'rx' ? props.session.latestRxFrame : props.session.latestTxFrame,
);

const channelHistory = computed<CapturedSpectrumFrame[]>(() =>
    effectiveChannel.value === 'rx' ? props.session.rxHistory : props.session.txHistory,
);

const activePeakHold = computed<Float32Array | null>(() => {
    if (paused.value && frozenPeakHold.value) return frozenPeakHold.value;
    return effectiveChannel.value === 'rx' ? props.session.rxPeakHold : props.session.txPeakHold;
});

const displayedFrame = computed<CapturedSpectrumFrame | null>(() =>
    paused.value ? frozenFrame.value : liveChannelFrame.value,
);

const displayStatus = computed<SpectrumDisplayStatus>(() => {
    if (paused.value) return 'paused';
    if (props.session.running && !displayedFrame.value) return 'waiting';
    if (props.session.running && displayedFrame.value) {
        if (props.session.wsState === 'stale' || props.session.wsState === 'disconnected') return 'stale';
        return 'live';
    }
    if (!props.session.running && displayedFrame.value) return 'last_frame';
    return 'idle';
});

const statusLabel = computed(() => {
    switch (displayStatus.value) {
        case 'waiting': return 'WAITING FOR FIRST FRAME';
        case 'paused': return 'PAUSED';
        case 'stale': return 'STALE';
        case 'last_frame': return 'LAST FRAME';
        case 'live': return `LIVE · ${props.session.sourceLabel}`;
        default: return 'IDLE';
    }
});

const statusColor = computed(() => {
    switch (displayStatus.value) {
        case 'live': return GREEN;
        case 'waiting': return CYAN;
        case 'paused': return ORANGE;
        case 'stale': return AMBER;
        case 'last_frame': return GOLD;
        default: return MUTED;
    }
});

// CRITICAL PROVENANCE RULE: When a captured frame is displayed (live, paused, or last frame),
// axes, cursor hover, and snapshot header strictly follow displayedFrame, NEVER pending config!
const displayCenterFreqHz = computed<number | null>(() => {
    if (displayedFrame.value) return displayedFrame.value.centerFreqHz;
    if (effectiveChannel.value === 'tx') return props.session.configuredTxFreqHz;
    return props.session.configuredCenterFreqHz;
});

const displaySampleRateHz = computed<number | null>(() => {
    if (displayedFrame.value) return displayedFrame.value.sampleRateHz;
    return props.session.configuredSampleRateHz;
});

const pendingTuning = computed<PendingTuningState>(() => {
    const cfgFreq = effectiveChannel.value === 'tx'
        ? props.session.configuredTxFreqHz
        : props.session.configuredCenterFreqHz;
    const cfgRate = props.session.configuredSampleRateHz;
    const df = displayedFrame.value;
    if (!df) {
        return {
            centerFreqHz: cfgFreq,
            sampleRateHz: cfgRate,
            differsFromDisplayed: false,
            reason: null,
        };
    }
    const freqDiff = cfgFreq !== null && Math.abs(cfgFreq - df.centerFreqHz) > 500;
    const rateDiff = cfgRate !== null && Math.abs(cfgRate - df.sampleRateHz) > 500;
    if (!freqDiff && !rateDiff) {
        return {
            centerFreqHz: cfgFreq,
            sampleRateHz: cfgRate,
            differsFromDisplayed: false,
            reason: null,
        };
    }
    return {
        centerFreqHz: cfgFreq,
        sampleRateHz: cfgRate,
        differsFromDisplayed: true,
        reason: `Configured ${formatFreqMhz(cfgFreq)} @ ${formatSampleRate(cfgRate)} pending next capture`,
    };
});

const spectrumHeight = computed(() => (props.compact ? 148 : 220));
const waterfallHeight = computed(() => (props.compact ? 128 : 220));

function dbToY(db: number, height: number, padTop: number, padBottom: number): number {
    const norm = Math.max(0, Math.min(1, (db - DB_MIN) / (DB_MAX - DB_MIN)));
    const plotH = height - padTop - padBottom;
    return padTop + (1 - norm) * plotH;
}

function clearWaterfall() {
    const wf = waterfallCanvas.value;
    if (!wf) return;
    const ctx = wf.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#08090e';
    ctx.fillRect(0, 0, wf.width, wf.height);
}

function drawGridAndAxes(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    centerHz: number | null,
    spanHz: number | null,
) {
    const padTop = 10;
    const padBottom = 20;
    const plotH = h - padTop - padBottom;

    ctx.fillStyle = '#090a10';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
    ctx.lineWidth = 1;
    ctx.font = '10px "JetBrains Mono Variable", "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';

    for (const db of [-20, -40, -60, -80, -100]) {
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

    const divisions = 8;
    const span = spanHz ?? 1_000_000;
    ctx.textBaseline = 'bottom';
    for (let i = 1; i < divisions; i++) {
        const x = Math.round((w * i) / divisions) + 0.5;
        ctx.strokeStyle = i === divisions / 2 ? 'rgba(212, 179, 106, 0.22)' : 'rgba(255, 255, 255, 0.045)';
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();

        if (i % 2 === 0) {
            const offsetHz = ((i / divisions) - 0.5) * span;
            const centerLabel = centerHz !== null ? `${((centerHz + offsetHz) / 1_000_000).toFixed(3)} MHz` : 'DC (0 kHz)';
            const label = i === divisions / 2 ? centerLabel : `${offsetHz >= 0 ? '+' : ''}${(offsetHz / 1000).toFixed(0)}k`;
            ctx.fillStyle = i === divisions / 2 ? 'rgba(212, 179, 106, 0.92)' : 'rgba(154, 160, 178, 0.65)';
            const tw = ctx.measureText(label).width;
            ctx.fillText(label, Math.max(4, Math.min(w - tw - 4, x - tw / 2)), h - 4);
        }
    }
}

function drawIdleCanvases() {
    if (!props.visible) {
        hiddenDrawSkippedCount += 1;
        return;
    }
    const sp = spectrumCanvas.value;
    if (sp) {
        const ctx = sp.getContext('2d');
        if (ctx) {
            drawGridAndAxes(ctx, sp.width, sp.height, displayCenterFreqHz.value, displaySampleRateHz.value);
            ctx.font = '11px "JetBrains Mono Variable", "JetBrains Mono", monospace';
            ctx.fillStyle = 'rgba(154, 160, 178, 0.65)';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const msg = displayStatus.value === 'waiting'
                ? `WAITING FOR FIRST LIVE IQ FRAME FROM ${props.session.sourceLabel.toUpperCase()}...`
                : `IDLE — ${props.session.sourceLabel.toUpperCase()} HAS NO CAPTURED IQ FRAME YET`;
            ctx.fillText(msg, sp.width / 2, sp.height / 2 - 4);
            ctx.textAlign = 'left';
        }
    }
    clearWaterfall();
}

function drawSpectrumTrace(captured: CapturedSpectrumFrame, peakHold: Float32Array | null) {
    const sp = spectrumCanvas.value;
    if (!sp) return;
    const ctx = sp.getContext('2d');
    if (!ctx) return;

    const bins = captured.frame.binsDb;
    const n = bins.length;
    if (!n) return;

    const w = sp.width;
    const h = sp.height;
    const padTop = 10;
    const padBottom = 20;
    drawGridAndAxes(ctx, w, h, captured.centerFreqHz, captured.sampleRateHz);

    if (peakHoldEnabled.value && peakHold && peakHold.length === n) {
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
            const x = (i / (n - 1)) * w;
            const y = dbToY(peakHold[i]!, h, padTop, padBottom);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = 'rgba(212, 179, 106, 0.72)';
        ctx.lineWidth = 1.25;
        ctx.stroke();
    }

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

function appendWaterfallRow(captured: CapturedSpectrumFrame) {
    const wf = waterfallCanvas.value;
    if (!wf) return;
    const ctx = wf.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const bins = captured.frame.binsDb;
    const n = bins.length;
    if (!n) return;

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

function replayVisibleCanvas() {
    if (!props.visible) {
        hiddenDrawSkippedCount += 1;
        return;
    }
    const target = displayedFrame.value;
    if (!target) {
        drawIdleCanvases();
        return;
    }
    drawSpectrumTrace(target, activePeakHold.value);
    clearWaterfall();
    const history = channelHistory.value;
    const maxRows = Math.floor((waterfallCanvas.value?.height ?? 220) / 2);
    const relevant = history.filter((h) => h.seq <= target.seq && h.tuningKey === target.tuningKey).slice(-maxRows);
    for (const item of relevant) {
        appendWaterfallRow(item);
    }
}

watch(
    () => props.session.rxOnly,
    (rxOnly) => {
        if (rxOnly && activeChannel.value !== 'rx') {
            activeChannel.value = 'rx';
        }
    },
    { immediate: true },
);

watch(
    () => liveChannelFrame.value?.seq ?? null,
    (seq) => {
        if (seq === null || !liveChannelFrame.value) return;
        if (paused.value) {
            if (!frozenFrame.value || seq !== frozenFrame.value.seq) {
                bufferedWhilePausedCount.value += 1;
            }
            return;
        }
        if (!props.visible) {
            hiddenDrawSkippedCount += 1;
            return;
        }
        drawSpectrumTrace(liveChannelFrame.value, activePeakHold.value);
        appendWaterfallRow(liveChannelFrame.value);
    },
);

watch(
    [
        () => props.visible,
        () => props.session.sourceKey,
        effectiveChannel,
        spectrumHeight,
        waterfallHeight,
        () => props.session.running,
        peakHoldEnabled,
    ],
    async () => {
        if (!props.visible) return;
        await nextTick();
        replayVisibleCanvas();
    },
);

function togglePause() {
    if (!paused.value) {
        frozenFrame.value = liveChannelFrame.value;
        const ph = effectiveChannel.value === 'rx' ? props.session.rxPeakHold : props.session.txPeakHold;
        frozenPeakHold.value = ph ? new Float32Array(ph) : null;
        bufferedWhilePausedCount.value = 0;
        paused.value = true;
    } else {
        paused.value = false;
        frozenFrame.value = null;
        frozenPeakHold.value = null;
        bufferedWhilePausedCount.value = 0;
        replayVisibleCanvas();
    }
}

function handleResetPeakHold() {
    frozenPeakHold.value = null;
    emit('reset-peak', effectiveChannel.value);
    replayVisibleCanvas();
}

function handleSpectrumMouseMove(event: MouseEvent) {
    const canvas = spectrumCanvas.value;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));

    const df = displayedFrame.value;
    const centerHz = df ? df.centerFreqHz : displayCenterFreqHz.value;
    const spanHz = df ? df.sampleRateHz : (displaySampleRateHz.value ?? 1_000_000);
    const offsetHz = (relX - 0.5) * spanHz;
    const freqMhz = centerHz !== null
        ? `${((centerHz + offsetHz) / 1_000_000).toFixed(4)} MHz`
        : '— MHz';
    const offsetKhz = `${offsetHz >= 0 ? '+' : ''}${(offsetHz / 1000).toFixed(1)} kHz`;

    let db = '—';
    if (df && df.frame.binsDb.length > 0) {
        const idx = Math.min(df.frame.binsDb.length - 1, Math.floor(relX * df.frame.binsDb.length));
        db = `${df.frame.binsDb[idx]!.toFixed(1)} dBFS`;
    }
    hoverInfo.value = { freqMhz, offsetKhz, db };
}

function handleSpectrumMouseLeave() {
    hoverInfo.value = null;
}

function buildSnapshotHeaderText(): string {
    const df = displayedFrame.value;
    const dev = df?.canonicalDeviceId || df?.deviceIdentity || props.session.canonicalDeviceId || props.session.deviceIdentity || 'Unavailable';
    const sess = df?.sessionId || props.session.sessionId || 'no-session';
    const seqTag = df?.frameSeq !== null && df?.frameSeq !== undefined ? `SEQ=${df.frameSeq}` : `UISEQ=${df?.seq ?? 0}`;
    const calTag = df ? (df.calibrated ? `${df.amplitudeUnit} CAL` : `${df.amplitudeUnit} UNCAL`) : 'dBFS UNCAL';
    const dir = df ? df.direction : effectiveChannel.value.toUpperCase();
    const fc = formatFreqMhz(df ? df.centerFreqHz : displayCenterFreqHz.value);
    const fs = formatSampleRate(df ? df.sampleRateHz : displaySampleRateHz.value);
    const acq = df ? formatClockTime(df.acquisitionTimestampMs) : 'Unavailable';
    const rxT = df ? formatClockTime(df.uiReceiptTimestampMs) : 'Unavailable';
    const metrics = df
        ? `PEAK ${df.frame.peakDbfs.toFixed(1)} dBFS | FLOOR ${df.frame.noiseFloorDbfs.toFixed(1)} dBFS | SNR ${df.frame.snrDb.toFixed(1)} dB | CLIPS ${df.frame.clipCount}`
        : 'NO CAPTURED FRAME';
    return `OSMOTRON // ${props.session.sourceLabel} (${dev}) [${statusLabel.value}] ${dir} SESS=${sess} ${seqTag} ${calTag} FC=${fc} FS=${fs} ACQ=${acq} RX=${rxT} | ${metrics}`;
}

function captureCompositePng(): string {
    // Ensure visible canvases represent displayedFrame cleanly before snap
    const sp = spectrumCanvas.value;
    const wf = waterfallCanvas.value;
    const width = sp?.width ?? 960;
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

    ctx.fillStyle = '#10121a';
    ctx.fillRect(0, 0, out.width, headerH);
    ctx.fillStyle = '#d4b36a';
    ctx.font = 'bold 10.5px "JetBrains Mono Variable", "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';
    const headerText = buildSnapshotHeaderText();
    ctx.fillText(headerText, 10, headerH / 2);

    if (sp) ctx.drawImage(sp, 0, headerH);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(0, headerH + spH, width, 2);
    if (wf) ctx.drawImage(wf, 0, headerH + spH + 2);

    return out.toDataURL('image/png');
}

function captureEvidenceSnapshot() {
    const headerText = buildSnapshotHeaderText();
    const imageDataUrl = captureCompositePng();
    return {
        imageDataUrl,
        capturedFrame: displayedFrame.value,
        displayStatus: displayStatus.value,
        pendingTuning: { ...pendingTuning.value },
        headerText,
    };
}

function handleSnapAnalyze() {
    emit('snap-analyze', captureEvidenceSnapshot());
}

defineExpose({
    captureCompositePng,
    captureEvidenceSnapshot,
    getActiveFrame: () => displayedFrame.value?.frame ?? null,
    getDisplayedCapturedFrame: () => displayedFrame.value,
    getHiddenDrawCount: () => hiddenDrawSkippedCount,
});

onMounted(() => {
    if (props.visible) {
        replayVisibleCanvas();
    }
});
</script>

<template>
    <section
        data-testid="spectrum-panel"
        class="glass-card gold-accent-top p-4 space-y-3"
        aria-label="Live RF Spectrum and Waterfall"
    >
        <!-- Header & Controls -->
        <div class="flex flex-wrap items-center justify-between gap-2.5">
            <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                    <Waves class="w-4 h-4 shrink-0" :style="{ color: CYAN }" />
                    <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                        RF Spectrum &amp; Thermal Waterfall
                    </h2>
                    <span class="status-pill font-mono" :style="tintStyle(statusColor, 12, 28)">
                        <span class="w-1.5 h-1.5 rounded-full" :style="{ background: statusColor }" />
                        {{ statusLabel }}
                    </span>
                    <span
                        v-if="paused && bufferedWhilePausedCount > 0"
                        class="status-pill font-mono"
                        :style="tintStyle(ORANGE, 14, 30)"
                    >
                        +{{ bufferedWhilePausedCount }} NEWER HELD
                    </span>
                </div>

                <!-- Bound Frame Provenance Line -->
                <p class="text-[11px] mt-1 font-mono tabular-nums flex flex-wrap items-center gap-x-2.5 gap-y-0.5" :style="{ color: SECONDARY_INK }">
                    <span>
                        FC <strong :style="{ color: GOLD }">{{ formatFreqMhz(displayCenterFreqHz) }}</strong>
                    </span>
                    <span>·</span>
                    <span>
                        Rate <strong :style="{ color: CYAN }">{{ formatSampleRate(displaySampleRateHz) }}</strong>
                    </span>
                    <span>·</span>
                    <span :style="{ color: MUTED }">
                        Dev: {{ displayedFrame?.canonicalDeviceId || displayedFrame?.deviceIdentity || session.canonicalDeviceId || session.deviceIdentity || 'Unavailable' }}
                    </span>
                    <span>·</span>
                    <span :style="{ color: MUTED }">
                        Dir: {{ displayedFrame ? displayedFrame.direction : effectiveChannel.toUpperCase() }}
                    </span>
                    <span>·</span>
                    <span :style="{ color: MUTED }">
                        Scale: {{ displayedFrame ? (displayedFrame.calibrated ? `${displayedFrame.amplitudeUnit} (calibrated)` : `${displayedFrame.amplitudeUnit} (uncalibrated)`) : 'dBFS (uncalibrated)' }}
                    </span>
                    <template v-if="displayedFrame && displayedFrame.frameSeq !== null">
                        <span>·</span>
                        <span :style="{ color: MUTED }">
                            Seq: #{{ displayedFrame.frameSeq }}
                        </span>
                    </template>
                    <span>·</span>
                    <span :style="{ color: MUTED }">
                        Acq: {{ displayedFrame ? formatClockTime(displayedFrame.acquisitionTimestampMs) : 'Unavailable' }}
                    </span>
                    <span>·</span>
                    <span :style="{ color: MUTED }">
                        Rx: {{ displayedFrame ? `${formatClockTime(displayedFrame.uiReceiptTimestampMs)} (${formatAge(displayedFrame.uiReceiptTimestampMs)})` : 'Unavailable' }}
                    </span>
                </p>

                <!-- Separate Pending Tuning Notice (never relabels retained frame) -->
                <p
                    v-if="pendingTuning.differsFromDisplayed"
                    class="text-[10.5px] mt-0.5 font-mono"
                    :style="{ color: AMBER }"
                >
                    Pending tuning: {{ formatFreqMhz(pendingTuning.centerFreqHz) }} · {{ formatSampleRate(pendingTuning.sampleRateHz) }} (displayed trace remains {{ formatFreqMhz(displayedFrame?.centerFreqHz) }} @ {{ formatSampleRate(displayedFrame?.sampleRateHz) }})
                </p>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
                <!-- Optional Source Selector in Dedicated Spectrum Workspace -->
                <select
                    v-if="showSourceSelector && availableSources.length > 0"
                    data-testid="spectrum-source-select"
                    aria-label="Select RF spectrum source"
                    class="runtime-field rounded px-2 py-1 text-[10.5px] font-mono"
                    :value="session.sourceKey"
                    @change="emit('select-source', ($event.target as HTMLSelectElement).value as OperatorSourceKey)"
                >
                    <option v-for="src in availableSources" :key="src.key" :value="src.key">
                        {{ src.label }}
                    </option>
                </select>

                <span
                    v-if="session.rxOnly"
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
                        :aria-selected="effectiveChannel === 'rx'"
                        @click="activeChannel = 'rx'"
                    >
                        RX UL
                    </button>
                    <button
                        type="button"
                        class="runtime-tab px-2 py-1 text-[10px] font-mono font-semibold rounded"
                        :aria-selected="effectiveChannel === 'tx'"
                        @click="activeChannel = 'tx'"
                    >
                        TX DL
                    </button>
                </div>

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
                    aria-label="Reset peak hold"
                    title="Reset peak hold"
                    @click="handleResetPeakHold"
                >
                    <RotateCcw class="w-3.5 h-3.5" />
                </button>

                <button
                    data-testid="spectrum-pause-btn"
                    type="button"
                    class="p-1.5 rounded transition-colors hover:bg-white/[0.06]"
                    :style="paused
                        ? tintStyle(ORANGE, 12, 28)
                        : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: MUTED }"
                    :aria-label="paused ? 'Resume trace' : 'Freeze trace'"
                    :title="paused ? 'Resume trace' : 'Freeze trace'"
                    @click="togglePause"
                >
                    <Play v-if="paused" class="w-3.5 h-3.5" />
                    <Pause v-else class="w-3.5 h-3.5" />
                </button>

                <button
                    data-testid="spectrum-snap-btn"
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
            <div
                v-if="hoverInfo"
                data-testid="spectrum-hover-readout"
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
                data-testid="spectrum-canvas"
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

        <!-- Bound Frame IQ Health Strip -->
        <dl class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2">
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    Peak Power
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: GOLD }">
                    {{ formatDbfs(displayedFrame?.frame.peakDbfs) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    RMS Level
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: CYAN }">
                    {{ formatDbfs(displayedFrame?.frame.rmsDbfs) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    Noise Floor
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: SECONDARY_INK }">
                    {{ formatDbfs(displayedFrame?.frame.noiseFloorDbfs) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    Est. SNR
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: GREEN }">
                    {{ formatDb(displayedFrame?.frame.snrDb) }}
                </dd>
            </div>
            <div class="recessed-well px-2.5 py-1.5">
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    DC Offset
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: SECONDARY_INK }">
                    {{ formatDbfs(displayedFrame?.frame.dcOffsetDbfs) }}
                </dd>
            </div>
            <div
                class="rounded px-2.5 py-1.5"
                :class="{ 'pulse-critical': (displayedFrame?.frame.clipCount ?? 0) > 0 }"
                :style="(displayedFrame?.frame.clipCount ?? 0) > 0
                    ? tintStyle(RED, 14, 32)
                    : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
            >
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    ADC Clips
                </dt>
                <dd
                    class="text-xs font-bold font-mono tabular-nums mt-0.5"
                    :style="{ color: (displayedFrame?.frame.clipCount ?? 0) > 0 ? RED : GREEN }"
                >
                    {{ displayedFrame ? displayedFrame.frame.clipCount : '—' }}
                </dd>
            </div>
            <div
                data-testid="spectrum-history-count"
                :data-count="channelHistory.length"
                class="recessed-well px-2.5 py-1.5"
            >
                <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                    History Buf
                </dt>
                <dd class="text-xs font-bold font-mono tabular-nums mt-0.5" :style="{ color: SECONDARY_INK }">
                    {{ channelHistory.length }} / 160
                </dd>
            </div>
        </dl>
    </section>
</template>
