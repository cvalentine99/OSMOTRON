<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    Activity,
    AlertTriangle,
    Check,
    Copy,
    Cpu,
    Download,
    Play,
    Radio,
    RefreshCw,
    Server,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    Square,
    Terminal,
    Thermometer,
    Users,
    X,
    Zap,
} from 'lucide-vue-next';
import { apiWsUrl } from '@websdr/frontend-core';
import { isAuthFailureError } from '@/composables/useSessionResilience';
import MiniSparkline from '@/components/MiniSparkline.vue';
import {
    discoverLteHardware,
    downloadLtePcap,
    fetchLteState,
    startLteEnb,
    stopLteEnb,
    updateLteConfig,
} from '@/services/lte';
import type {
    LteEnbConfig,
    LteLogEntry,
    LtePrbCount,
    LteStateResponse,
} from '@/services/lte';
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
    activePassiveRxBus?: string | null;
    activeXmassBus?: string | null;
    authoritativeBusClaims?: Array<{ bus: string; owner: string }>;
}>(), {
    gsmBtsRunning: false,
    activePassiveRxBus: null,
    activeXmassBus: null,
    authoritativeBusClaims: () => [],
});

const emit = defineEmits<{
    (event: 'state-change', state: LteStateResponse): void;
    (event: 'audit-lte-vl', state: LteStateResponse): void;
    (event: 'auth-expired', reason: string): void;
    (event: 'poll-error', error: string | null): void;
}>();

const state = ref<LteStateResponse | null>(null);
const loading = ref(false);
const actionBusy = ref(false);
const errorMsg = ref<string | null>(null);
const noticeMsg = ref<string | null>(null);
const rfContainmentConfirmed = ref(false);
const copiedCmd = ref(false);
const copiedEpc = ref(false);
const wsConnected = ref(false);
const configGeneration = ref(0);

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let unmounted = false;

const PRB_OPTIONS: Array<{ value: LtePrbCount; label: string }> = [
    { value: 6, label: '6 PRB · 1.4 MHz (1.92 MSps)' },
    { value: 15, label: '15 PRB · 3 MHz (3.84 MSps)' },
    { value: 25, label: '25 PRB · 5 MHz (5.76 MSps)' },
    { value: 50, label: '50 PRB · 10 MHz (11.52 MSps)' },
    { value: 75, label: '75 PRB · 15 MHz (15.36 MSps)' },
    { value: 100, label: '100 PRB · 20 MHz (23.04 MSps)' },
];

const LTE_PRESETS: Array<{
    id: string;
    name: string;
    badge: string;
    summary: string;
    patch: Partial<LteEnbConfig>;
}> = [
    {
        id: 'b7-usb-safe',
        name: 'Band 7 · 5 MHz (USB uSDR)',
        badge: '25 PRB · CS12',
        summary: '2680 MHz DL / 2560 MHz UL (EARFCN 3350) · CS12 packed for USB 2.0 480 Mbps uSDR.',
        patch: { backend: 'soapy-usdr', dlEarfcn: 3350, nPrb: 25, linkFormat: 'CS12', rxGainDb: 40, txGainDb: 0 },
    },
    {
        id: 'b3-10mhz',
        name: 'Band 3 · 10 MHz FDD',
        badge: '50 PRB · 1800',
        summary: '1842.5 MHz DL / 1747.5 MHz UL (EARFCN 1575) · 11.52 MSps for USB 3 / PCIe xMASS.',
        patch: { backend: 'soapy-usdr', dlEarfcn: 1575, nPrb: 50, linkFormat: 'CS16', rxGainDb: 42, txGainDb: 0 },
    },
    {
        id: 'b7-20mhz-xmass',
        name: 'Band 7 · 20 MHz Full BW',
        badge: '100 PRB · PCIe',
        summary: '2680 MHz DL / 2560 MHz UL · 23.04 MSps full 20 MHz LTE carrier on PCIe xMASS.',
        patch: { backend: 'soapy-usdr', dlEarfcn: 3350, nPrb: 100, linkFormat: 'CS12', rxGainDb: 42, txGainDb: 0 },
    },
    {
        id: 'zmq-zero-rf',
        name: 'Zero-RF ZMQ Bench Loopback',
        badge: 'ZERO RF · ZMQ',
        summary: 'Real srsENB PHY/MAC/RRC/S1AP over localhost TCP :2000/:2001 — zero RF emitted.',
        patch: { backend: 'zmq-loopback', dlEarfcn: 3350, nPrb: 25, linkFormat: 'CS16' },
    },
];

const isRunningOrTransitioning = computed(() => {
    const st = state.value?.status;
    return st === 'starting' || st === 'running' || st === 'stopping';
});

const statusColor = computed(() => {
    const st = state.value?.status;
    if (st === 'running') return GREEN;
    if (st === 'starting' || st === 'stopping') return CYAN;
    if (st === 'error') return RED;
    return GOLD;
});

const s1Color = computed(() => {
    const s1 = state.value?.s1Status;
    if (s1 === 'connected') return GREEN;
    if (s1 === 'connecting') return AMBER;
    return MUTED;
});

const selectedWaveletDevice = computed(() => {
    const s = state.value;
    if (!s) return null;
    return s.waveletDevices.find((d) => d.bus === s.config.waveletBus) ?? null;
});

const showUsb2Warning = computed(() => {
    const s = state.value;
    if (!s || s.config.backend !== 'soapy-usdr') return false;
    const isUsb = selectedWaveletDevice.value?.transport === 'usb' || (s.waveletTelemetry?.linkSpeedMbps ?? 0) === 480;
    return isUsb && !s.bandwidthBudget.usb2Safe;
});

const passiveRxBusContention = computed(() => {
    const s = state.value;
    if (!s || s.config.backend !== 'soapy-usdr' || !s.config.waveletBus) return false;
    return Boolean(props.activePassiveRxBus && props.activePassiveRxBus === s.config.waveletBus);
});

