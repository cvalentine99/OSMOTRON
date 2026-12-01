<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    Activity,
    AlertTriangle,
    ChevronDown,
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
import type { SpectrumFrame } from '@osmoweb/frontend-core/osmo';
import type { createCommandController } from '@/composables/useCommandController';
import type { SpectrumWsState } from '@/composables/useSpectrumStore';
import { isAuthFailureError } from '@/composables/useSessionResilience';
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
    formatClockTime,
    formatCounter,
    formatDbfs,
    formatDb,
    formatFreqMhz,
    formatRateMBps,
    formatSampleRate,
    formatTemperatureC,
} from '@/lib/telemetryFormat';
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
    formatApiError,
    tintStyle,
} from '@/lib/obsidian';

const props = withDefaults(defineProps<{
    gsmBtsRunning?: boolean;
    lteActiveBus?: string | null;
    activeXmassBus?: string | null;
    authoritativeBusClaims?: Array<{ bus: string; owner: string }>;
    safetyLatched?: boolean;
    commandController?: ReturnType<typeof createCommandController>;
}>(), {
    gsmBtsRunning: false,
    lteActiveBus: null,
    activeXmassBus: null,
    authoritativeBusClaims: () => [],
    safetyLatched: false,
    commandController: undefined,
});

const emit = defineEmits<{
    (event: 'state-change', state: UsdrStateResponse): void;
    (event: 'spectrum-frame', frame: SpectrumFrame, meta?: { deviceIdentity: string | null }): void;
    (event: 'ws-state-change', state: SpectrumWsState): void;
    (event: 'poll-error', error: string | null): void;
    (event: 'auth-expired', reason: string): void;
    (event: 'audit-rfic-vl', state: UsdrStateResponse): void;
}>();

const state = ref<UsdrStateResponse | null>(null);
const loading = ref(false);
const actionBusy = ref(false);
const errorMsg = ref<string | null>(null);
const wsState = ref<SpectrumWsState>('connecting');
const lastStateReceiptMs = ref<number | null>(null);
const freqInputMhz = ref('100.100');
const freqEditing = ref(false);
const bwInputMhz = ref('2.0');
const bwEditing = ref(false);
const inspectorExpanded = ref(false);
const configGeneration = ref(0);
const latestConfigReq = ref<Partial<UsdrPassiveConfig> | null>(null);
const configStatusNote = ref<{ status: string; detail: string } | null>(null);

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let unmounted = false;

