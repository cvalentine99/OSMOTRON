<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    Activity,
    AlertTriangle,
    Cpu,
    Play,
    Radio,
    RefreshCw,
    ShieldCheck,
    SlidersHorizontal,
    Sparkles,
    Square,
    Thermometer,
    Waves,
    X,
    Zap,
} from 'lucide-vue-next';
import { apiWsUrl } from '@websdr/frontend-core';
import type { SpectrumFrame } from '@/osmoBtsTrx';
import {
    discoverUsdrHardware,
    fetchUsdrState,
    startUsdrPassiveRx,
    stopUsdrPassiveRx,
    updateUsdrConfig,
} from '@/services/usdr';
import type {
    UsdrClockSource,
    UsdrLinkFormat,
    UsdrPassiveConfig,
    UsdrRxAntenna,
    UsdrStateResponse,
} from '@/services/usdr';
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
    SECONDARY_INK,
    formatApiError,
    tintStyle,
} from '@/lib/obsidian';

const props = withDefaults(defineProps<{
    gsmBtsRunning?: boolean;
    lteActiveBus?: string | null;
    activeXmassBus?: string | null;
}>(), {
    gsmBtsRunning: false,
    lteActiveBus: null,
    activeXmassBus: null,
});

const emit = defineEmits<{
    (event: 'state-change', state: UsdrStateResponse): void;
    (event: 'spectrum-frame', frame: SpectrumFrame): void;
    (event: 'audit-rfic-vl', state: UsdrStateResponse): void;
}>();

const state = ref<UsdrStateResponse | null>(null);
const loading = ref(false);
const actionBusy = ref(false);
const errorMsg = ref<string | null>(null);
const wsConnected = ref(false);
const freqInputMhz = ref('100.100');
const freqEditing = ref(false);
const bwInputMhz = ref('2.0');
const bwEditing = ref(false);

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let unmounted = false;

const BAND_PRESETS: Array<{
    id: string;
    label: string;
    sub: string;
    patch: Partial<UsdrPassiveConfig>;
}> = [
    { id: 'fm', label: 'FM Broadcast', sub: '100.1 MHz · 2 MSps', patch: { centerFreqHz: 100_100_000, sampleRateHz: 2_000_000, bandwidthHz: 2_000_000, rxAntenna: 'AUTO' } },
    { id: 'ism433', label: 'ISM 433', sub: '433.92 MHz · 2 MSps', patch: { centerFreqHz: 433_920_000, sampleRateHz: 2_000_000, bandwidthHz: 2_000_000, rxAntenna: 'AUTO' } },
    { id: 'gsm900', label: 'EGSM-900 DL', sub: '925.2 MHz · 2 MSps', patch: { centerFreqHz: 925_200_000, sampleRateHz: 2_000_000, bandwidthHz: 2_000_000, rxAntenna: 'AUTO' } },
    { id: 'ism915', label: 'ISM 915', sub: '915.0 MHz · 4 MSps', patch: { centerFreqHz: 915_000_000, sampleRateHz: 4_000_000, bandwidthHz: 4_000_000, rxAntenna: 'AUTO' } },
    { id: 'lteb3', label: 'DCS / LTE B3', sub: '1842.5 MHz · 4 MSps', patch: { centerFreqHz: 1_842_500_000, sampleRateHz: 4_000_000, bandwidthHz: 4_000_000, rxAntenna: 'AUTO' } },
    { id: 'wifi24', label: '2.4 GHz ISM', sub: '2437 MHz · 5 MSps', patch: { centerFreqHz: 2_437_000_000, sampleRateHz: 5_000_000, bandwidthHz: 5_000_000, rxAntenna: 'AUTO' } },
    { id: 'lteb7', label: 'LTE Band 7', sub: '2680 MHz · 4 MSps', patch: { centerFreqHz: 2_680_000_000, sampleRateHz: 4_000_000, bandwidthHz: 4_000_000, rxAntenna: 'AUTO' } },
];

const SAMPLE_RATES_MSPS = [1, 2, 4, 5, 8, 10, 20, 40];
const ANTENNA_OPTIONS: UsdrRxAntenna[] = ['AUTO', 'LNAH', 'LNAL', 'LNAW'];

const isStreaming = computed(() => {
    const st = state.value?.status;
    return st === 'starting' || st === 'streaming' || st === 'stopping';
});

