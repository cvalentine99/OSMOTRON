<script setup lang="ts">
import { computed } from 'vue';
import {
    Activity,
    AlertTriangle,
    ArrowRight,
    CheckCircle2,
    Cpu,
    Database,
    FileCode2,
    Radio,
    ShieldAlert,
    ShieldCheck,
    Waves,
} from 'lucide-vue-next';
import { formatAge, formatClockTime, formatFreqMhz, formatSampleRate } from '@/lib/telemetryFormat';
import type {
    AttentionAlert,
    OperatorSourceDescriptor,
    OperatorSourceKey,
    WorkspaceView,
} from '@/types/console';
import type { CoreOverviewResponse } from '@/services/coreOps';
import type { SignalingStatusResponse } from '@/services/signaling';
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

const props = defineProps<{
    sources: OperatorSourceDescriptor[];
    selectedSourceKey: OperatorSourceKey;
    alerts: AttentionAlert[];
    coreOverview: CoreOverviewResponse | null;
    coreError: string | null;
    signalingStatus: SignalingStatusResponse | null;
    signalingTotal: number;
}>();

const emit = defineEmits<{
    (event: 'inspect-source', sourceKey: OperatorSourceKey, workspace: WorkspaceView): void;
    (event: 'navigate-workspace', workspace: WorkspaceView): void;
}>();

const selectedSource = computed<OperatorSourceDescriptor | null>(
    () => props.sources.find((s) => s.sourceKey === props.selectedSourceKey) ?? props.sources[0] ?? null,
);

const availableHardwareCount = computed(() =>
    props.sources.filter((s) => s.hardwareBacked).length,
);

function freshnessColor(freshness: OperatorSourceDescriptor['freshness']): string {
    switch (freshness) {
        case 'live': return GREEN;
        case 'paused': return ORANGE;
        case 'stale': return AMBER;
        case 'error': return RED;
        case 'disconnected': return RED;
        case 'loading': return CYAN;
        default: return MUTED;
    }
}

function alertColor(sev: AttentionAlert['severity']): string {
    if (sev === 'critical') return RED;
    if (sev === 'warn') return AMBER;
    return CYAN;
}
</script>