const xmassBusContention = computed(() => {
    const s = state.value;
    if (!s || s.config.backend !== 'soapy-usdr' || !s.config.waveletBus) return false;
    return Boolean(props.activeXmassBus && props.activeXmassBus === s.config.waveletBus);
});

const showUsbContentionWarning = computed(() => {
    const s = state.value;
    if (!s || !props.gsmBtsRunning) return false;
    return s.config.backend === 'soapy-usdr' && selectedWaveletDevice.value?.transport === 'usb';
});

const authoritativeLteBusClaim = computed<string | null>(() => {
    const s = state.value;
    if (!s || s.config.backend !== 'soapy-usdr' || !s.config.waveletBus) return null;
    const hit = props.authoritativeBusClaims.find(
        (c) => c.bus === s.config.waveletBus && !/lte|srsenb/i.test(c.owner),
    );
    return hit ? hit.owner : null;
});

const hardwareBusBlocked = computed(
    () => showUsbContentionWarning.value || passiveRxBusContention.value || xmassBusContention.value || Boolean(authoritativeLteBusClaim.value),
);

const startDisabled = computed(() => {
    const s = state.value;
    if (!s || actionBusy.value || !s.toolchain.srsenb || !s.toolchain.configsReady) return true;
    if (isRunningOrTransitioning.value) return false; // Stop is always allowed
    if (s.config.backend === 'soapy-usdr') {
        return !rfContainmentConfirmed.value || s.waveletDevices.length === 0 || !s.config.waveletBus || hardwareBusBlocked.value;
    }
    return false;
});

const latestCsv = computed(() => {
    const hist = state.value?.metricsHistory ?? [];
    return hist.length > 0 ? hist[hist.length - 1]! : null;
});

const dlSparkline = computed<number[]>(() => {
    const hist = state.value?.metricsHistory ?? [];
    if (hist.length === 0) return [0, 0, 0, 0, 0, 0];
    return hist.slice(-20).map((p) => p.dlBitrateMbps);
});

const totalRfFaults = computed(() => {
    const s = state.value;
    if (!s) return 0;
    return s.rfLate + s.rfUnderflows + s.rfOverruns;
});

let lastAppliedStateVersion = 0;

function applyState(next: LteStateResponse, forceReconcile = false) {
    if (!forceReconcile && typeof next.stateVersion === 'number' && next.stateVersion < lastAppliedStateVersion) {
        return;
    }
    if (typeof next.stateVersion === 'number') {
        lastAppliedStateVersion = Math.max(lastAppliedStateVersion, next.stateVersion);
    }
    state.value = next;
    emit('state-change', next);
}

async function loadState() {
    loading.value = true;
    errorMsg.value = null;
    try {
        applyState(await fetchLteState(), true);
        emit('poll-error', null);
    } catch (err) {
        const msg = formatApiError(err);
        errorMsg.value = msg;
        emit('poll-error', msg);
        if (isAuthFailureError(err)) emit('auth-expired', msg);
    } finally {
        loading.value = false;
    }
}

async function handleDiscover() {
    loading.value = true;
    errorMsg.value = null;
    try {
        applyState(await discoverLteHardware(), true);
        noticeMsg.value = 'Re-probed Wavelet SoapyUSDR hardware & EPC SCTP :36412 status.';
    } catch (err) {
        const msg = formatApiError(err);
        errorMsg.value = msg;
        if (isAuthFailureError(err)) emit('auth-expired', msg);
    } finally {
        loading.value = false;
    }
}

async function patchConfig(patch: Partial<LteEnbConfig>, toast?: string) {
    errorMsg.value = null;
    noticeMsg.value = null;
    const gen = ++configGeneration.value;
    const payload = {
        ...patch,
        ...(typeof state.value?.stateVersion === 'number' ? { expectedVersion: state.value.stateVersion } : {}),
        commandId: `lte-cfg-${gen}-${Date.now()}`,
    };
    try {
        const next = await updateLteConfig(payload);
        if (gen !== configGeneration.value) return;
        applyState(next);
        if (patch.backend === 'soapy-usdr') {
            rfContainmentConfirmed.value = false;
        }
        if (toast) noticeMsg.value = toast;
    } catch (err) {
        if (gen !== configGeneration.value) return;
        const msg = formatApiError(err);
        errorMsg.value = msg;
        if (isAuthFailureError(err)) {
            emit('auth-expired', msg);
        } else if (/\b409\b|stale|version|conflict/i.test(msg)) {
            void loadState();
        }
    }
}

async function handleToggleRun() {
    const s = state.value;
    if (!s || actionBusy.value) return;
    actionBusy.value = true;
    errorMsg.value = null;
    noticeMsg.value = null;
    try {
        if (isRunningOrTransitioning.value) {
            applyState(await stopLteEnb());
            noticeMsg.value = 'srsENB stopped cleanly and PCAP captures flushed.';
        } else {
            applyState(await startLteEnb(rfContainmentConfirmed.value));
            noticeMsg.value =
                s.config.backend === 'zmq-loopback'
                    ? 'Started srsENB in Zero-RF ZMQ Loopback mode.'
                    : `Started srsENB on Wavelet ${s.config.waveletBus} (${s.band.bandName}).`;
        }
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        actionBusy.value = false;
    }
}

async function handleDownloadPcap(kind: 'mac' | 's1ap') {
    errorMsg.value = null;
    try {
        const filename = await downloadLtePcap(kind);
        noticeMsg.value = `Downloaded Wireshark LTE ${kind.toUpperCase()} capture: ${filename}`;
    } catch (err) {
        errorMsg.value = formatApiError(err);
    }
}