const statusColor = computed(() => {
    const st = state.value?.status;
    if (st === 'streaming') return GREEN;
    if (st === 'starting' || st === 'stopping') return CYAN;
    if (st === 'error') return RED;
    return GOLD;
});

const liveTempC = computed(() => state.value?.liveSensors?.boardTempC ?? state.value?.probeTelemetry?.boardTempC);
const clockLocked = computed(() => state.value?.liveSensors?.clockLocked ?? state.value?.probeTelemetry?.clockLocked);
const refLocked = computed(() => state.value?.liveSensors?.refLocked ?? state.value?.probeTelemetry?.refLocked);
const loLocked = computed(() => state.value?.liveSensors?.loLocked ?? state.value?.probeTelemetry?.loLocked);

const isSelectedBusUsb = computed(() => {
    const bus = state.value?.config.bus ?? '';
    return bus.startsWith('usb@');
});

const contentionHolder = computed<string | null>(() => {
    const bus = state.value?.config.bus;
    if (!bus) return null;
    if (props.gsmBtsRunning && isSelectedBusUsb.value) return '2G GSM WebUSB BTS';
    if (props.lteActiveBus && props.lteActiveBus === bus) return '4G LTE srsENB';
    if (props.activeXmassBus && props.activeXmassBus === bus) return 'xMASS PCIe Spectrum';
    return null;
});

const contentionBlocked = computed(() => contentionHolder.value !== null);

const startStopDisabled = computed(() => {
    const s = state.value;
    if (!s || actionBusy.value) return true;
    if (isStreaming.value) return false;
    return !s.pythonSoapyReady || s.devices.length === 0 || !s.config.bus || contentionBlocked.value;
});

function applyState(next: UsdrStateResponse, forceSync = false) {
    state.value = next;
    if (forceSync || !freqEditing.value) {
        freqInputMhz.value = (next.config.centerFreqHz / 1_000_000).toFixed(3);
    }
    if (forceSync || !bwEditing.value) {
        bwInputMhz.value = (next.config.bandwidthHz / 1_000_000).toFixed(1);
    }
    emit('state-change', next);
}

async function loadState() {
    loading.value = true;
    errorMsg.value = null;
    try {
        applyState(await fetchUsdrState(), true);
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        loading.value = false;
    }
}

async function handleDiscover() {
    loading.value = true;
    errorMsg.value = null;
    try {
        applyState(await discoverUsdrHardware(), true);
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        loading.value = false;
    }
}

async function patchConfig(patch: Partial<UsdrPassiveConfig>) {
    errorMsg.value = null;
    try {
        applyState(await updateUsdrConfig(patch), true);
    } catch (err) {
        errorMsg.value = formatApiError(err);
    }
}

function applyFreqMhz() {
    freqEditing.value = false;
    const raw = String(freqInputMhz.value ?? '').trim();
    if (!raw) {
        if (state.value) freqInputMhz.value = (state.value.config.centerFreqHz / 1_000_000).toFixed(3);
        return;
    }
    const mhz = Number(raw);
    if (!Number.isFinite(mhz) || mhz < 0.1 || mhz > 3800) {
        errorMsg.value = 'Center frequency must be between 0.1 MHz and 3800 MHz.';
        return;
    }
    const targetHz = Math.round(mhz * 1_000_000);
    if (state.value && targetHz === state.value.config.centerFreqHz) {
        freqInputMhz.value = (targetHz / 1_000_000).toFixed(3);
        return;
    }
    void patchConfig({ centerFreqHz: targetHz });
}

function cancelFreqEdit(el: HTMLInputElement | null) {
    freqEditing.value = false;
    if (state.value) {
        freqInputMhz.value = (state.value.config.centerFreqHz / 1_000_000).toFixed(3);
    }
    el?.blur();
}

function applyBwMhz() {
    bwEditing.value = false;
    const raw = String(bwInputMhz.value ?? '').trim();
    if (!raw) {
        if (state.value) bwInputMhz.value = (state.value.config.bandwidthHz / 1_000_000).toFixed(1);
        return;
    }
    const mhz = Number(raw);
    if (!Number.isFinite(mhz) || mhz < 0.5 || mhz > 40) {
        errorMsg.value = 'RX filter bandwidth must be between 0.5 MHz and 40 MHz.';
        return;
    }
    const targetHz = Math.round(mhz * 1_000_000);
    if (state.value && targetHz === state.value.config.bandwidthHz) {
        bwInputMhz.value = (targetHz / 1_000_000).toFixed(1);
        return;
    }
    void patchConfig({ bandwidthHz: targetHz });
}

