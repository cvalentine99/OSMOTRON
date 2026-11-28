<script lang="ts">
import { defineComponent } from 'vue';

export default defineComponent({
    name: 'BtsControlPanel',
});
</script>

<script setup lang="ts">
import { computed } from 'vue';
import {
    Activity,
    AlertTriangle,
    BarChart3,
    Play,
    Radio,
    ShieldAlert,
    ShieldCheck,
    SlidersHorizontal,
    Square,
    Usb,
} from 'lucide-vue-next';
import type { BtsState } from '@osmoweb/vue3-components';
import MiniSparkline from '@/components/MiniSparkline.vue';
import ObsidianTopology from '@/components/ObsidianTopology.vue';
import type { GsmReadinessResult } from '@/types/console';
import {
    RX_GAIN_DEFAULT_DB,
    RX_GAIN_MAX_DB,
    RX_GAIN_MIN_DB,
    TX_GAIN_DEFAULT_DB,
    TX_GAIN_MAX_DB,
    TX_GAIN_MIN_DB,
    clampGain,
} from '@/osmoBtsTrx';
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

export interface BtsControlPanelProps {
    btsState: BtsState;
    disabled?: boolean;
    initializing?: boolean;
    running?: boolean;
    workerReady?: boolean;
    deviceSelected?: boolean;
    deviceName?: string;
    bandLabel?: string;
    arfcn?: number;
    rxFrequency?: number;
    txFrequency?: number;
    rxGain?: number;
    txGain?: number;
    gainDisabled?: boolean;
    cloudConnected?: boolean;
    linkUp?: boolean;
    rxBytesReceived?: number;
    txBytesSent?: number;
    txLagSamples?: number;
    overruns?: number;
    dropped?: number;
    skipped?: number;
    realigned?: number;
    usbErrors?: number;
    rfSafetyConfirmed?: boolean;
    throughputHistory?: number[];
    showKpis?: boolean;
    plmnLabel?: string;
    emergencyCallsAllowed?: boolean | null;
    readiness?: GsmReadinessResult;
}

const props = withDefaults(defineProps<BtsControlPanelProps>(), {
    disabled: false,
    initializing: false,
    running: false,
    workerReady: false,
    deviceSelected: false,
    deviceName: '',
    bandLabel: 'EGSM_900',
    arfcn: undefined,
    rxGain: RX_GAIN_DEFAULT_DB,
    txGain: TX_GAIN_DEFAULT_DB,
    gainDisabled: false,
    cloudConnected: false,
    linkUp: false,
    rxBytesReceived: 0,
    txBytesSent: 0,
    txLagSamples: 0,
    overruns: 0,
    dropped: 0,
    skipped: 0,
    realigned: 0,
    usbErrors: 0,
    rfSafetyConfirmed: false,
    throughputHistory: () => [0, 0, 0, 0, 0, 0],
    showKpis: true,
    plmnLabel: '—',
    emergencyCallsAllowed: null,
    readiness: undefined,
});

const emit = defineEmits<{
    (event: 'toggle-running'): void;
    (event: 'update:rxGain', value: number): void;
    (event: 'update:txGain', value: number): void;
    (event: 'update:rfSafetyConfirmed', value: boolean): void;
    (event: 'open-statistics'): void;
}>();

const isDisabled = computed(() => {
    if (props.running) return props.disabled;
    if (props.readiness) return !props.readiness.ready;
    return props.disabled || props.initializing || !props.workerReady || !props.deviceSelected || !props.rfSafetyConfirmed;
});

const primaryBlocker = computed<string | null>(() => {
    if (props.running) return null;
    if (props.readiness) return props.readiness.primaryBlocker;
    if (props.initializing) return 'Blocked: GSM WASM TRX worker is still initializing';
    if (!props.workerReady) return 'Blocked: GSM WASM worker is not ready';
    if (!props.deviceSelected) return 'Select a Wavelet uSDR WebUSB device';
    if (!props.rfSafetyConfirmed) return 'Confirm RF shielding or ≥30–60 dB inline attenuation';
    return null;
});

const buttonLabel = computed(() => {
    if (props.initializing && !props.running) return 'Initializing WASM...';
    return props.running ? 'Stop Transceiver' : 'Start Transceiver';
});