async function copyText(text: string, which: 'cli' | 'epc') {
    if (!text) return;
    try {
        await navigator.clipboard?.writeText(text);
        if (which === 'cli') {
            copiedCmd.value = true;
            setTimeout(() => {
                copiedCmd.value = false;
            }, 1500);
        } else {
            copiedEpc.value = true;
            setTimeout(() => {
                copiedEpc.value = false;
            }, 1500);
        }
    } catch {
        // ignore clipboard failure
    }
}

function disconnectWs() {
    if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
    }
    if (ws) {
        const prev = ws;
        ws = null;
        try {
            prev.onopen = null;
            prev.onmessage = null;
            prev.onclose = null;
            prev.onerror = null;
            prev.close();
        } catch {
            // ignore
        }
    }
    wsConnected.value = false;
}

function connectWs() {
    disconnectWs();
    if (unmounted) return;
    const sock = new WebSocket(apiWsUrl('/wsdr/lte'));
    ws = sock;

    sock.onopen = () => {
        if (ws !== sock) return;
        wsConnected.value = true;
        void loadState();
    };

    sock.onmessage = (evt) => {
        if (ws !== sock) return;
        try {
            const msg = JSON.parse(String(evt.data));
            if (msg?.type === 'LTE_STATE' && msg.state) {
                applyState(msg.state as LteStateResponse);
            } else if (msg?.type === 'LTE_LOG' && msg.entry && state.value) {
                const entry = msg.entry as LteLogEntry;
                if (!state.value.recentLogs.some((l) => l.seq === entry.seq)) {
                    state.value = {
                        ...state.value,
                        recentLogs: [...state.value.recentLogs.slice(-249), entry],
                    };
                }
            }
        } catch {
            // ignore malformed frames
        }
    };

    sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
        wsConnected.value = false;
        if (!unmounted && reconnectTimer === undefined) {
            reconnectTimer = setTimeout(() => {
                reconnectTimer = undefined;
                connectWs();
            }, 3000);
        }
    };

    sock.onerror = () => {
        if (ws !== sock) return;
        wsConnected.value = false;
    };
}

defineExpose({
    refreshState: loadState,
});

function fmtUptime(sec: number): string {
    if (!sec) return '0s';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function fmtTime(iso: string): string {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour12: false });
}