function cancelBwEdit(el: HTMLInputElement | null) {
    bwEditing.value = false;
    if (state.value) {
        bwInputMhz.value = (state.value.config.bandwidthHz / 1_000_000).toFixed(1);
    }
    el?.blur();
}

function stepFreqKhz(deltaKhz: number) {
    if (!state.value) return;
    const nextHz = Math.max(100_000, Math.min(3_800_000_000, state.value.config.centerFreqHz + deltaKhz * 1000));
    void patchConfig({ centerFreqHz: nextHz });
}

async function handleToggleRx() {
    if (actionBusy.value) return;
    actionBusy.value = true;
    errorMsg.value = null;
    try {
        if (isStreaming.value) {
            applyState(await stopUsdrPassiveRx());
        } else {
            applyState(await startUsdrPassiveRx());
        }
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        actionBusy.value = false;
    }
}

function disconnectWs() {
    if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
    }
    if (ws) {
        try {
            ws.close();
        } catch {
            // ignore
        }
        ws = null;
    }
    wsConnected.value = false;
}

function connectWs() {
    disconnectWs();
    if (unmounted) return;
    const sock = new WebSocket(apiWsUrl('/wsdr/usdr'));
    ws = sock;

    sock.onopen = () => {
        wsConnected.value = true;
    };

    sock.onmessage = (evt) => {
        try {
            const msg = JSON.parse(String(evt.data));
            if (msg?.type === 'USDR_STATE' && msg.state) {
                applyState(msg.state as UsdrStateResponse);
            } else if (msg?.type === 'SPECTRUM_FRAME' && msg.frame && Array.isArray(msg.frame.binsDb)) {
                const raw = msg.frame;
                emit('spectrum-frame', {
                    ...raw,
                    binsDb: new Float32Array(raw.binsDb),
                });
            }
        } catch {
            // ignore malformed WS frames
        }
    };

    sock.onclose = () => {
        wsConnected.value = false;
        if (!unmounted && ws === sock) {
            reconnectTimer = setTimeout(() => connectWs(), 3000);
        }
    };

    sock.onerror = () => {
        wsConnected.value = false;
    };
}

onMounted(async () => {
    unmounted = false;
    await loadState();
    if (!unmounted) {
        connectWs();
    }
});

onBeforeUnmount(() => {
    unmounted = true;
    disconnectWs();
});
</script>