const statusLabel = computed(() => {
    if (props.initializing && !props.running) return 'Initializing';
    if (props.btsState === 'not-configured') return 'Not Configured';
    if (props.btsState === 'disconnected') return 'Disconnected';
    if (props.running) return 'TX Active';
    return 'Standby';
});

const statusColor = computed(() => {
    if (props.initializing && !props.running) return CYAN;
    if (props.btsState === 'disconnected') return RED;
    if (props.running) return GREEN;
    return GOLD;
});

const totalFaults = computed(() =>
    props.overruns + props.dropped + props.skipped + props.realigned + props.usbErrors,
);

const healthColor = computed(() => {
    if (props.usbErrors > 0 || props.btsState === 'disconnected') return RED;
    if (totalFaults.value > 0) return ORANGE;
    if (props.linkUp && props.cloudConnected) return GREEN;
    return GOLD;
});

const numFmt = new Intl.NumberFormat();

const formatFrequency = (frequency?: number) => {
    if (frequency === undefined) return '—';
    return `${(frequency / 1000).toFixed(3)} MHz`;
};

const formatCompactBytes = (bytes: number) => {
    if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
    if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
    if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
    return `${bytes} B`;
};

const handleToggle = () => {
    if (isDisabled.value) return;
    emit('toggle-running');
};

const handleRxGainInput = (event: Event) => {
    const target = event.target as HTMLInputElement;
    const parsed = Number(target.value);
    if (!Number.isFinite(parsed)) return;
    emit('update:rxGain', clampGain(parsed, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB));
};

const handleTxGainInput = (event: Event) => {
    const target = event.target as HTMLInputElement;
    const parsed = Number(target.value);
    if (!Number.isFinite(parsed)) return;
    emit('update:txGain', clampGain(parsed, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB));
};

const handleSafetyChange = (event: Event) => {
    const target = event.target as HTMLInputElement;
    emit('update:rfSafetyConfirmed', target.checked);
};
</script>