const BAND_PRESETS: Array<{
    id: string;
    label: string;
    sub: string;
    patch: Partial<UsdrPassiveConfig>;
}> = [
    { id: 'fm', label: 'FM Broadcast', sub: '100.1 MHz · 2 MS/s', patch: { centerFreqHz: 100_100_000, sampleRateHz: 2_000_000, bandwidthHz: 2_000_000, rxAntenna: 'AUTO' } },
    { id: 'ism433', label: 'ISM 433', sub: '433.92 MHz · 2 MS/s', patch: { centerFreqHz: 433_920_000, sampleRateHz: 2_000_000, bandwidthHz: 2_000_000, rxAntenna: 'AUTO' } },
    { id: 'gsm900', label: 'EGSM-900 DL', sub: '925.2 MHz · 2 MS/s', patch: { centerFreqHz: 925_200_000, sampleRateHz: 2_000_000, bandwidthHz: 2_000_000, rxAntenna: 'AUTO' } },
    { id: 'ism915', label: 'ISM 915', sub: '915.0 MHz · 4 MS/s', patch: { centerFreqHz: 915_000_000, sampleRateHz: 4_000_000, bandwidthHz: 4_000_000, rxAntenna: 'AUTO' } },
    { id: 'lteb3', label: 'DCS / LTE B3', sub: '1842.5 MHz · 4 MS/s', patch: { centerFreqHz: 1_842_500_000, sampleRateHz: 4_000_000, bandwidthHz: 4_000_000, rxAntenna: 'AUTO' } },
    { id: 'wifi24', label: '2.4 GHz ISM', sub: '2437 MHz · 5 MS/s', patch: { centerFreqHz: 2_437_000_000, sampleRateHz: 5_000_000, bandwidthHz: 5_000_000, rxAntenna: 'AUTO' } },
    { id: 'lteb7', label: 'LTE Band 7', sub: '2680 MHz · 4 MS/s', patch: { centerFreqHz: 2_680_000_000, sampleRateHz: 4_000_000, bandwidthHz: 4_000_000, rxAntenna: 'AUTO' } },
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

const activeDevice = computed(() => {
    const s = state.value;
    if (!s || !s.config.bus) return null;
    return s.devices.find((d) => d.bus === s.config.bus) ?? null;
});

const deviceIdentityLabel = computed<string | null>(() => {
    if (!state.value) return null;
    if (activeDevice.value) {
        return `${activeDevice.value.label} (${activeDevice.value.serial || activeDevice.value.bus})`;
    }
    if (state.value.config.bus) return state.value.config.bus;
    return null;
});

const liveTempC = computed(() => state.value?.liveSensors?.boardTempC ?? state.value?.probeTelemetry?.boardTempC ?? null);
const clockLocked = computed(() => state.value?.liveSensors?.clockLocked ?? state.value?.probeTelemetry?.clockLocked);
const refLocked = computed(() => state.value?.liveSensors?.refLocked ?? state.value?.probeTelemetry?.refLocked);
const loLocked = computed(() => state.value?.liveSensors?.loLocked ?? state.value?.probeTelemetry?.loLocked);

const isSelectedBusUsb = computed(() => {
    const bus = state.value?.config.bus ?? '';
    return bus.startsWith('usb@');
});

const authoritativeClaimOwner = computed<string | null>(() => {
    const bus = state.value?.config.bus;
    if (!bus) return null;
    const match = props.authoritativeBusClaims.find(
        (c) => c.bus === bus && !/usdr.*passive/i.test(c.owner),
    );
    return match ? match.owner : null;
});

const contentionHolder = computed<string | null>(() => {
    const bus = state.value?.config.bus;
    if (!bus) return null;
    if (authoritativeClaimOwner.value) return authoritativeClaimOwner.value;
    if (props.gsmBtsRunning && isSelectedBusUsb.value) return '2G GSM WebUSB BTS';
    if (props.lteActiveBus && props.lteActiveBus === bus) return '4G LTE srsENB';
    if (props.activeXmassBus && props.activeXmassBus === bus) return 'xMASS PCIe Spectrum';
    return null;
});

const contentionBlocked = computed(() => contentionHolder.value !== null);

const startStopBlocker = computed<string | null>(() => {
    const s = state.value;
    if (!s) return 'Waiting for uSDR backend state';
    if (actionBusy.value) return 'Passive RX transition in progress';
    if (isStreaming.value) return null;
    if (props.safetyLatched) return 'Hardware safety latch active — recover latch before capture';
    if (!s.pythonSoapyReady) return 'SoapySDR Python worker unavailable on backend';
    if (s.devices.length === 0) return 'No Wavelet uSDR hardware detected';
    if (!s.config.bus) return 'Select an active Wavelet bus';
    if (contentionBlocked.value) return `Bus claimed by ${contentionHolder.value}`;
    return null;
});

const startStopDisabled = computed(() => Boolean(startStopBlocker.value));

const latestConfigCommand = computed(() => props.commandController?.getRecord('usdr:config') ?? null);

function setWsState(next: SpectrumWsState) {
    wsState.value = next;
    emit('ws-state-change', next);
}

let lastAppliedStateVersion = 0;

function applyState(next: UsdrStateResponse, forceSync = false, skipConfigInputs = false, forceReconcile = false) {
    if (!forceReconcile && typeof next.stateVersion === 'number' && next.stateVersion < lastAppliedStateVersion) {
        return;
    }
    if (typeof next.stateVersion === 'number') {
        lastAppliedStateVersion = Math.max(lastAppliedStateVersion, next.stateVersion);
    }
    state.value = next;
    lastStateReceiptMs.value = Date.now();
    if (!skipConfigInputs) {
        if (forceSync || !freqEditing.value) {
            freqInputMhz.value = (next.config.centerFreqHz / 1_000_000).toFixed(3);
        }
        if (forceSync || !bwEditing.value) {
            bwInputMhz.value = (next.config.bandwidthHz / 1_000_000).toFixed(1);
        }
    }
    if (next.liveSensors && props.commandController) {
        props.commandController.applyReadback<Partial<UsdrPassiveConfig>, NonNullable<UsdrStateResponse['liveSensors']>>(
            'usdr:config',
            next.liveSensors,
            (accepted, observed) => {
                const keys = Object.keys(accepted) as Array<keyof UsdrPassiveConfig>;
                if (keys.length === 0) return 'unverifiable';
                if (next.readbackMismatch) return 'mismatch';

                for (const key of keys) {
                    const wanted = accepted[key];
                    if (wanted === undefined) continue;
                    switch (key) {
                        case 'centerFreqHz':
                            if (typeof observed.actualFreqHz !== 'number') return 'unverifiable';
                            if (Math.abs((wanted as number) - observed.actualFreqHz) > 1000) return 'mismatch';
                            break;
                        case 'sampleRateHz':
                            if (typeof observed.actualSampleRateHz !== 'number') return 'unverifiable';
                            if (Math.abs((wanted as number) - observed.actualSampleRateHz) > 1000) return 'mismatch';
                            break;
                        case 'bandwidthHz':
                            if (typeof observed.actualBandwidthHz !== 'number') return 'unverifiable';
                            if (Math.abs((wanted as number) - observed.actualBandwidthHz) > 1000) return 'mismatch';
                            break;
                        case 'lnaDb':
                            if (typeof observed.lnaDb !== 'number') return 'unverifiable';
                            if (wanted !== observed.lnaDb) return 'mismatch';
                            break;
                        case 'vga1Db':
                            if (typeof observed.vga1Db !== 'number') return 'unverifiable';
                            if (wanted !== observed.vga1Db) return 'mismatch';
                            break;
                        case 'vga2Db':
                            if (typeof observed.vga2Db !== 'number') return 'unverifiable';
                            if (wanted !== observed.vga2Db) return 'mismatch';
                            break;
                        case 'rxAntenna':
                            if (typeof observed.rxAntenna !== 'string') return 'unverifiable';
                            if (wanted !== observed.rxAntenna) return 'mismatch';
                            break;
                        case 'clockSource':
                            if (typeof observed.clockSource !== 'string') return 'unverifiable';
                            if (wanted !== observed.clockSource) return 'mismatch';
                            break;
                        case 'dcRemoval':
                            if (typeof observed.dcRemoval !== 'boolean') return 'unverifiable';
                            if (wanted !== observed.dcRemoval) return 'mismatch';
                            break;
                        default:
                            // Fields without hardware sensor readback (e.g. bus, linkFormat) stay acknowledged/unverified
                            return 'unverifiable';
                    }
                }
                return 'verified';
            },
            next.readbackMismatch ?? undefined,
        );
    }
    emit('state-change', next);
}

async function loadState() {
    loading.value = true;
    errorMsg.value = null;
    try {
        const next = await fetchUsdrState();
        applyState(next, true, false, true);
        emit('poll-error', null);
    } catch (err) {
        const msg = formatApiError(err);
        errorMsg.value = msg;
        emit('poll-error', msg);
        if (isAuthFailureError(err)) {
            emit('auth-expired', msg);
        }
    } finally {
        loading.value = false;
    }
}

async function handleDiscover() {
    loading.value = true;
    errorMsg.value = null;
    try {
        const next = await discoverUsdrHardware();
        applyState(next, true, false, true);
        emit('poll-error', null);
    } catch (err) {
        const msg = formatApiError(err);
        errorMsg.value = msg;
        emit('poll-error', msg);
        if (isAuthFailureError(err)) {
            emit('auth-expired', msg);
        }
    } finally {
        loading.value = false;
    }
}

async function patchConfig(patch: Partial<UsdrPassiveConfig>) {
    errorMsg.value = null;
    const gen = ++configGeneration.value;
    latestConfigReq.value = { ...(state.value?.config ?? {}), ...patch };

    // Optimistically reflect requested center/rate input text so subsequent rapid edits see latest requested state
    if (patch.centerFreqHz !== undefined) {
        freqInputMhz.value = (patch.centerFreqHz / 1_000_000).toFixed(3);
    }
    if (patch.bandwidthHz !== undefined) {
        bwInputMhz.value = (patch.bandwidthHz / 1_000_000).toFixed(1);
    }

    const payload = {
        ...patch,
        ...(typeof state.value?.stateVersion === 'number' ? { expectedVersion: state.value.stateVersion } : {}),
        commandId: `usdr-cfg-${gen}-${Date.now()}`,
    };
    const execute = () => updateUsdrConfig(payload);

    if (props.commandController) {
        configStatusNote.value = { status: 'pending', detail: 'Applying tuning configuration...' };
        const outcome = await props.commandController.runGuardedCommand(
            'usdr:config',
            {
                label: 'Update Passive RX config',
                requestedValue: patch,
                extractAccepted: (res) => {
                    const acceptedSubset: Partial<UsdrPassiveConfig> = {};
                    for (const key of Object.keys(patch) as Array<keyof UsdrPassiveConfig>) {
                        if (patch[key] !== undefined) {
                            (acceptedSubset as Record<string, unknown>)[key] = res.config[key];
                        }
                    }
                    return acceptedSubset;
                },
                onAccepted: (res) => {
                    if (gen !== configGeneration.value) return;
                    applyState(res, true);
                    configStatusNote.value = {
                        status: 'acknowledged',
                        detail: res.liveSensors
                            ? `Accepted ${formatFreqMhz(res.config.centerFreqHz)} · ${formatSampleRate(res.config.sampleRateHz)}`
                            : `Accepted by backend (${formatFreqMhz(res.config.centerFreqHz)} · ${formatSampleRate(res.config.sampleRateHz)}) — awaiting hardware readback`,
                    };
                },
                onRejected: (msg) => {
                    if (gen !== configGeneration.value) return;
                    errorMsg.value = msg;
                    configStatusNote.value = { status: 'rejected', detail: msg };
                    if (isAuthFailureError(msg)) {
                        emit('auth-expired', msg);
                    } else if (/\b409\b|stale|version|conflict/i.test(msg)) {
                        void loadState();
                    }
                },
            },
            execute,
        );
        if (outcome.status === 'superseded') return;
        return;
    }

    try {
        const next = await execute();
        if (gen !== configGeneration.value) return; // Ignore stale out-of-order reply
        applyState(next, true);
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
    if (state.value && targetHz === state.value.config.centerFreqHz && configGeneration.value === 0) {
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
    const baseHz = latestConfigReq.value?.centerFreqHz ?? state.value.config.centerFreqHz;
    const nextHz = Math.max(100_000, Math.min(3_800_000_000, baseHz + deltaKhz * 1000));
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
        const msg = formatApiError(err);
        errorMsg.value = msg;
        if (isAuthFailureError(err)) {
            emit('auth-expired', msg);
        }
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
}

function connectWs() {
    disconnectWs();
    if (unmounted) return;
    setWsState('connecting');
    const sock = new WebSocket(apiWsUrl('/wsdr/usdr'));
    ws = sock;

    sock.onopen = () => {
        if (ws !== sock) return;
        setWsState('connected');
        void loadState();
    };

    sock.onmessage = (evt) => {
        if (ws !== sock) return;
        try {
            const msg = JSON.parse(String(evt.data));
            if (msg?.type === 'USDR_STATE' && msg.state) {
                const pendingConfig = latestConfigCommand.value?.status === 'pending';
                applyState(msg.state as UsdrStateResponse, false, pendingConfig);
            } else if (msg?.type === 'SPECTRUM_FRAME' && msg.frame && Array.isArray(msg.frame.binsDb)) {
                const raw = msg.frame;
                emit(
                    'spectrum-frame',
                    {
                        ...raw,
                        binsDb: new Float32Array(raw.binsDb),
                    },
                    { deviceIdentity: deviceIdentityLabel.value },
                );
            }
        } catch {
            // ignore malformed WS frames
        }
    };

    sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
        setWsState(state.value?.lastFrameSummary ? 'stale' : 'disconnected');
        if (!unmounted && reconnectTimer === undefined) {
            reconnectTimer = setTimeout(() => {
                reconnectTimer = undefined;
                connectWs();
            }, 3000);
        }
    };

    sock.onerror = () => {
        if (ws !== sock) return;
        setWsState(state.value?.lastFrameSummary ? 'stale' : 'disconnected');
    };
}

defineExpose({
    refreshState: loadState,
});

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
    <template v-if="state">
        <!-- ORDER 1: Compact Primary Passive RX Control & Tuning Bar (always above waterfall!) -->
        <div class="order-1 space-y-3">
            <!-- Error / Mismatch / Contention Alerts -->
            <div
                v-if="errorMsg || state.lastError"
                class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-mono"
                role="alert"
                :style="tintStyle(RED, 14, 34)"
            >
                <span class="flex items-center gap-2 min-w-0">
                    <AlertTriangle class="w-4 h-4 shrink-0" />
                    <span class="break-words">{{ errorMsg || state.lastError }}</span>
                </span>
                <button
                    v-if="errorMsg"
                    type="button"
                    class="p-1 hover:bg-white/10 rounded shrink-0"
                    aria-label="Dismiss uSDR error"
                    @click="errorMsg = null"
                >
                    <X class="w-4 h-4" />
                </button>
            </div>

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

            <div
                v-if="contentionBlocked"
                class="rounded-lg px-4 py-2.5 flex items-center gap-2 text-xs font-mono"
                role="status"
                :style="tintStyle(ORANGE, 13, 34)"
            >
                <AlertTriangle class="w-4 h-4 shrink-0" />
                <span>
                    <strong>{{ contentionHolder }}</strong> holds Wavelet bus <span class="font-bold">{{ state.config.bus }}</span>. Passive RX start is locked without interrupting the active session.
                </span>
            </div>

            <!-- Compact Instrument Control Strip -->
            <section class="glass-card gold-accent-top p-4 space-y-3" aria-label="Passive RX primary controls">
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex flex-wrap items-center gap-2">
                        <span class="status-pill font-mono text-[10px]" :style="tintStyle(statusColor, 12, 28)">
                            <span class="w-1.5 h-1.5 rounded-full" :style="{ background: statusColor }" />
                            {{ state.status.toUpperCase() }}
                        </span>
                        <span class="status-pill font-mono text-[10px]" :style="tintStyle(GREEN, 12, 26)">
                            <ShieldCheck class="w-3 h-3 mr-0.5 inline-block" />
                            RX-ONLY · ZERO TX
                        </span>
                        <span
                            class="status-pill font-mono text-[10px]"
                            :style="tintStyle(wsState === 'connected' ? CYAN : AMBER, 10, 24)"
                        >
                            WS {{ wsState.toUpperCase() }}
                        </span>
                        <span
                            class="text-[11px] font-mono tabular-nums"
                            :style="{ color: deviceIdentityLabel ? BRIGHT : AMBER }"
                        >
                            {{ deviceIdentityLabel || 'Hardware absent (0 uSDR detected)' }}
                        </span>
                    </div>

                    <div class="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            class="inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-[11px] font-mono font-semibold"
                            :style="tintStyle(CYAN, 10, 24)"
                            :disabled="loading || isStreaming"
                            title="Re-probe Wavelet uSDR hardware"
                            @click="handleDiscover"
                        >
                            <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
                            Probe
                        </button>
                        <button
                            data-testid="usdr-start-stop-btn"
                            type="button"
                            class="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-bold uppercase tracking-wider disabled:opacity-45 disabled:cursor-not-allowed"
                            :class="isStreaming ? 'runtime-button-danger' : 'runtime-button gold-glow'"
                            :disabled="startStopDisabled"
                            :title="startStopBlocker || (isStreaming ? 'Stop passive RX stream' : 'Start zero-RF passive RX stream')"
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

                <!-- Primary Frequency, Span, Bus & Gain Summary Row -->
                <div class="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                    <div class="md:col-span-5 space-y-1">
                        <label for="usdr-freq-mhz" class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                            Center Frequency (MHz)
                        </label>
                        <div class="flex flex-wrap sm:flex-nowrap items-center gap-1">
                            <input
                                id="usdr-freq-mhz"
                                data-testid="usdr-freq-input"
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
                            <button type="button" class="shrink-0 px-2 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(-1000)">-1M</button>
                            <button type="button" class="shrink-0 px-2 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(-100)">-100k</button>
                            <button type="button" class="shrink-0 px-2 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(100)">+100k</button>
                            <button type="button" class="shrink-0 px-2 py-1.5 rounded text-[10px] font-mono font-semibold" :style="tintStyle(GOLD, 10, 24)" @click="stepFreqKhz(1000)">+1M</button>
                        </div>
                    </div>

                    <div class="md:col-span-3 space-y-1">
                        <label for="usdr-rate-select" class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                            Sample Rate (Span)
                        </label>
                        <select
                            id="usdr-rate-select"
                            data-testid="usdr-rate-select"
                            class="runtime-field w-full rounded px-2 py-1.5 text-xs font-mono"
                            :value="state.config.sampleRateHz"
                            @change="patchConfig({ sampleRateHz: Number(($event.target as HTMLSelectElement).value) })"
                        >
                            <option v-for="msps in SAMPLE_RATES_MSPS" :key="msps" :value="msps * 1_000_000">
                                {{ msps }}.000 MS/s ({{ msps }} MHz)
                            </option>
                        </select>
                    </div>

                    <div class="md:col-span-4 space-y-1">
                        <label for="usdr-bus-select" class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                            Active Wavelet Bus
                        </label>
                        <select
                            id="usdr-bus-select"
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
                </div>

                <!-- Concise Readout & Band Jump Chips + Truthful Command Status -->
                <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div class="flex flex-wrap items-center gap-1.5">
                        <button
                            v-for="bp in BAND_PRESETS"
                            :key="bp.id"
                            type="button"
                            class="recessed-well px-2 py-1 text-[10px] font-mono transition-colors hover:brightness-110"
                            :style="state.config.centerFreqHz === bp.patch.centerFreqHz
                                ? { border: `1px solid ${GOLD}`, color: BRIGHT }
                                : { color: SECONDARY_INK }"
                            @click="patchConfig(bp.patch)"
                        >
                            {{ bp.label }} <span :style="{ color: CYAN }">({{ bp.sub }})</span>
                        </button>
                    </div>
                    <div class="text-[10px] font-mono tabular-nums flex flex-wrap items-center gap-2" :style="{ color: MUTED }">
                        <span v-if="startStopBlocker && !isStreaming" :style="{ color: AMBER }">{{ startStopBlocker }}</span>
                        <span v-else-if="latestConfigCommand" :style="{ color: latestConfigCommand.status === 'rejected' || latestConfigCommand.status === 'readback_mismatch' ? RED : latestConfigCommand.status === 'verified' ? GREEN : CYAN }">
                            CMD: {{ latestConfigCommand.status.toUpperCase() }}
                        </span>
                        <span>Rate: {{ formatRateMBps(state.rxLinkMBps) }}</span>
                        <span>Obs: {{ formatClockTime(state.liveSensors?.updatedAt ?? state.probeTelemetry?.probedAt) }}</span>
                        <span>Rx: {{ formatClockTime(lastStateReceiptMs) }}</span>
                    </div>
                </div>
            </section>
        </div>

        <!-- ORDER 3: Contextual RFIC Inspector & Hardware Sensors (expandable below SpectrumWaterfall) -->
        <section class="order-3 glass-card gold-accent-top p-4 space-y-3" aria-label="Passive RX RFIC inspector and hardware sensors">
            <button
                type="button"
                class="w-full flex flex-wrap items-center justify-between gap-2 text-left"
                :aria-expanded="inspectorExpanded"
                @click="inspectorExpanded = !inspectorExpanded"
            >
                <div class="flex flex-wrap items-center gap-3">
                    <SlidersHorizontal class="w-4 h-4" :style="{ color: GOLD }" />
                    <span class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                        RFIC Staging, Hardware Sensors &amp; Command Readback
                    </span>
                    <span class="text-[11px] font-mono tabular-nums" :style="{ color: CYAN }">
                        Gain {{ state.totalRxGainDb }} dB (LNA {{ state.config.lnaDb }} / VGA1 {{ state.config.vga1Db }} / VGA2 {{ state.config.vga2Db }})
                    </span>
                    <span class="text-[11px] font-mono tabular-nums" data-testid="usdr-board-temp" :style="{ color: liveTempC !== null ? GOLD : MUTED }">
                        {{ formatTemperatureC(liveTempC) }}
                    </span>
                    <span class="text-[11px] font-mono tabular-nums" :style="{ color: (state.liveSensors?.streamErrors ?? 0) > 0 ? ORANGE : SECONDARY_INK }">
                        Err: <span data-testid="usdr-stream-errors">{{ state.liveSensors ? formatCounter(state.liveSensors.streamErrors) : '— (Unavailable)' }}</span>
                    </span>
                </div>
                <span class="inline-flex items-center gap-1 text-[10.5px] font-mono" :style="{ color: MUTED }">
                    {{ inspectorExpanded ? 'Hide Inspector' : 'Open RFIC Inspector' }}
                    <ChevronDown
                        class="w-4 h-4 transition-transform duration-200"
                        :style="{ transform: inspectorExpanded ? 'rotate(180deg)' : 'rotate(0deg)' }"
                    />
                </span>
            </button>

            <div v-show="inspectorExpanded" class="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-2 border-t border-white/10">
                <!-- Left 8-Col: Filter, Format, 3-Stage Gains, Antenna & Clock -->
                <div class="lg:col-span-8 space-y-3">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div class="space-y-1">
                            <label for="usdr-bw-input" class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                RX Filter Bandwidth (MHz)
                            </label>
                            <input
                                id="usdr-bw-input"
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
                        <div class="space-y-1">
                            <label for="usdr-wire-format" class="text-[10px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Wire Format
                            </label>
                            <select
                                id="usdr-wire-format"
                                class="runtime-field w-full rounded px-2 py-1.5 text-xs font-mono"
                                :value="state.config.linkFormat"
                                @change="patchConfig({ linkFormat: ($event.target as HTMLSelectElement).value as UsdrLinkFormat })"
                            >
                                <option value="CS16">CS16 (4B)</option>
                                <option value="CS12">CS12 (3B)</option>
                            </select>
                        </div>
                    </div>

                    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <div class="recessed-well p-3 space-y-2">
                            <div class="flex items-center justify-between text-[10.5px] font-mono">
                                <span :style="{ color: SECONDARY_INK }">LNA Stage (0–6 dB)</span>
                                <span class="font-bold" :style="{ color: GOLD }">{{ state.config.lnaDb }} dB</span>
                            </div>
                            <input
                                type="range"
                                aria-label="LNA Stage Gain dB"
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
                                aria-label="VGA1 Stage Gain dB"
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
                                aria-label="VGA2 Stage Gain dB"
                                class="obsidian-slider w-full"
                                min="0"
                                max="60"
                                step="1"
                                :value="state.config.vga2Db"
                                @change="patchConfig({ vga2Db: Number(($event.target as HTMLInputElement).value) })"
                            />
                        </div>
                    </div>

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
                                Reference Clock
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
                                Front-End DSP
                            </div>
                            <label class="inline-flex items-center gap-2 text-xs font-mono select-none" :style="{ color: BRIGHT }">
                                <input
                                    type="checkbox"
                                    class="h-3.5 w-3.5 rounded accent-cyan-400"
                                    :checked="state.config.dcRemoval"
                                    @change="patchConfig({ dcRemoval: ($event.target as HTMLInputElement).checked })"
                                />
                                <span>DC Offset Removal</span>
                            </label>
                        </div>
                    </div>
                </div>

                <!-- Right 4-Col: Hardware Readback, Sensors & Cumulative Counters -->
                <div class="lg:col-span-4 recessed-well p-3 space-y-2.5">
                    <div class="flex items-center justify-between">
                        <span class="text-[10.5px] font-semibold uppercase tracking-wider flex items-center gap-1.5" :style="{ color: GOLD }">
                            <Thermometer class="w-3.5 h-3.5" />
                            Hardware Sensors &amp; Readback
                        </span>
                        <span class="text-[10px] font-mono" :style="{ color: CYAN }">
                            {{ state.devices.length }} USDR
                        </span>
                    </div>
                    <dl class="runtime-evidence-facts">
                        <dt>Board Rev / HWID</dt>
                        <dd>{{ state.probeTelemetry?.boardRev ?? 'Unavailable' }} / {{ state.probeTelemetry?.hwid ?? 'Unavailable' }}</dd>
                        <dt>Firmware / Link</dt>
                        <dd>{{ state.probeTelemetry?.firmwareId?.split(' ')[0] ?? 'Unavailable' }} · {{ state.probeTelemetry?.linkSpeedMbps ? `${state.probeTelemetry.linkSpeedMbps} Mbps` : 'Unavailable' }}</dd>
                        <dt>CGEN / Ref / LO</dt>
                        <dd :style="{ color: clockLocked && loLocked ? GREEN : MUTED }">
                            {{ clockLocked === undefined ? 'Unavailable' : (clockLocked ? 'CLK OK' : 'CLK UNLOCK') }} ·
                            {{ refLocked === undefined ? 'REF —' : (refLocked ? 'REF OK' : 'REF —') }} ·
                            {{ loLocked === undefined ? 'LO —' : (loLocked ? 'LO OK' : 'LO —') }}
                        </dd>
                        <dt>Requested Tuning</dt>
                        <dd>{{ formatFreqMhz(state.config.centerFreqHz) }} @ {{ formatSampleRate(state.config.sampleRateHz) }}</dd>
                        <dt>HW Readback</dt>
                        <dd>
                            {{ state.liveSensors
                                ? `${formatFreqMhz(state.liveSensors.actualFreqHz)} @ ${formatSampleRate(state.liveSensors.actualSampleRateHz)}`
                                : 'Unavailable (idle / no live sensors)' }}
                        </dd>
                        <dt>Frames (Cumul.)</dt>
                        <dd>{{ state.liveSensors ? formatCounter(state.liveSensors.framesEmitted) : '— (Unavailable)' }}</dd>
                        <dt>Last Peak / SNR</dt>
                        <dd>
                            {{ state.lastFrameSummary
                                ? `${formatDbfs(state.lastFrameSummary.peakDbfs)} / ${formatDb(state.lastFrameSummary.snrDb)}`
                                : 'Unavailable' }}
                        </dd>
                    </dl>
                    <div v-if="configStatusNote" class="text-[10px] font-mono pt-1 border-t border-white/10" :style="{ color: CYAN }">
                        {{ configStatusNote.detail }}
                    </div>
                </div>
            </div>
        </section>
    </template>

    <!-- Non-Blank Loading / Initial API Failure Fallback -->
    <section
        v-else
        class="order-1 glass-card gold-accent-top p-6 space-y-3"
        aria-label="Passive RX initialization status"
    >
        <div class="flex items-center justify-between gap-3 flex-wrap">
            <div class="flex items-center gap-2.5">
                <Radio class="w-5 h-5" :style="{ color: errorMsg ? RED : GOLD }" />
                <div>
                    <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                        {{ errorMsg ? 'Passive RX Service Unreachable' : 'Loading Passive RX State...' }}
                    </h2>
                    <p class="text-xs font-mono mt-0.5" :style="{ color: errorMsg ? RED : MUTED }">
                        {{ errorMsg || 'Querying /api/v1/usdr/state for Wavelet uSDR hardware inventory...' }}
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
        </div>
    </section>
</template>