<template>
    <div v-if="state" class="space-y-4">
        <!-- Error Banner -->
        <div
            v-if="errorMsg || state.lastError"
            class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-mono"
            role="alert"
            :style="tintStyle(RED, 14, 34)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <AlertTriangle class="w-4 h-4 shrink-0" />
                <span class="truncate">{{ errorMsg || state.lastError }}</span>
            </span>
            <button v-if="errorMsg" type="button" class="p-0.5 hover:bg-white/10 rounded" @click="errorMsg = null">
                <X class="w-4 h-4" />
            </button>
        </div>

        <!-- Hardware Read-Back Desync Warning -->
        <div
            v-if="state.readbackMismatch"
            class="rounded-lg px-4 py-2.5 flex items-center gap-2 text-xs font-mono"
            role="alert"
            :style="tintStyle(AMBER, 14, 34)"
        >
            <AlertTriangle class="w-4 h-4 shrink-0" />
            <span>
                <strong>HARDWARE READ-BACK MISMATCH:</strong> {{ state.readbackMismatch }}
            </span>
        </div>

        <!-- Hardware Contention Warning -->
        <div
            v-if="contentionBlocked"
            class="rounded-lg px-4 py-2.5 flex items-center gap-2 text-xs font-mono"
            :style="tintStyle(ORANGE, 13, 34)"
        >
            <AlertTriangle class="w-4 h-4 shrink-0" />
            <span>
                <strong>{{ contentionHolder }}</strong> is currently holding Wavelet bus <span class="font-bold">{{ state.config.bus }}</span>. Stop it or switch to an idle PCIe xMASS slot before starting Passive RX capture.
            </span>
        </div>

        <!-- 4-Column Passive RX & Deep RFIC KPI Row -->
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <!-- KPI 1: RX-Only Status -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            Passive RX Analyzer
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: statusColor }">
                            {{ state.status.toUpperCase() }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: GREEN }">
                            ZERO TX · {{ state.liveSensors ? `${state.liveSensors.framesEmitted} FFTs · MTU ${state.mtu ?? '—'}` : 'RX-ONLY HARDWARE' }}
                        </p>
                    </div>
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(statusColor, 12, 26)">
                        <Waves class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 2: Tuned RF Frequency & Span -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            Tuned RX Carrier
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ (state.config.centerFreqHz / 1_000_000).toFixed(3) }} <span class="text-xs font-normal" :style="{ color: MUTED }">MHz</span>
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: CYAN }">
                            {{ (state.config.sampleRateHz / 1_000_000).toFixed(1) }} MSps · BW {{ (state.config.bandwidthHz / 1_000_000).toFixed(1) }} MHz · {{ state.rxLinkMBps }} MB/s
                        </p>
                    </div>
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(GOLD, 10, 24)">
                        <Radio class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 3: Live RFIC Board Temperature & PLL Locks -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            uSDR Board &amp; PLLs
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: liveTempC !== undefined ? GOLD : MUTED }">
                            {{ liveTempC !== undefined ? `${liveTempC.toFixed(1)} °C` : '—' }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums truncate" :style="{ color: clockLocked && loLocked ? GREEN : MUTED }">
                            {{ clockLocked && refLocked && loLocked ? 'CLK · REF · LO LOCKED' : `CLK ${clockLocked ? 'OK' : '—'} · REF ${refLocked ? 'OK' : '—'} · LO ${loLocked ? 'OK' : '—'}` }}
                        </p>
                    </div>
                    <button
                        type="button"
                        class="p-2 rounded-lg transition-colors"
                        :style="tintStyle(CYAN, 10, 24)"
                        title="Re-probe Wavelet uSDR hardware sensors"
                        :disabled="loading || isStreaming"
                        @click="handleDiscover"
                    >
                        <RefreshCw v-if="loading" class="w-4 h-4 animate-spin" />
                        <Thermometer v-else class="w-4 h-4" />
                    </button>
                </div>
            </div>

            <!-- KPI 4: 3-Stage RX Gain & Live Peak/SNR -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            RFIC RX Gain / SNR
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight whitespace-nowrap" :style="{ color: BRIGHT }">
                            {{ state.totalRxGainDb }} <span class="text-xs font-normal" :style="{ color: MUTED }">dB</span>
                            <template v-if="state.lastFrameSummary">
                                <span class="text-sm font-normal mx-1.5" :style="{ color: MUTED }">/</span>
                                <span class="text-base font-bold" :style="{ color: GREEN }">
                                    {{ state.lastFrameSummary.snrDb.toFixed(1) }} <span class="text-xs font-normal" :style="{ color: MUTED }">dB</span>
                                </span>
                            </template>
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: MUTED }">
                            LNA {{ state.config.lnaDb }} · VGA1 {{ state.config.vga1Db }} · VGA2 {{ state.config.vga2Db }} · {{ state.config.rxAntenna }}
                        </p>
                    </div>
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(PURPLE, 12, 26)">
                        <SlidersHorizontal class="w-5 h-5" />
                    </div>
                </div>
            </div>
        </div>

        <!-- Live Band Jump Bar + Primary Start/Stop Passive RX Strip -->
        <section class="glass-card gold-accent-top p-4 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-2 flex-wrap">
                    <Zap class="w-4 h-4" :style="{ color: GOLD }" />
                    <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                        Instant Live Band Presets (Hot-Retune While Streaming)
                    </h2>
                    <span class="status-pill font-mono text-[10px]" :style="tintStyle(GREEN, 12, 26)">
                        <ShieldCheck class="w-3 h-3 mr-1 inline-block" />
                        RX-ONLY · ZERO TX
                    </span>
                    <span class="status-pill font-mono text-[10px]" :style="tintStyle(wsConnected ? CYAN : AMBER, 10, 24)">
                        WS /wsdr/usdr {{ wsConnected ? 'LIVE' : 'CONNECTING' }}
                    </span>
                </div>

                <div class="flex items-center gap-2">
                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 rounded-md px-4 py-1.5 text-xs font-bold uppercase tracking-wider disabled:opacity-45 disabled:cursor-not-allowed"
                        :class="isStreaming ? 'runtime-button-danger' : 'runtime-button gold-glow'"
                        :disabled="startStopDisabled"
                        @click="handleToggleRx"
                    >
                        <Square v-if="isStreaming" class="w-3.5 h-3.5 fill-current" />
                        <Play v-else class="w-3.5 h-3.5 fill-current" />
                        {{ actionBusy ? 'Applying...' : (isStreaming ? 'Stop Passive RX' : 'Start Passive RX') }}
                    </button>

                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[11px] font-semibold"
                        :style="tintStyle(PURPLE, 16, 36)"
                        @click="emit('audit-rfic-vl', state)"
                    >
                        <Sparkles class="w-3.5 h-3.5" />
                        Audit RFIC (VL)
                    </button>
                </div>
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                <button
                    v-for="bp in BAND_PRESETS"
                    :key="bp.id"
                    type="button"
                    class="recessed-well px-2.5 py-2 text-left transition-all hover:brightness-110"
                    :style="state.config.centerFreqHz === bp.patch.centerFreqHz
                        ? { border: `1px solid ${GOLD}` }
                        : {}"
                    @click="patchConfig(bp.patch)"
                >
                    <div class="text-[11px] font-semibold truncate" :style="{ color: BRIGHT }">{{ bp.label }}</div>
                    <div class="text-[9.5px] font-mono tabular-nums mt-0.5 truncate" :style="{ color: CYAN }">{{ bp.sub }}</div>
                </button>
            </div>
        </section>

        <!-- Deep RFIC Control Deck (12-Col Split) -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <!-- Left 8-Col: Frequency Tuner, 3-Stage Gain Deck & Sample/Path Controls -->
            <section class="lg:col-span-8 glass-card gold-accent-top p-5 space-y-4">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                            Wavelet uSDR Deep RFIC Control Deck (0.1 MHz – 3.8 GHz)
                        </h2>
                        <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                            Live SoapyUSDR frequency synthesizer, 3-stage LMS6002D LNA/VGA1/VGA2 staging, antenna path, and DC removal
                        </p>
                    </div>
                    <span class="status-pill font-mono text-[10px]" :style="tintStyle(state.usb2Safe ? GREEN : AMBER, 10, 24)">
                        {{ state.rxLinkMBps }} MB/s ({{ state.config.linkFormat }})
                    </span>
                </div>

                <!-- Frequency & Span Controls (Spacious 2-Row Layout — Zero Clipping) -->
                <div class="space-y-3">
                    <div class="space-y-1">
                        <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                            Center Frequency (MHz)
                        </label>
                        <div class="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
                            <input
                                v-model="freqInputMhz"
                                type="number"
                                step="any"
                                min="0.1"
                                max="3800"
                                class="runtime-field min-w-0 flex-1 rounded px-2.5 py-1.5 text-xs font-mono tabular-nums"
                                @focus="freqEditing = true"
                                @blur="applyFreqMhz"
                                @keydown.enter.prevent="applyFreqMhz"
                                @keydown.escape.prevent="cancelFreqEdit($event.target as HTMLInputElement)"
                            />
                            <button
                                type="button"
                                class="shrink-0 px-2.5 py-1.5 rounded text-[10px] font-mono font-bold uppercase tracking-wider"
                                :style="tintStyle(CYAN, 14, 30)"
                                @mousedown.prevent="applyFreqMhz"
                            >
                                Tune
                            </button>
                            <button type="button" class="shrink-0 px-2.5 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(-1000)">-1M</button>
                            <button type="button" class="shrink-0 px-2.5 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(-100)">-100k</button>
                            <button type="button" class="shrink-0 px-2.5 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(100)">+100k</button>
                            <button type="button" class="shrink-0 px-2.5 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(1000)">+1M</button>
                        </div>
                    </div>

                    <div class="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                        <div class="sm:col-span-5 space-y-1">
                            <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Sample Rate (Span)
                            </label>
                            <select
                                class="runtime-field w-full rounded px-2 py-1.5 text-xs font-mono"
                                :value="state.config.sampleRateHz"
                                @change="patchConfig({ sampleRateHz: Number(($event.target as HTMLSelectElement).value) })"
                            >
                                <option v-for="msps in SAMPLE_RATES_MSPS" :key="msps" :value="msps * 1_000_000">
                                    {{ msps }}.0 MSps ({{ msps }} MHz)
                                </option>
                            </select>
                        </div>

                        <div class="sm:col-span-4 space-y-1">
                            <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                RX Filter (MHz)
                            </label>
                            <input
                                v-model="bwInputMhz"
                                type="number"
                                min="0.5"
                                max="40"
                                step="any"
                                class="runtime-field w-full rounded px-2 py-1.5 text-xs font-mono tabular-nums"
                                @focus="bwEditing = true"
                                @blur="applyBwMhz"
                                @keydown.enter.prevent="applyBwMhz"
                                @keydown.escape.prevent="cancelBwEdit($event.target as HTMLInputElement)"
                            />
                        </div>

                        <div class="sm:col-span-3 space-y-1">
                            <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Wire Format
                            </label>
                            <select
                                class="runtime-field w-full rounded px-2 py-1.5 text-xs font-mono"
                                :value="state.config.linkFormat"
                                @change="patchConfig({ linkFormat: ($event.target as HTMLSelectElement).value as UsdrLinkFormat })"
                            >
                                <option value="CS16">CS16 (4B)</option>
                                <option value="CS12">CS12 (3B)</option>
                            </select>
                        </div>
                    </div>
                </div>

                <!-- 3-Stage Wavelet RX Gain Sliders (Live Hot-Retunable) -->
                <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div class="recessed-well p-3 space-y-2">
                        <div class="flex items-center justify-between text-[10.5px] font-mono">
                            <span :style="{ color: SECONDARY_INK }">LNA Stage (0–6 dB)</span>
                            <span class="font-bold" :style="{ color: GOLD }">{{ state.config.lnaDb }} dB</span>
                        </div>
                        <input
                            type="range"
                            class="obsidian-slider w-full"
                            min="0"
                            max="6"
                            step="1"
                            :value="state.config.lnaDb"
                            @change="patchConfig({ lnaDb: Number(($event.target as HTMLInputElement).value) })"
                        />
                    </div>

                    <div class="recessed-well p-3 space-y-2">
                        <div class="flex items-center justify-between text-[10.5px] font-mono">
                            <span :style="{ color: SECONDARY_INK }">VGA1 Stage (5–31 dB)</span>
                            <span class="font-bold" :style="{ color: CYAN }">{{ state.config.vga1Db }} dB</span>
                        </div>
                        <input
                            type="range"
                            class="obsidian-slider w-full"
                            min="5"
                            max="31"
                            step="1"
                            :value="state.config.vga1Db"
                            @change="patchConfig({ vga1Db: Number(($event.target as HTMLInputElement).value) })"
                        />
                    </div>

                    <div class="recessed-well p-3 space-y-2">
                        <div class="flex items-center justify-between text-[10.5px] font-mono">
                            <span :style="{ color: SECONDARY_INK }">VGA2 Stage (0–60 dB)</span>
                            <span class="font-bold" :style="{ color: GREEN }">{{ state.config.vga2Db }} dB</span>
                        </div>
                        <input
                            type="range"
                            class="obsidian-slider w-full"
                            min="0"
                            max="60"
                            step="1"
                            :value="state.config.vga2Db"
                            @change="patchConfig({ vga2Db: Number(($event.target as HTMLInputElement).value) })"
                        />
                    </div>
                </div>

                <!-- Antenna Path, Clock Reference & DC Removal -->
                <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div class="recessed-well p-3 space-y-2">
                        <div class="text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                            RX Antenna Path
                        </div>
                        <div class="grid grid-cols-4 gap-1">
                            <button
                                v-for="ant in ANTENNA_OPTIONS"
                                :key="ant"
                                type="button"
                                class="py-1 rounded text-[10px] font-mono font-semibold"
                                :style="state.config.rxAntenna === ant
                                    ? tintStyle(GOLD, 14, 32)
                                    : { background: 'oklch(0.09 0.005 260)', border: '1px solid oklch(1 0 0 / 7%)', color: MUTED }"
                                @click="patchConfig({ rxAntenna: ant })"
                            >
                                {{ ant }}
                            </button>
                        </div>
                    </div>

                    <div class="recessed-well p-3 space-y-2">
                        <div class="text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                            Reference Clock Source
                        </div>
                        <div class="grid grid-cols-2 gap-1.5">
                            <button
                                v-for="clk in (['internal', 'external'] as UsdrClockSource[])"
                                :key="clk"
                                type="button"
                                class="py-1 rounded text-[10px] font-mono font-semibold uppercase"
                                :style="state.config.clockSource === clk
                                    ? tintStyle(CYAN, 14, 30)
                                    : { background: 'oklch(0.09 0.005 260)', border: '1px solid oklch(1 0 0 / 7%)', color: MUTED }"
                                @click="patchConfig({ clockSource: clk })"
                            >
                                {{ clk }}
                            </button>
                        </div>
                    </div>

                    <div class="recessed-well p-3 flex flex-col justify-between gap-2">
                        <div class="text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                            Front-End DSP Corrections
                        </div>
                        <label class="inline-flex items-center gap-2 text-xs font-mono select-none" :style="{ color: BRIGHT }">
                            <input
                                type="checkbox"
                                class="h-3.5 w-3.5 rounded accent-cyan-400"
                                :checked="state.config.dcRemoval"
                                @change="patchConfig({ dcRemoval: ($event.target as HTMLInputElement).checked })"
                            />
                            <span>Hardware DC Offset Removal</span>
                        </label>
                    </div>
                </div>
            </section>

            <!-- Right 4-Col: Live Wavelet uSDR Hardware Identity & Sensors -->
            <section class="lg:col-span-4 glass-card gold-accent-top p-4 space-y-3">
                <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                        <Cpu class="w-4 h-4" :style="{ color: GOLD }" />
                        <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Wavelet uSDR Hardware Sensors
                        </h3>
                    </div>
                    <span class="status-pill font-mono text-[9.5px]" :style="tintStyle(state.devices.length > 0 ? GREEN : AMBER, 12, 26)">
                        {{ state.devices.length }} USDR
                    </span>
                </div>

                <div class="space-y-1">
                    <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                        Active Wavelet Bus
                    </label>
                    <select
                        class="runtime-field w-full rounded px-2 py-1.5 text-xs font-mono"
                        :value="state.config.bus"
                        :disabled="state.devices.length === 0"
                        @change="patchConfig({ bus: ($event.target as HTMLSelectElement).value })"
                    >
                        <option v-if="state.devices.length === 0" value="">No Wavelet driver=usdr detected</option>
                        <option v-for="d in state.devices" :key="d.id" :value="d.bus">
                            {{ d.label }} ({{ d.transport.toUpperCase() }})
                        </option>
                    </select>
                </div>

                <div class="recessed-well p-3">
                    <dl class="runtime-evidence-facts">
                        <dt>Board Rev</dt>
                        <dd>{{ state.probeTelemetry?.boardRev ?? '—' }}</dd>
                        <dt>Hardware ID</dt>
                        <dd>{{ state.probeTelemetry?.hwid ?? '—' }}</dd>
                        <dt>Firmware</dt>
                        <dd :title="state.probeTelemetry?.firmwareId ?? ''">
                            {{ state.probeTelemetry?.firmwareId?.split(' ')[0] ?? '—' }}
                        </dd>
                        <dt>Link Speed</dt>
                        <dd>{{ state.probeTelemetry?.linkSpeedMbps ? `${state.probeTelemetry.linkSpeedMbps} Mbps` : '—' }}</dd>
                        <dt>Board Temp</dt>
                        <dd :style="{ color: GOLD }">{{ liveTempC !== undefined ? `${liveTempC.toFixed(1)} °C` : '—' }}</dd>
                        <dt>CGEN / Ref / LO</dt>
                        <dd :style="{ color: clockLocked && loLocked ? GREEN : MUTED }">
                            {{ clockLocked ? 'CLK' : '—' }} / {{ refLocked ? 'REF' : '—' }} / {{ loLocked ? 'LO' : '—' }}
                        </dd>
                        <dt>Stream Errors</dt>
                        <dd :style="{ color: (state.liveSensors?.streamErrors ?? 0) > 0 ? ORANGE : GREEN }">
                            {{ state.liveSensors?.streamErrors ?? 0 }}
                        </dd>
                    </dl>
                </div>

                <div class="recessed-well p-2.5 text-[10.5px] font-mono flex items-center gap-2" :style="{ color: GREEN }">
                    <Activity class="w-3.5 h-3.5 shrink-0" />
                    <span>Live FFT &amp; Thermal Waterfall below streams directly from physical Wavelet RX ADC.</span>
                </div>
            </section>
        </div>
    </div>
</template>