<template>
    <div class="space-y-4">
        <!-- 4-Column KPI Row -->
        <div
            v-if="props.showKpis"
            class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
        >
            <!-- KPI 1: RF Carrier -->
            <div class="glass-card gold-accent-top p-4 stagger-item stagger-delay-1">
                <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            RF Carrier (DL)
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ formatFrequency(props.txFrequency) }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums whitespace-nowrap" :style="{ color: CYAN }">
                            UL {{ formatFrequency(props.rxFrequency) }} · CH {{ props.arfcn ?? '—' }}
                        </p>
                    </div>
                    <div
                        class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                        :style="tintStyle(GOLD, 10, 22)"
                    >
                        <Radio class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 2: IQ Stream I/O + Live Sparkline -->
            <div class="glass-card gold-accent-top p-4 stagger-item stagger-delay-2">
                <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            IQ Stream I/O
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ formatCompactBytes(props.rxBytesReceived + props.txBytesSent) }}
                        </p>
                        <p class="text-[11px] font-mono tabular-nums truncate" :style="{ color: MUTED }">
                            RX {{ formatCompactBytes(props.rxBytesReceived) }} · TX {{ formatCompactBytes(props.txBytesSent) }}
                        </p>
                    </div>
                    <div class="flex flex-col items-end gap-1.5 shrink-0">
                        <div
                            class="w-9 h-9 rounded-lg flex items-center justify-center"
                            :style="tintStyle(CYAN, 10, 22)"
                        >
                            <Activity class="w-4 h-4" />
                        </div>
                        <MiniSparkline :data="props.throughputHistory" :color="CYAN" :width="68" :height="20" />
                    </div>
                </div>
            </div>

            <!-- KPI 3: RF Gain & TX Timing -->
            <div class="glass-card gold-accent-top p-4 stagger-item stagger-delay-3">
                <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            uSDR RF Gain
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ props.rxGain }}<span class="text-sm font-normal ml-0.5" :style="{ color: MUTED }">dB</span>
                            <span class="text-base mx-1.5" :style="{ color: MUTED }">/</span>
                            {{ props.txGain }}<span class="text-sm font-normal ml-0.5" :style="{ color: MUTED }">dB</span>
                        </p>
                        <p class="text-[11px] font-mono tabular-nums truncate" :style="{ color: MUTED }">
                            RX / TX · Lag {{ numFmt.format(props.txLagSamples) }} smp
                        </p>
                    </div>
                    <div
                        class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                        :style="tintStyle(PURPLE, 12, 26)"
                    >
                        <SlidersHorizontal class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 4: Link & Stream Health -->
            <div class="glass-card gold-accent-top p-4 stagger-item stagger-delay-4">
                <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            Stream Health
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: healthColor }">
                            {{ totalFaults === 0 ? 'NOMINAL' : `${numFmt.format(totalFaults)} FAULTS` }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums whitespace-nowrap" :style="{ color: MUTED }">
                            Link {{ props.linkUp ? 'UP' : 'DOWN' }} · Cloud {{ props.cloudConnected ? 'ON' : 'OFF' }}
                        </p>
                    </div>
                    <div
                        class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                        :class="{ 'pulse-critical': props.usbErrors > 0 }"
                        :style="tintStyle(healthColor, 12, 28)"
                    >
                        <AlertTriangle v-if="totalFaults > 0" class="w-5 h-5" />
                        <ShieldCheck v-else class="w-5 h-5" />
                    </div>
                </div>
            </div>
        </div>

        <!-- Primary 12-Column Operational Split -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <!-- Left 8-Col: Hardware, RF Config, Gain Deck & StreamMeter Telemetry -->
            <div class="lg:col-span-8 space-y-4">
                <!-- Hardware & RF Configuration Card (elevated z-20 so dropdowns never clip) -->
                <section class="glass-card gold-accent-top p-5 relative z-20 stagger-item stagger-delay-4" aria-label="Hardware and RF configuration">
                    <div class="flex flex-wrap items-start justify-between gap-2 mb-4">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                Hardware &amp; RF Transceiver Deck
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                WebUSB Wavelet uSDR binding, dynamic OsmoBSC ARFCN allocation, and live RX/TX gain stages
                            </p>
                        </div>
                        <div class="flex items-center gap-2">
                            <span
                                class="status-pill font-mono"
                                :style="tintStyle(props.deviceSelected ? GREEN : GOLD, 10, 25)"
                            >
                                <Usb class="w-3 h-3" />
                                {{ props.deviceSelected ? 'USB BOUND' : 'SELECT uSDR' }}
                            </span>
                            <span
                                class="status-pill font-mono"
                                :style="tintStyle(statusColor, 12, 28)"
                            >
                                <span
                                    class="w-1.5 h-1.5 rounded-full"
                                    :style="{ background: statusColor }"
                                />
                                {{ statusLabel }}
                            </span>
                        </div>
                    </div>

                    <!-- Device & ARFCN Selectors (slots for SdrInput + BtsInput) -->
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3.5 mb-5">
                        <div class="space-y-1.5">
                            <div class="flex items-center justify-between">
                                <label class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                                    SDR Hardware Interface
                                </label>
                                <span class="text-[10px] font-mono" :style="{ color: CYAN }">
                                    WebUSB · EP1/2/3
                                </span>
                            </div>
                            <slot name="sdr-input" />
                        </div>

                        <div class="space-y-1.5">
                            <div class="flex items-center justify-between">
                                <label class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                                    GSM Cell / ARFCN Assignment
                                </label>
                                <span class="text-[10px] font-mono" :style="{ color: GOLD }">
                                    {{ props.bandLabel }}
                                </span>
                            </div>
                            <slot name="bts-input" />
                        </div>
                    </div>

                    <!-- uSDR RX / TX Gain Sliders -->
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3.5" aria-label="uSDR RF gain controls">
                        <!-- RX Gain -->
                        <div class="recessed-well p-3.5 space-y-2.5">
                            <div class="flex items-center justify-between gap-2">
                                <label
                                    for="usdr-rx-gain-number"
                                    class="text-[11px] font-semibold uppercase tracking-wider"
                                    :style="{ color: SECONDARY_INK }"
                                >
                                    uSDR RX Gain (dB)
                                </label>
                                <span
                                    class="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded"
                                    :style="tintStyle(CYAN, 10, 22)"
                                >
                                    {{ RX_GAIN_MIN_DB }}–{{ RX_GAIN_MAX_DB }} dB
                                </span>
                            </div>
                            <div class="flex items-center gap-3">
                                <input
                                    id="usdr-rx-gain-slider"
                                    class="obsidian-slider flex-1"
                                    type="range"
                                    :min="RX_GAIN_MIN_DB"
                                    :max="RX_GAIN_MAX_DB"
                                    step="1"
                                    :value="props.rxGain"
                                    :disabled="props.gainDisabled"
                                    aria-label="uSDR RX Gain slider (dB)"
                                    @input="handleRxGainInput"
                                />
                                <input
                                    id="usdr-rx-gain-number"
                                    class="runtime-field w-16 rounded px-2 py-1 text-right text-xs font-mono font-semibold tabular-nums"
                                    type="number"
                                    :min="RX_GAIN_MIN_DB"
                                    :max="RX_GAIN_MAX_DB"
                                    step="1"
                                    :value="props.rxGain"
                                    :disabled="props.gainDisabled"
                                    @change="handleRxGainInput"
                                />
                            </div>
                        </div>

                        <!-- TX Gain -->
                        <div class="recessed-well p-3.5 space-y-2.5">
                            <div class="flex items-center justify-between gap-2">
                                <label
                                    for="usdr-tx-gain-number"
                                    class="text-[11px] font-semibold uppercase tracking-wider"
                                    :style="{ color: SECONDARY_INK }"
                                >
                                    uSDR TX Gain (dB)
                                </label>
                                <span
                                    class="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded"
                                    :style="tintStyle(GOLD, 10, 22)"
                                >
                                    {{ TX_GAIN_MIN_DB }}–{{ TX_GAIN_MAX_DB }} dB
                                </span>
                            </div>
                            <div class="flex items-center gap-3">
                                <input
                                    id="usdr-tx-gain-slider"
                                    class="obsidian-slider flex-1"
                                    type="range"
                                    :min="TX_GAIN_MIN_DB"
                                    :max="TX_GAIN_MAX_DB"
                                    step="1"
                                    :value="props.txGain"
                                    :disabled="props.gainDisabled"
                                    aria-label="uSDR TX Gain slider (dB)"
                                    @input="handleTxGainInput"
                                />
                                <input
                                    id="usdr-tx-gain-number"
                                    class="runtime-field w-16 rounded px-2 py-1 text-right text-xs font-mono font-semibold tabular-nums"
                                    type="number"
                                    :min="TX_GAIN_MIN_DB"
                                    :max="TX_GAIN_MAX_DB"
                                    step="1"
                                    :value="props.txGain"
                                    :disabled="props.gainDisabled"
                                    @change="handleTxGainInput"
                                />
                            </div>
                        </div>
                    </div>
                </section>

                <!-- StreamMeter Telemetry & Diagnostics Card -->
                <section class="glass-card gold-accent-top p-5 stagger-item stagger-delay-5" aria-label="StreamMeter telemetry">
                    <div class="flex flex-wrap items-center justify-between gap-2 mb-3.5">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                StreamMeter &amp; Transport Diagnostics
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Real-time USB IQ framing counters, Abis cloud link state, and buffer anomaly telemetry
                            </p>
                        </div>
                        <button
                            type="button"
                            class="runtime-button inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-[11px] font-semibold"
                            @click="emit('open-statistics')"
                        >
                            <BarChart3 class="w-3.5 h-3.5" />
                            Inspect Statistics
                        </button>
                    </div>

                    <!-- Primary Traffic Counters -->
                    <dl class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mb-3">
                        <div class="recessed-well px-3 py-2.5">
                            <dt class="text-[10px] uppercase tracking-wider font-medium" :style="{ color: MUTED }">
                                Cloud Link
                            </dt>
                            <dd
                                class="mt-1 text-sm font-bold font-mono tabular-nums"
                                :style="{ color: props.cloudConnected ? GREEN : MUTED }"
                            >
                                {{ props.cloudConnected ? 'CONNECTED' : 'STANDBY' }}
                            </dd>
                        </div>
                        <div class="recessed-well px-3 py-2.5">
                            <dt class="text-[10px] uppercase tracking-wider font-medium" :style="{ color: MUTED }">
                                RX Bytes
                            </dt>
                            <dd class="mt-1 text-sm font-bold font-mono tabular-nums" :style="{ color: BRIGHT }">
                                {{ numFmt.format(props.rxBytesReceived) }}
                            </dd>
                        </div>
                        <div class="recessed-well px-3 py-2.5">
                            <dt class="text-[10px] uppercase tracking-wider font-medium" :style="{ color: MUTED }">
                                TX Bytes
                            </dt>
                            <dd class="mt-1 text-sm font-bold font-mono tabular-nums" :style="{ color: BRIGHT }">
                                {{ numFmt.format(props.txBytesSent) }}
                            </dd>
                        </div>
                        <div class="recessed-well px-3 py-2.5">
                            <dt class="text-[10px] uppercase tracking-wider font-medium" :style="{ color: MUTED }">
                                TX Lag Behind RX
                            </dt>
                            <dd class="mt-1 text-sm font-bold font-mono tabular-nums" :style="{ color: CYAN }">
                                {{ numFmt.format(props.txLagSamples) }} smp
                            </dd>
                        </div>
                    </dl>

                    <!-- 6 Compact Anomaly / Health Wells -->
                    <dl class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5" aria-label="StreamMeter diagnostics">
                        <div
                            class="rounded px-3 py-2"
                            :style="props.linkUp
                                ? tintStyle(GREEN, 10, 26)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Link Up
                            </dt>
                            <dd
                                class="mt-0.5 text-xs font-bold font-mono tabular-nums"
                                :style="{ color: props.linkUp ? GREEN : SECONDARY_INK }"
                            >
                                {{ props.linkUp ? 'YES' : 'NO' }}
                            </dd>
                        </div>

                        <div
                            class="rounded px-3 py-2"
                            :style="props.overruns > 0
                                ? tintStyle(AMBER, 12, 28)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Overruns
                            </dt>
                            <dd
                                class="mt-0.5 text-xs font-bold font-mono tabular-nums"
                                :style="{ color: props.overruns > 0 ? AMBER : SECONDARY_INK }"
                            >
                                {{ numFmt.format(props.overruns) }}
                            </dd>
                        </div>

                        <div
                            class="rounded px-3 py-2"
                            :style="props.dropped > 0
                                ? tintStyle(ORANGE, 12, 28)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Dropped
                            </dt>
                            <dd
                                class="mt-0.5 text-xs font-bold font-mono tabular-nums"
                                :style="{ color: props.dropped > 0 ? ORANGE : SECONDARY_INK }"
                            >
                                {{ numFmt.format(props.dropped) }}
                            </dd>
                        </div>

                        <div
                            class="rounded px-3 py-2"
                            :style="props.skipped > 0
                                ? tintStyle(ORANGE, 12, 28)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Skipped
                            </dt>
                            <dd
                                class="mt-0.5 text-xs font-bold font-mono tabular-nums"
                                :style="{ color: props.skipped > 0 ? ORANGE : SECONDARY_INK }"
                            >
                                {{ numFmt.format(props.skipped) }}
                            </dd>
                        </div>

                        <div
                            class="rounded px-3 py-2"
                            :style="props.realigned > 0
                                ? tintStyle(AMBER, 12, 28)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                Realigned
                            </dt>
                            <dd
                                class="mt-0.5 text-xs font-bold font-mono tabular-nums"
                                :style="{ color: props.realigned > 0 ? AMBER : SECONDARY_INK }"
                            >
                                {{ numFmt.format(props.realigned) }}
                            </dd>
                        </div>

                        <div
                            class="rounded px-3 py-2"
                            :class="{ 'pulse-critical': props.usbErrors > 0 }"
                            :style="props.usbErrors > 0
                                ? tintStyle(RED, 14, 32)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <dt class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                USB Errors
                            </dt>
                            <dd
                                class="mt-0.5 text-xs font-bold font-mono tabular-nums"
                                :style="{ color: props.usbErrors > 0 ? RED : SECONDARY_INK }"
                            >
                                {{ numFmt.format(props.usbErrors) }}
                            </dd>
                        </div>
                    </dl>
                </section>
            </div>

            <!-- Right 4-Col: RF Containment Interlock + Live Signal Chain Inspector -->
            <div class="lg:col-span-4 space-y-4">
                <!-- RF Containment & TX Interlock Card -->
                <section class="glass-card gold-accent-top p-5 space-y-4 stagger-item stagger-delay-5" aria-label="RF safety interlock and TX control">
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                TX Interlock &amp; RF Safety
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Hardware containment gate before radiating GSM carrier
                            </p>
                        </div>
                        <span
                            class="status-pill font-mono"
                            :style="tintStyle(props.emergencyCallsAllowed ? RED : (props.emergencyCallsAllowed === false ? GREEN : MUTED), 10, 25)"
                        >
                            EMERG: {{ props.emergencyCallsAllowed === null ? '—' : (props.emergencyCallsAllowed ? 'ON' : 'OFF') }}
                        </span>
                    </div>

                    <div
                        class="rounded-md p-3.5 space-y-2.5"
                        role="note"
                        aria-label="RF safety notice"
                        :style="tintStyle(AMBER, 9, 26)"
                    >
                        <div class="flex items-center gap-2 text-xs font-semibold" :style="{ color: AMBER }">
                            <ShieldAlert class="w-4 h-4 shrink-0" />
                            <span>RF Shield / Attenuator Notice</span>
                        </div>
                        <p class="text-[11px] leading-relaxed" :style="{ color: SECONDARY_INK }">
                            Transmitting on licensed GSM spectrum requires RF containment. Use a Faraday cage / RF shield box,
                            &ge;30&ndash;60 dB inline coaxial attenuators, or a 50 &Omega; dummy load. Emergency calls are locked off
                            (<code class="font-mono text-[10px]" :style="{ color: GOLD }">rach emergency call allowed 0</code>).
                        </p>
                        <label class="flex items-start gap-2.5 pt-1 text-[11px] font-medium select-none" :style="{ color: BRIGHT }">
                            <input
                                type="checkbox"
                                class="mt-0.5 h-3.5 w-3.5 rounded accent-amber-400 shrink-0"
                                :checked="props.rfSafetyConfirmed"
                                :disabled="props.running"
                                @change="handleSafetyChange"
                            />
                            <span>I confirm RF shielding or &ge;30&ndash;60 dB inline attenuation is in place</span>
                        </label>
                    </div>

                    <button
                        data-testid="bts-toggle-btn"
                        type="button"
                        class="w-full inline-flex items-center justify-center gap-2 rounded-md px-4 py-2.5 text-xs font-bold uppercase tracking-wider"
                        :class="props.running ? 'runtime-button-danger' : 'runtime-button gold-glow'"
                        :disabled="isDisabled"
                        :aria-pressed="props.running"
                        :aria-describedby="primaryBlocker ? 'bts-button-blocker-msg' : undefined"
                        @click="handleToggle"
                    >
                        <Square v-if="props.running" class="w-3.5 h-3.5 fill-current" />
                        <Play v-else class="w-3.5 h-3.5 fill-current" />
                        {{ buttonLabel }}
                    </button>

                    <div
                        v-if="primaryBlocker"
                        id="bts-button-blocker-msg"
                        data-testid="bts-button-blocker"
                        class="text-[10.5px] font-mono text-center"
                        :style="{ color: AMBER }"
                    >
                        {{ primaryBlocker }}
                    </div>
                </section>

                <!-- Compact Live Signal Pipeline -->
                <section class="glass-card gold-accent-top p-4 space-y-3 stagger-item stagger-delay-6" aria-label="Live signal pipeline">
                    <div class="flex items-center justify-between">
                        <div>
                            <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                Live Signal Chain
                            </h2>
                            <p class="text-[10.5px]" :style="{ color: MUTED }">
                                End-to-end WebUSB &rarr; WASM &rarr; Osmocom path
                            </p>
                        </div>
                        <span class="status-pill font-mono" :style="tintStyle(CYAN, 10, 25)">
                            PLMN {{ props.plmnLabel }}
                        </span>
                    </div>

                    <ObsidianTopology
                        compact
                        :device-selected="props.deviceSelected"
                        :device-name="props.deviceName"
                        :worker-ready="props.workerReady"
                        :running="props.running"
                        :link-up="props.linkUp"
                        :cloud-connected="props.cloudConnected"
                        :usb-errors="props.usbErrors"
                        :rx-frequency-mhz="formatFrequency(props.rxFrequency)"
                        :tx-frequency-mhz="formatFrequency(props.txFrequency)"
                        :rx-gain="props.rxGain"
                        :tx-gain="props.txGain"
                    />
                </section>
            </div>
        </div>
    </div>
</template>

<style lang="scss" src="@/styles/bts-control-panel.scss" />