function logColor(level: LteLogEntry['level']): string {
    if (level === 'error') return RED;
    if (level === 'warn') return AMBER;
    return SECONDARY_INK;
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
        <!-- Alerts -->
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
            <button v-if="errorMsg" type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss LTE error" @click="errorMsg = null">
                <X class="w-4 h-4" />
            </button>
        </div>

        <div
            v-if="noticeMsg"
            class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-mono"
            :style="tintStyle(GREEN, 12, 30)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <Check class="w-4 h-4 shrink-0" />
                <span class="truncate">{{ noticeMsg }}</span>
            </span>
            <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss LTE notice" @click="noticeMsg = null">
                <X class="w-4 h-4" />
            </button>
        </div>

        <!-- USB 2.0 Link Bandwidth Guardrail -->
        <div
            v-if="showUsb2Warning"
            class="rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs font-mono"
            :style="tintStyle(AMBER, 13, 34)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <Zap class="w-4 h-4 shrink-0" />
                <span>
                    Attached Wavelet uSDR is on a <strong>480 Mbps USB 2.0</strong> link (~40 MB/s sustained).
                    Current {{ state.config.nPrb }} PRB ({{ state.bandwidthBudget.fullDuplexMBps }} MB/s {{ state.config.linkFormat }}) may underflow — pack <strong>CS12</strong> or select ≤25 PRB.
                </span>
            </span>
            <button
                v-if="!isRunningOrTransitioning"
                type="button"
                class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1 text-[11px] font-semibold shrink-0"
                @click="patchConfig({ nPrb: 25, linkFormat: 'CS12' }, 'Applied USB 2.0-safe 25 PRB + CS12 link packing (34.6 MB/s).')"
            >
                <Zap class="w-3.5 h-3.5" />
                Set 25 PRB + CS12
            </button>
        </div>

        <!-- Multi-RAT / Passive RX Hardware Exclusivity Warning -->
        <div
            v-if="hardwareBusBlocked"
            class="rounded-lg px-4 py-2.5 flex items-center gap-2 text-xs font-mono"
            :style="tintStyle(ORANGE, 13, 34)"
        >
            <AlertTriangle class="w-4 h-4 shrink-0" />
            <span v-if="authoritativeLteBusClaim">
                <strong>{{ authoritativeLteBusClaim }}</strong> holds Wavelet bus <strong>{{ state.config.waveletBus }}</strong>. Stop the active owner or switch to Zero-RF ZMQ Loopback.
            </span>
            <span v-else-if="passiveRxBusContention">
                Zero-RF Passive RX Analyzer is currently streaming on <strong>{{ state.config.waveletBus }}</strong>. Stop Passive RX first, pick a different PCIe xMASS slot, or switch to Zero-RF ZMQ Loopback.
            </span>
            <span v-else-if="xmassBusContention">
                xMASS PCIe Spectrum capture is currently streaming on <strong>{{ state.config.waveletBus }}</strong>. Stop xMASS capture or select another PCIe slot before starting 4G srsENB.
            </span>
            <span v-else>
                2G GSM WebUSB BTS is currently holding USB Wavelet uSDR. Stop the 2G BTS before launching 4G srsENB on the same USB device, or target a PCIe xMASS slot / Zero-RF ZMQ Loopback.
            </span>
        </div>

        <!-- 4-Column LTE Instrument KPI Row -->
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <!-- KPI 1: eNB State & S1AP -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            srsENB 4G Runtime
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: statusColor }">
                            {{ state.status.toUpperCase() }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: s1Color }">
                            S1-C: {{ state.s1Status.toUpperCase() }} · {{ state.pid ? `PID ${state.pid} (${fmtUptime(state.uptimeSec)})` : `v${state.toolchain.srsenbVersion ?? '—'}` }}
                        </p>
                    </div>
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(statusColor, 12, 26)">
                        <Radio class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 2: LTE Carrier & PRB -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            LTE FDD Carrier (B{{ state.band.band }})
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ state.band.dlFreqMhz.toFixed(1) }} <span class="text-xs font-normal" :style="{ color: MUTED }">MHz</span>
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: CYAN }">
                            UL {{ state.band.ulFreqMhz.toFixed(1) }} · {{ state.config.nPrb }} PRB ({{ state.bandwidthBudget.channelBwMhz }} MHz)
                        </p>
                    </div>
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(GOLD, 10, 24)">
                        <Activity class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 3: Wavelet SoapyUSDR Hardware Sensor -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            Wavelet SoapyUSDR
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: state.waveletTelemetry?.boardTempC !== undefined ? GOLD : MUTED }">
                            {{ state.waveletTelemetry?.boardTempC !== undefined ? `${state.waveletTelemetry.boardTempC.toFixed(1)} °C` : `${state.waveletDevices.length} FOUND` }}
                        </p>
                        <p
                            class="text-[10.5px] font-mono tabular-nums truncate"
                            :style="{ color: state.waveletTelemetry?.loLocked ? GREEN : MUTED }"
                            :title="state.waveletTelemetry ? `CLK ${state.waveletTelemetry.clockLocked ? 'OK' : '—'} · LO ${state.waveletTelemetry.loLocked ? 'LOCK' : '—'} · ${state.waveletTelemetry.bus}` : ''"
                        >
                            {{ state.waveletTelemetry
                                ? `${state.waveletTelemetry.clockLocked && state.waveletTelemetry.loLocked ? 'CLK/LO LOCK' : 'UNLOCKED'} · ${state.waveletTelemetry.bus}`
                                : 'No driver=usdr detected' }}
                        </p>
                    </div>
                    <button
                        type="button"
                        class="p-2 rounded-lg transition-colors"
                        :style="tintStyle(CYAN, 10, 24)"
                        title="Re-probe Wavelet driver=usdr sensors & EPC status"
                        aria-label="Re-probe Wavelet sensors and EPC status"
                        :disabled="loading"
                        @click="handleDiscover"
                    >
                        <RefreshCw v-if="loading" class="w-4 h-4 animate-spin" />
                        <Thermometer v-else class="w-4 h-4" />
                    </button>
                </div>
            </div>

            <!-- KPI 4: Live Throughput & UEs -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            DL / UL Throughput
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ (latestCsv?.dlBitrateMbps ?? 0).toFixed(2) }}
                            <span class="text-xs font-normal" :style="{ color: MUTED }">Mbps</span>
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: totalRfFaults > 0 ? ORANGE : MUTED }">
                            UL {{ (latestCsv?.ulBitrateMbps ?? 0).toFixed(2) }} · {{ state.cellMetrics?.ues.length ?? 0 }} UEs · RACH {{ state.cellMetrics?.nofRach ?? 0 }}
                        </p>
                    </div>
                    <div class="flex flex-col items-end gap-1.5 shrink-0">
                        <div class="w-9 h-9 rounded-lg flex items-center justify-center" :style="tintStyle(CYAN, 10, 24)">
                            <Users class="w-4 h-4" />
                        </div>
                        <MiniSparkline :data="dlSparkline" :color="CYAN" :width="68" :height="20" />
                    </div>
                </div>
            </div>
        </div>

        <!-- Wavelet LTE Multi-RAT Presets -->
        <section class="glass-card gold-accent-top p-4 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                    <Zap class="w-4 h-4" :style="{ color: GOLD }" />
                    <div>
                        <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Wavelet 4G LTE Bench Profiles (srsENB + SoapyUSDR)
                        </h2>
                        <p class="text-[10.5px]" :style="{ color: MUTED }">
                            1-click 3GPP FDD channel &amp; Wavelet link-packing presets (never auto-transmits)
                        </p>
                    </div>
                </div>
                <span class="status-pill font-mono text-[10px]" :style="tintStyle(wsConnected ? GREEN : AMBER, 12, 26)">
                    WS /wsdr/lte {{ wsConnected ? 'LIVE' : 'CONNECTING' }}
                </span>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                <button
                    v-for="p in LTE_PRESETS"
                    :key="p.id"
                    type="button"
                    class="recessed-well p-3 text-left flex flex-col justify-between gap-2 transition-all hover:brightness-110 disabled:opacity-50"
                    :disabled="isRunningOrTransitioning"
                    @click="patchConfig(p.patch, `Loaded LTE preset: ${p.name}`)"
                >
                    <div class="space-y-1">
                        <div class="flex items-center justify-between gap-1.5">
                            <span class="status-pill font-mono text-[9.5px]" :style="tintStyle(p.patch.backend === 'zmq-loopback' ? GREEN : GOLD, 12, 26)">
                                {{ p.badge }}
                            </span>
                        </div>
                        <div class="text-xs font-semibold" :style="{ color: BRIGHT }">{{ p.name }}</div>
                        <p class="text-[10.5px] leading-relaxed" :style="{ color: MUTED }">{{ p.summary }}</p>
                    </div>
                    <div class="text-[10px] font-mono pt-1.5 flex items-center justify-between" style="border-top: 1px solid oklch(1 0 0 / 6%)">
                        <span :style="{ color: MUTED }">EARFCN {{ p.patch.dlEarfcn }}</span>
                        <span :style="{ color: GOLD }">Load →</span>
                    </div>
                </button>
            </div>
        </section>

        <!-- Main 12-Col Operational Grid -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <!-- Left 8-Col: RF/Cell Config + Live UE Table + srsENB Console -->
            <div class="lg:col-span-8 space-y-4">
                <!-- Wavelet Hardware & LTE Cell Configuration -->
                <section class="glass-card gold-accent-top p-5 space-y-4">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                eNodeB RF &amp; 3GPP Cell Configuration
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Wavelet driver=usdr SoapySDR transport, 3GPP TS 36.101 EARFCN/PRB, and S1-C/GTP-U binding
                            </p>
                        </div>
                        <span class="status-pill font-mono tabular-nums" :style="tintStyle(state.bandwidthBudget.usb2Safe ? GREEN : AMBER, 10, 24)">
                            {{ state.bandwidthBudget.sampleRateMsps }} MSps · {{ state.bandwidthBudget.fullDuplexMBps }} MB/s ({{ state.config.linkFormat }})
                        </span>
                    </div>

                    <!-- Transport & Hardware Row -->
                    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <div class="space-y-1">
                            <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                RF Transport Backend
                            </label>
                            <select
                                class="runtime-field w-full rounded px-2.5 py-1.5 text-xs font-mono"
                                :value="state.config.backend"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ backend: ($event.target as HTMLSelectElement).value as LteEnbConfig['backend'] })"
                            >
                                <option value="soapy-usdr">Wavelet SoapyUSDR (Hardware RF)</option>
                                <option value="zmq-loopback">Zero-RF ZMQ Loopback (Localhost TCP)</option>
                            </select>
                        </div>

                        <div class="space-y-1">
                            <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Wavelet SoapyUSDR Device
                            </label>
                            <select
                                v-if="state.config.backend === 'soapy-usdr'"
                                class="runtime-field w-full rounded px-2.5 py-1.5 text-xs font-mono"
                                :value="state.config.waveletBus"
                                :disabled="isRunningOrTransitioning || state.waveletDevices.length === 0"
                                @change="patchConfig({ waveletBus: ($event.target as HTMLSelectElement).value })"
                            >
                                <option v-if="state.waveletDevices.length === 0" value="">No Wavelet driver=usdr found</option>
                                <option v-for="d in state.waveletDevices" :key="d.id" :value="d.bus">
                                    {{ d.label }} ({{ d.transport.toUpperCase() }})
                                </option>
                            </select>
                            <div
                                v-else
                                class="runtime-field w-full rounded px-2.5 py-1.5 text-xs font-mono tabular-nums"
                                :style="{ color: GREEN }"
                            >
                                tcp://127.0.0.1:{{ state.config.zmqTxPort }} / :{{ state.config.zmqRxPort }}
                            </div>
                        </div>

                        <div class="space-y-1">
                            <label class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Channel Bandwidth (N_PRB)
                            </label>
                            <select
                                class="runtime-field w-full rounded px-2.5 py-1.5 text-xs font-mono"
                                :value="state.config.nPrb"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ nPrb: Number(($event.target as HTMLSelectElement).value) as LtePrbCount })"
                            >
                                <option v-for="opt in PRB_OPTIONS" :key="opt.value" :value="opt.value">
                                    {{ opt.label }}
                                </option>
                            </select>
                        </div>
                    </div>

                    <!-- EARFCN / Identity / MME Row -->
                    <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2.5">
                        <div class="space-y-1">
                            <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">DL EARFCN</label>
                            <input
                                type="number"
                                class="runtime-field w-full rounded px-2 py-1 text-xs font-mono tabular-nums"
                                :value="state.config.dlEarfcn"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ dlEarfcn: Number(($event.target as HTMLInputElement).value) })"
                            />
                        </div>
                        <div class="space-y-1">
                            <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">MCC</label>
                            <input
                                type="text"
                                maxlength="3"
                                class="runtime-field w-full rounded px-2 py-1 text-xs font-mono tabular-nums"
                                :value="state.config.mcc"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ mcc: ($event.target as HTMLInputElement).value })"
                            />
                        </div>
                        <div class="space-y-1">
                            <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">MNC</label>
                            <input
                                type="text"
                                maxlength="3"
                                class="runtime-field w-full rounded px-2 py-1 text-xs font-mono tabular-nums"
                                :value="state.config.mnc"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ mnc: ($event.target as HTMLInputElement).value })"
                            />
                        </div>
                        <div class="space-y-1">
                            <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">PCI (0–503)</label>
                            <input
                                type="number"
                                min="0"
                                max="503"
                                class="runtime-field w-full rounded px-2 py-1 text-xs font-mono tabular-nums"
                                :value="state.config.pci"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ pci: Number(($event.target as HTMLInputElement).value) })"
                            />
                        </div>
                        <div class="space-y-1">
                            <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">TAC</label>
                            <input
                                type="number"
                                min="1"
                                max="65535"
                                class="runtime-field w-full rounded px-2 py-1 text-xs font-mono tabular-nums"
                                :value="state.config.tac"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ tac: Number(($event.target as HTMLInputElement).value) })"
                            />
                        </div>
                        <div class="space-y-1">
                            <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">MME S1-C IP</label>
                            <input
                                type="text"
                                class="runtime-field w-full rounded px-2 py-1 text-xs font-mono tabular-nums"
                                :value="state.config.mmeAddr"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ mmeAddr: ($event.target as HTMLInputElement).value })"
                            />
                        </div>
                    </div>

                    <!-- Wavelet SoapyUSDR RX/TX Gain Staging & Link Packing -->
                    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <div class="recessed-well p-3 space-y-1.5">
                            <div class="flex items-center justify-between text-[10px] font-mono">
                                <span :style="{ color: SECONDARY_INK }">RX GAIN (5–97 dB)</span>
                                <span class="font-bold" :style="{ color: CYAN }">{{ state.config.rxGainDb }} dB</span>
                            </div>
                            <input
                                type="range"
                                class="obsidian-slider w-full"
                                min="5"
                                max="97"
                                step="1"
                                :value="state.config.rxGainDb"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ rxGainDb: Number(($event.target as HTMLInputElement).value) })"
                            />
                        </div>

                        <div class="recessed-well p-3 space-y-1.5">
                            <div class="flex items-center justify-between text-[10px] font-mono">
                                <span :style="{ color: SECONDARY_INK }">TX GAIN (-35..+21 dB)</span>
                                <span class="font-bold" :style="{ color: GOLD }">{{ state.config.txGainDb }} dB</span>
                            </div>
                            <input
                                type="range"
                                class="obsidian-slider w-full"
                                min="-35"
                                max="21"
                                step="1"
                                :value="state.config.txGainDb"
                                :disabled="isRunningOrTransitioning"
                                @change="patchConfig({ txGainDb: Number(($event.target as HTMLInputElement).value) })"
                            />
                        </div>

                        <div class="recessed-well p-3 flex flex-col justify-between gap-2">
                            <span class="text-[10px] font-mono uppercase tracking-wider" :style="{ color: MUTED }">
                                Link Packing &amp; PCAP
                            </span>
                            <div class="flex items-center justify-between gap-2 text-[10.5px] font-mono">
                                <button
                                    type="button"
                                    class="px-2 py-0.5 rounded"
                                    :disabled="isRunningOrTransitioning"
                                    :style="tintStyle(state.config.linkFormat === 'CS12' ? CYAN : GOLD, 12, 26)"
                                    @click="patchConfig({ linkFormat: state.config.linkFormat === 'CS16' ? 'CS12' : 'CS16' })"
                                >
                                    {{ state.config.linkFormat }}
                                </button>
                                <label class="inline-flex items-center gap-1 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3 w-3 accent-amber-400"
                                        :checked="state.config.pcapMacEnable"
                                        :disabled="isRunningOrTransitioning"
                                        @change="patchConfig({ pcapMacEnable: ($event.target as HTMLInputElement).checked })"
                                    />
                                    MAC
                                </label>
                                <label class="inline-flex items-center gap-1 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3 w-3 accent-amber-400"
                                        :checked="state.config.pcapS1apEnable"
                                        :disabled="isRunningOrTransitioning"
                                        @change="patchConfig({ pcapS1apEnable: ($event.target as HTMLInputElement).checked })"
                                    />
                                    S1AP
                                </label>
                            </div>
                        </div>
                    </div>

                    <!-- Exact CLI Preview -->
                    <div class="recessed-well p-2.5 flex items-center justify-between gap-2">
                        <code class="text-[10px] font-mono truncate" :style="{ color: CYAN }" :title="state.commandPreview">
                            $ {{ state.commandPreview }}
                        </code>
                        <button
                            type="button"
                            class="inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-mono shrink-0"
                            :style="tintStyle(copiedCmd ? GREEN : GOLD, 10, 24)"
                            @click="copyText(state.commandPreview, 'cli')"
                        >
                            <Check v-if="copiedCmd" class="w-3 h-3" />
                            <Copy v-else class="w-3 h-3" />
                            {{ copiedCmd ? 'Copied' : 'Copy CLI' }}
                        </button>
                    </div>
                </section>

                <!-- Attached UEs & Live 3GPP Radio KPIs (from real report.json) -->
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <Users class="w-4 h-4" :style="{ color: GOLD }" />
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                Attached LTE UEs &amp; MAC/PHY KPIs
                            </h2>
                        </div>
                        <div class="flex items-center gap-2 text-[10px] font-mono tabular-nums">
                            <span class="status-pill" :style="tintStyle(CYAN, 10, 24)">
                                {{ state.cellMetrics?.ues.length ?? 0 }} UEs · PCI {{ state.cellMetrics?.pci ?? state.config.pci }}
                            </span>
                            <span class="status-pill" :style="tintStyle(totalRfFaults > 0 ? ORANGE : GREEN, 10, 24)">
                                L:{{ state.rfLate }} U:{{ state.rfUnderflows }} O:{{ state.rfOverruns }}
                            </span>
                        </div>
                    </div>

                    <div class="recessed-well overflow-x-auto">
                        <table class="w-full text-left border-collapse text-[11px] font-mono tabular-nums">
                            <thead>
                                <tr style="border-bottom: 1px solid oklch(1 0 0 / 8%); color: oklch(0.6 0.01 260)" class="text-[9.5px] uppercase">
                                    <th class="py-2 px-2.5">RNTI</th>
                                    <th class="py-2 px-2">DL CQI</th>
                                    <th class="py-2 px-2">DL MCS</th>
                                    <th class="py-2 px-2">DL Mbps</th>
                                    <th class="py-2 px-2">DL BLER</th>
                                    <th class="py-2 px-2">UL SNR</th>
                                    <th class="py-2 px-2">UL MCS</th>
                                    <th class="py-2 px-2">UL Mbps</th>
                                    <th class="py-2 px-2.5 text-right">UL BLER / BSR</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-if="!state.cellMetrics || state.cellMetrics.ues.length === 0">
                                    <td colspan="9" class="py-6 px-4 text-center" :style="{ color: MUTED }">
                                        {{ isRunningOrTransitioning
                                            ? 'eNodeB active — awaiting UE RACH / RRC attach (metrics live from report.json).'
                                            : 'Start srsENB to stream live per-UE CQI, MCS, BLER, SNR, and throughput metrics.' }}
                                    </td>
                                </tr>
                                <tr
                                    v-for="ue in state.cellMetrics?.ues ?? []"
                                    :key="ue.rnti"
                                    style="border-bottom: 1px solid oklch(1 0 0 / 5%)"
                                >
                                    <td class="py-2 px-2.5 font-semibold" :style="{ color: GOLD }">{{ ue.rntiHex }}</td>
                                    <td class="py-2 px-2" :style="{ color: CYAN }">{{ ue.dlCqi }}</td>
                                    <td class="py-2 px-2" :style="{ color: BRIGHT }">{{ ue.dlMcs }}</td>
                                    <td class="py-2 px-2" :style="{ color: GREEN }">{{ ue.dlBitrateMbps.toFixed(2) }}</td>
                                    <td class="py-2 px-2" :style="{ color: ue.dlBlerPct > 10 ? ORANGE : SECONDARY_INK }">{{ ue.dlBlerPct }}%</td>
                                    <td class="py-2 px-2" :style="{ color: CYAN }">{{ ue.ulSnrDb }} dB</td>
                                    <td class="py-2 px-2" :style="{ color: BRIGHT }">{{ ue.ulMcs }}</td>
                                    <td class="py-2 px-2" :style="{ color: GREEN }">{{ ue.ulBitrateMbps.toFixed(2) }}</td>
                                    <td class="py-2 px-2.5 text-right" :style="{ color: MUTED }">{{ ue.ulBlerPct }}% · {{ ue.bsrBytes }} B</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </section>

                <!-- Live srsENB Console Stream -->
                <section class="glass-card gold-accent-top p-4 space-y-2.5">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <Terminal class="w-4 h-4" :style="{ color: GOLD }" />
                            <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                Live srsENB Process Output
                            </h2>
                        </div>
                        <span class="status-pill font-mono text-[10px] tabular-nums" :style="tintStyle(CYAN, 10, 24)">
                            {{ state.recentLogs.length }} LINES
                        </span>
                    </div>

                    <div class="recessed-well p-3 font-mono text-[10.5px] leading-relaxed overflow-y-auto space-y-0.5" style="max-height: 220px">
                        <div v-if="state.recentLogs.length === 0" :style="{ color: MUTED }">
                            No srsENB output yet. Launch srsENB (Wavelet SoapyUSDR or Zero-RF ZMQ Loopback) to inspect live startup &amp; S1AP logs.
                        </div>
                        <div
                            v-for="entry in state.recentLogs.slice(-80)"
                            :key="entry.seq"
                            class="flex gap-2 break-all"
                        >
                            <span class="shrink-0 tabular-nums" :style="{ color: MUTED }">{{ fmtTime(entry.timestamp) }}</span>
                            <span :style="{ color: logColor(entry.level) }">{{ entry.text }}</span>
                        </div>
                    </div>
                </section>
            </div>

            <!-- Right 4-Col: RF Containment Interlock, EPC S1-C, PCAP Downloads & Nemotron VL RCA -->
            <div class="lg:col-span-4 space-y-4">
                <!-- RF Containment Interlock & Launch Card -->
                <section class="glass-card gold-accent-top p-5 space-y-3.5">
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                LTE RF Gate &amp; eNB Control
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Managed srsENB lifecycle with hardware RF safety lock
                            </p>
                        </div>
                        <span
                            class="status-pill font-mono"
                            :style="tintStyle(state.rfRadiating ? RED : (state.config.backend === 'zmq-loopback' ? GREEN : GOLD), 12, 28)"
                        >
                            {{ state.rfRadiating ? 'RF LIVE' : (state.config.backend === 'zmq-loopback' ? 'ZERO RF' : 'STANDBY') }}
                        </span>
                    </div>

                    <div
                        v-if="state.config.backend === 'soapy-usdr'"
                        class="rounded-md p-3 space-y-2"
                        :style="tintStyle(AMBER, 9, 26)"
                    >
                        <div class="flex items-center gap-1.5 text-xs font-semibold" :style="{ color: AMBER }">
                            <ShieldAlert class="w-4 h-4 shrink-0" />
                            <span>Licensed LTE Spectrum Containment</span>
                        </div>
                        <p class="text-[11px] leading-relaxed" :style="{ color: SECONDARY_INK }">
                            Transmitting 4G LTE on {{ state.band.bandName }} ({{ state.band.dlFreqMhz }} MHz) requires a Faraday cage / RF shield box, ≥30–60 dB inline attenuators, or a 50 Ω load.
                        </p>
                        <label class="flex items-start gap-2 text-[11px] font-medium select-none" :style="{ color: BRIGHT }">
                            <input
                                v-model="rfContainmentConfirmed"
                                type="checkbox"
                                class="mt-0.5 h-3.5 w-3.5 rounded accent-amber-400 shrink-0"
                                :disabled="isRunningOrTransitioning"
                            />
                            <span>I confirm RF containment / ≥30–60 dB attenuation is in place</span>
                        </label>
                    </div>
                    <div
                        v-else
                        class="rounded-md p-3 text-[11px] leading-relaxed flex items-start gap-2"
                        :style="tintStyle(GREEN, 10, 26)"
                    >
                        <ShieldCheck class="w-4 h-4 shrink-0 mt-0.5" />
                        <span>
                            <strong>Zero-RF ZMQ Loopback:</strong> IQ samples stay strictly inside local TCP sockets (<code class="font-mono">127.0.0.1:{{ state.config.zmqTxPort }}</code> / <code class="font-mono">:{{ state.config.zmqRxPort }}</code>). Zero RF emitted.
                        </span>
                    </div>

                    <button
                        type="button"
                        class="w-full inline-flex items-center justify-center gap-2 rounded-md px-4 py-2.5 text-xs font-bold uppercase tracking-wider disabled:opacity-45 disabled:cursor-not-allowed"
                        :class="isRunningOrTransitioning ? 'runtime-button-danger' : 'runtime-button gold-glow'"
                        :disabled="startDisabled"
                        @click="handleToggleRun"
                    >
                        <Square v-if="isRunningOrTransitioning" class="w-3.5 h-3.5 fill-current" />
                        <Play v-else class="w-3.5 h-3.5 fill-current" />
                        {{ actionBusy ? 'Applying...' : (isRunningOrTransitioning ? 'Stop srsENB' : 'Start srsENB') }}
                    </button>
                </section>

                <!-- Wavelet Hardware Details & EPC Status -->
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <Server class="w-4 h-4" :style="{ color: CYAN }" />
                            <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                4G EPC / MME &amp; Hardware Probe
                            </h3>
                        </div>
                        <span
                            class="status-pill font-mono text-[9.5px]"
                            :style="tintStyle(state.epc.listeningLocal || state.epc.srsepcRunning ? GREEN : AMBER, 12, 26)"
                        >
                            {{ state.epc.listeningLocal || state.epc.srsepcRunning ? 'EPC ONLINE' : 'EPC STANDBY' }}
                        </span>
                    </div>

                    <div class="recessed-well p-3">
                        <dl class="runtime-evidence-facts">
                            <dt>MME S1-C</dt>
                            <dd>{{ state.epc.mmeAddr }}:{{ state.epc.sctpPort }} (SCTP)</dd>
                            <dt>srsepc / SGi</dt>
                            <dd>{{ state.epc.srsepcRunning ? 'RUNNING' : 'STOPPED' }} · TUN {{ state.epc.sgiTunPresent ? 'UP' : 'DOWN' }}</dd>
                            <dt>Wavelet Board</dt>
                            <dd>{{ state.waveletTelemetry?.boardRev ?? '—' }}</dd>
                            <dt>Firmware ID</dt>
                            <dd class="truncate" :title="state.waveletTelemetry?.firmwareId ?? ''">
                                {{ state.waveletTelemetry?.firmwareId?.split(' ')[0] ?? '—' }}
                            </dd>
                            <dt>USB / Link</dt>
                            <dd>{{ state.waveletTelemetry?.linkSpeedMbps ? `${state.waveletTelemetry.linkSpeedMbps} Mbps` : '—' }}</dd>
                            <dt>RF Plugins</dt>
                            <dd class="truncate" :title="state.toolchain.activeRfPlugins.join(', ')">
                                {{
                                    state.toolchain.activeRfPlugins
                                        .map((p) => p.replace(/^libsrsran_rf_/, '').replace(/\.so$/, ''))
                                        .join(', ') || '—'
                                }}
                            </dd>
                        </dl>
                    </div>

                    <div class="recessed-well p-2.5 flex items-center justify-between gap-2">
                        <code class="text-[10px] font-mono truncate" :style="{ color: SECONDARY_INK }">
                            $ {{ state.epcCommandHint }}
                        </code>
                        <button
                            type="button"
                            class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono shrink-0"
                            :style="tintStyle(copiedEpc ? GREEN : CYAN, 10, 24)"
                            @click="copyText(state.epcCommandHint, 'epc')"
                        >
                            <Check v-if="copiedEpc" class="w-3 h-3" />
                            <Copy v-else class="w-3 h-3" />
                            {{ copiedEpc ? 'Copied' : 'Copy' }}
                        </button>
                    </div>
                </section>

                <!-- Wireshark PCAP Export & Nemotron VL LTE RCA -->
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex items-center gap-2">
                        <Cpu class="w-4 h-4" :style="{ color: GOLD }" />
                        <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Wireshark Captures &amp; VL RCA
                        </h3>
                    </div>

                    <div class="grid grid-cols-2 gap-2">
                        <button
                            type="button"
                            class="runtime-button inline-flex items-center justify-center gap-1.5 rounded px-2.5 py-2 text-[10.5px] font-semibold disabled:opacity-45 disabled:cursor-not-allowed"
                            :disabled="!state.pcaps.mac.available"
                            @click="handleDownloadPcap('mac')"
                        >
                            <Download class="w-3.5 h-3.5" />
                            MAC .PCAP
                        </button>
                        <button
                            type="button"
                            class="runtime-button inline-flex items-center justify-center gap-1.5 rounded px-2.5 py-2 text-[10.5px] font-semibold disabled:opacity-45 disabled:cursor-not-allowed"
                            :disabled="!state.pcaps.s1ap.available"
                            @click="handleDownloadPcap('s1ap')"
                        >
                            <Download class="w-3.5 h-3.5" />
                            S1AP .PCAP
                        </button>
                    </div>

                    <div class="text-[10px] font-mono tabular-nums flex items-center justify-between" :style="{ color: MUTED }">
                        <span>MAC (DLT 149): {{ state.pcaps.mac.bytes }} B</span>
                        <span>S1AP (DLT 150): {{ state.pcaps.s1ap.bytes }} B</span>
                    </div>

                    <button
                        type="button"
                        class="w-full inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-[11px] font-bold uppercase tracking-wider"
                        :style="tintStyle(PURPLE, 16, 38)"
                        @click="emit('audit-lte-vl', state)"
                    >
                        <Sparkles class="w-3.5 h-3.5" />
                        Audit LTE eNB + RF in Nemotron VL (120B)
                    </button>
                </section>
            </div>
        </div>
    </div>
    <section
        v-else
        class="glass-card gold-accent-top p-6 flex flex-wrap items-center justify-between gap-3"
        aria-label="4G LTE initialization status"
    >
        <div class="flex items-center gap-2.5">
            <Radio class="w-5 h-5" :style="{ color: errorMsg ? RED : GOLD }" />
            <div>
                <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                    {{ errorMsg ? '4G LTE Service Unreachable' : 'Loading 4G LTE eNodeB State...' }}
                </h2>
                <p class="text-xs font-mono mt-0.5" :style="{ color: errorMsg ? RED : MUTED }">
                    {{ errorMsg || 'Querying /api/v1/lte/state...' }}
                </p>
            </div>
        </div>
        <button
            type="button"
            class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold"
            :disabled="loading"
            @click="loadState"
        >
            <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
            {{ loading ? 'Retrying...' : 'Retry' }}
        </button>
    </section>
</template>