<template>
    <div class="space-y-4">
        <!-- Question 1 & 3: Selected Source Context + Direct Passive RX Entry -->
        <section
            class="glass-card gold-accent-top p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
            aria-label="Selected source and primary investigation entry"
        >
            <div class="space-y-1 min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-[10px] font-mono uppercase tracking-widest" :style="{ color: MUTED }">
                        Selected Source
                    </span>
                    <span
                        v-if="selectedSource"
                        class="status-pill font-mono"
                        :style="tintStyle(freshnessColor(selectedSource.freshness), 12, 28)"
                    >
                        {{ selectedSource.freshness.toUpperCase() }}
                    </span>
                    <span
                        v-if="selectedSource?.rxOnly"
                        class="status-pill font-mono"
                        :style="tintStyle(GREEN, 10, 26)"
                    >
                        RX-ONLY
                    </span>
                </div>

                <div v-if="selectedSource" class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h2 class="text-base font-bold" :style="{ color: BRIGHT }">
                        {{ selectedSource.label }}
                    </h2>
                    <span class="text-xs font-mono" :style="{ color: selectedSource.deviceIdentity ? CYAN : AMBER }">
                        {{ selectedSource.deviceIdentity || 'No hardware detected (empty standby state)' }}
                    </span>
                    <span class="text-[11px] font-mono tabular-nums" :style="{ color: SECONDARY_INK }">
                        {{ formatFreqMhz(selectedSource.centerFreqHz) }} · {{ formatSampleRate(selectedSource.sampleRateHz) }}
                    </span>
                    <span class="text-[11px] font-mono" :style="{ color: MUTED }">
                        Last obs: {{ formatClockTime(selectedSource.lastObservationMs) }}
                        <template v-if="selectedSource.lastObservationMs">
                            ({{ formatAge(selectedSource.lastObservationMs) }})
                        </template>
                    </span>
                </div>
                <div v-else class="text-xs font-mono" :style="{ color: AMBER }">
                    No RF source selected — choose Passive RX or a radio workspace below to inspect.
                </div>
            </div>

            <div class="flex flex-wrap items-center gap-2 shrink-0">
                <button
                    data-testid="overview-inspect-passive-btn"
                    type="button"
                    class="runtime-button gold-glow inline-flex items-center gap-2 rounded-md px-3.5 py-2 text-xs font-bold uppercase tracking-wider"
                    @click="emit('inspect-source', 'usdr-passive', 'usdr')"
                >
                    <Waves class="w-4 h-4" />
                    Inspect Passive RX
                    <ArrowRight class="w-3.5 h-3.5" />
                </button>
                <button
                    type="button"
                    class="inline-flex items-center gap-1.5 rounded-md px-3 py-2 text-[11px] font-mono font-semibold"
                    :style="tintStyle(PURPLE, 12, 28)"
                    @click="emit('navigate-workspace', 'copilot')"
                >
                    Ask RF Copilot
                </button>
            </div>
        </section>

        <!-- Primary 12-Col Above-the-Fold Split: Available Sources (8 Col) + Attention Alerts (4 Col) -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <!-- Left 8-Col: Available RF Sources & Services Matrix -->
            <section class="lg:col-span-8 glass-card gold-accent-top p-4 space-y-3" aria-label="Available RF sources and services">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                            RF Sources &amp; Hardware Availability
                        </h2>
                        <p class="text-[11px]" :style="{ color: MUTED }">
                            {{ availableHardwareCount > 0
                                ? `${availableHardwareCount} hardware-backed RF source(s) detected`
                                : 'No SDR hardware detected — Passive RX, ZMQ LTE, and offline inspection paths remain navigable' }}
                        </p>
                    </div>
                    <span class="status-pill font-mono" :style="tintStyle(availableHardwareCount > 0 ? GREEN : AMBER, 12, 26)">
                        {{ availableHardwareCount }} / {{ sources.length }} BOUND
                    </span>
                </div>

                <div class="space-y-2">
                    <div
                        v-for="src in sources"
                        :key="src.sourceKey"
                        class="recessed-well px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                        :style="src.sourceKey === selectedSourceKey ? { borderColor: 'oklch(0.769 0.108 85.805 / 45%)' } : {}"
                    >
                        <div class="min-w-0 space-y-0.5">
                            <div class="flex items-center gap-2 flex-wrap">
                                <Radio class="w-3.5 h-3.5 shrink-0" :style="{ color: src.rxOnly ? CYAN : GOLD }" />
                                <span class="text-xs font-semibold" :style="{ color: BRIGHT }">
                                    {{ src.label }}
                                </span>
                                <span class="status-pill font-mono" :style="tintStyle(freshnessColor(src.freshness), 12, 26)">
                                    {{ src.runState.toUpperCase() }} · {{ src.freshness.toUpperCase() }}
                                </span>
                                <span
                                    v-if="!src.hardwareBacked && src.deviceIdentity"
                                    class="status-pill font-mono"
                                    :style="tintStyle(MUTED, 10, 24)"
                                >
                                    SOFTWARE LOOPBACK
                                </span>
                                <span
                                    v-if="src.claimOwner"
                                    class="status-pill font-mono"
                                    :style="tintStyle(src.claimState === 'claimed_peer' ? ORANGE : CYAN, 10, 24)"
                                >
                                    CLAIM: {{ src.claimOwner }}
                                </span>
                            </div>
                            <div class="text-[11px] font-mono flex flex-wrap items-center gap-x-2.5 gap-y-0.5" :style="{ color: MUTED }">
                                <span :style="{ color: src.hardwareBacked ? SECONDARY_INK : AMBER }">
                                    {{ src.canonicalDeviceId || src.deviceIdentity || 'Hardware absent' }}
                                </span>
                                <span>·</span>
                                <span>{{ src.summaryLine }}</span>
                                <span>·</span>
                                <span>Obs: {{ formatClockTime(src.lastObservationMs) }}</span>
                            </div>
                        </div>

                        <button
                            type="button"
                            class="runtime-button shrink-0 inline-flex items-center justify-center gap-1 rounded px-2.5 py-1.5 text-[11px] font-mono font-semibold"
                            @click="emit('inspect-source', src.sourceKey, src.workspace)"
                        >
                            Inspect
                            <ArrowRight class="w-3 h-3" />
                        </button>
                    </div>
                </div>

                <!-- Compact Core & Signaling Service Strip -->
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <div class="recessed-well px-3 py-2.5 flex items-center justify-between gap-2">
                        <div class="min-w-0">
                            <div class="flex items-center gap-1.5 text-xs font-semibold" :style="{ color: BRIGHT }">
                                <Database class="w-3.5 h-3.5 shrink-0" :style="{ color: GOLD }" />
                                <span>Osmocom Core &amp; SIMs</span>
                            </div>
                            <div class="text-[10.5px] font-mono mt-0.5 truncate" :style="{ color: coreError ? RED : MUTED }">
                                <template v-if="coreError">Error: {{ coreError }}</template>
                                <template v-else-if="coreOverview">
                                    {{ coreOverview.onlineCount }}/{{ coreOverview.totalCount }} daemons · PLMN {{ coreOverview.plmn.mcc }}-{{ coreOverview.plmn.mnc }}
                                </template>
                                <template v-else>Awaiting VTY probe...</template>
                            </div>
                        </div>
                        <button
                            type="button"
                            class="px-2.5 py-1 rounded text-[10.5px] font-mono font-semibold shrink-0"
                            :style="tintStyle(GOLD, 10, 24)"
                            @click="emit('navigate-workspace', 'core')"
                        >
                            Open
                        </button>
                    </div>

                    <div class="recessed-well px-3 py-2.5 flex items-center justify-between gap-2">
                        <div class="min-w-0">
                            <div class="flex items-center gap-1.5 text-xs font-semibold" :style="{ color: BRIGHT }">
                                <FileCode2 class="w-3.5 h-3.5 shrink-0" :style="{ color: CYAN }" />
                                <span>Signaling &amp; PCAP</span>
                            </div>
                            <div class="text-[10.5px] font-mono mt-0.5 truncate" :style="{ color: MUTED }">
                                {{ signalingStatus?.listening ? `UDP :${signalingStatus.bindPort} listening` : 'Listener standby' }} · {{ signalingTotal }} frames
                            </div>
                        </div>
                        <button
                            type="button"
                            class="px-2.5 py-1 rounded text-[10.5px] font-mono font-semibold shrink-0"
                            :style="tintStyle(CYAN, 10, 24)"
                            @click="emit('navigate-workspace', 'signaling')"
                        >
                            Open
                        </button>
                    </div>
                </div>
            </section>

            <!-- Right 4-Col: Attention & Scoped Diagnostics -->
            <section class="lg:col-span-4 glass-card gold-accent-top p-4 space-y-3" aria-label="Attention and scoped diagnostics">
                <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                        <ShieldAlert v-if="alerts.length > 0" class="w-4 h-4" :style="{ color: AMBER }" />
                        <ShieldCheck v-else class="w-4 h-4" :style="{ color: GREEN }" />
                        <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                            Needs Attention
                        </h2>
                    </div>
                    <span class="status-pill font-mono" :style="tintStyle(alerts.length > 0 ? AMBER : GREEN, 12, 26)">
                        {{ alerts.length }} {{ alerts.length === 1 ? 'ITEM' : 'ITEMS' }}
                    </span>
                </div>

                <div v-if="alerts.length === 0" class="recessed-well p-4 text-xs font-mono flex items-center gap-2" :style="{ color: GREEN }">
                    <CheckCircle2 class="w-4 h-4 shrink-0" />
                    <span>No active safety latches, worker faults, or bus conflicts reported.</span>
                </div>

                <div v-else class="space-y-2">
                    <div
                        v-for="item in alerts"
                        :key="item.id"
                        class="rounded-md p-3 space-y-1.5"
                        :style="tintStyle(alertColor(item.severity), 10, 28)"
                    >
                        <div class="flex items-center justify-between gap-2">
                            <span class="text-[10px] font-mono font-bold uppercase tracking-wider">
                                {{ item.scope }}
                            </span>
                            <AlertTriangle class="w-3.5 h-3.5 shrink-0" />
                        </div>
                        <div class="text-xs font-semibold" :style="{ color: BRIGHT }">
                            {{ item.title }}
                        </div>
                        <p class="text-[11px] font-mono leading-snug" :style="{ color: SECONDARY_INK }">
                            {{ item.detail }}
                        </p>
                        <button
                            type="button"
                            class="inline-flex items-center gap-1 text-[10.5px] font-mono font-semibold underline pt-0.5"
                            :style="{ color: BRIGHT }"
                            @click="emit('navigate-workspace', item.targetWorkspace)"
                        >
                            Open {{ item.scope }}
                            <ArrowRight class="w-3 h-3" />
                        </button>
                    </div>
                </div>

                <div class="recessed-well p-3 text-[10.5px] font-mono flex items-center gap-2" :style="{ color: MUTED }">
                    <Activity class="w-3.5 h-3.5 shrink-0" :style="{ color: CYAN }" />
                    <span>Passive RX, LTE, xMASS, and Core operate independently — a fault in one subsystem does not block inspecting others.</span>
                </div>
            </section>
        </div>
    </div>
</template>
