<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
    Activity,
    AlertTriangle,
    Check,
    Compass,
    Copy,
    Cpu,
    Gauge,
    Layers,
    Radio,
    RefreshCw,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    Square,
    Terminal,
    Waves,
    X,
    Zap,
} from 'lucide-vue-next';
import {
    applyXmassProfile,
    discoverXmassHardware,
    fetchXmassState,
    runXmassCalibration,
    startXmassSpectrum,
    stopXmassSpectrum,
    updateXmassBoard,
    updateXmassSlot,
} from '@/services/xmass';
import { isAuthFailureError } from '@/composables/useSessionResilience';
import type {
    XmassBifurcationMode,
    XmassBoardState,
    XmassCalPath,
    XmassChannelCalEntry,
    XmassProfileId,
    XmassSlotConfig,
    XmassSlotId,
    XmassSlotRole,
    XmassSyncMode,
    XmassWireFormat,
} from '@/services/xmass';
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

const emit = defineEmits<{
    (event: 'state-change', state: XmassBoardState): void;
    (event: 'spectrum-stream-change', active: boolean): void;
    (event: 'open-waterfall'): void;
    (event: 'audit-cal-vl', state: XmassBoardState): void;
    (event: 'auth-expired', reason: string): void;
    (event: 'poll-error', error: string | null): void;
}>();

const state = ref<XmassBoardState | null>(null);
const loading = ref(false);
const profileLoading = ref<XmassProfileId | null>(null);
const errorMsg = ref<string | null>(null);
const noticeMsg = ref<string | null>(null);
const paShieldConfirmed = ref(false);
const calSource = ref<'LO' | 'NOISE' | 'LOOPBACK'>('LO');
const calRunning = ref(false);
const copiedCmd = ref(false);
const copiedScript = ref(false);
const boardConfigGen = ref(0);
const slotConfigGen = new Map<XmassSlotId, number>();

const ROLE_OPTIONS: Array<{ value: XmassSlotRole; label: string }> = [
    { value: 'gsm_bts', label: '2G GSM BTS' },
    { value: 'lte_5g_gnb', label: '4G / 5G srsRAN' },
    { value: 'spectrum_monitor', label: 'Spectrum Monitor' },
    { value: 'doa_array', label: '8×8 DoA / Beam' },
    { value: 'cal_loopback', label: 'Cal Loopback' },
    { value: 'idle', label: 'Idle' },
];

const SYNC_OPTIONS: XmassSyncMode[] = ['sysref', 'sysref+gen', '1pps', 'all', 'rx', 'tx', 'any', 'none', 'off'];

const CAL_PATH_OPTIONS: Array<{ value: XmassCalPath; label: string }> = [
    { value: 0, label: '0 · Normal RX/TX' },
    { value: 1, label: '1 · LO (External RX)' },
    { value: 2, label: '2 · NOISE (External RX)' },
    { value: 3, label: '3 · LO_LNA3 (Direct M.2)' },
    { value: 4, label: '4 · NOISE_LNA3 (Direct M.2)' },
];

const pcieColor = computed(() => {
    const status = state.value?.pcieBudget.status;
    if (status === 'oversubscribed') return RED;
    if (status === 'elevated') return AMBER;
    return GREEN;
});

const showCi12Guardrail = computed(() => {
    const s = state.value;
    if (!s) return false;
    return s.wireFormat === 'ci16' && s.pcieBudget.status !== 'nominal';
});

const paBlockedByCalOrLoopback = computed(() => {
    const s = state.value;
    if (!s) return true;
    return s.p1.rfLbSw === 1 || s.calPath !== 0 || s.p1.rfNoiseEn;
});

const paArmDisabled = computed(() => {
    const s = state.value;
    if (!s || loading.value) return true;
    if (s.p1.rfEn) return false; // Disarming PA is always allowed
    if (s.paHardwareControlImplemented === false) return true;
    return !paShieldConfirmed.value || paBlockedByCalOrLoopback.value;
});

function slotAccent(slot: XmassSlotId): string {
    switch (slot) {
        case 'A':
            return GOLD;
        case 'B':
            return CYAN;
        case 'C':
            return GREEN;
        case 'D':
            return PURPLE;
    }
}

/**
 * Computes SVG polar vector coordinates for all 8 RX channels:
 * - Center (110, 110), outer radius 82px
 * - 3x angular zoom around top 0° reference so sub-15° MIMO skews fan out crisply
 * - Radius normalized around reference gain (+/- 8 dB full scale)
 */
const polarVectors = computed<
    Array<{
        ch: XmassChannelCalEntry;
        x: number;
        y: number;
        color: string;
        label: string;
    }>
>(() => {
    const audit = state.value?.lastCalAudit;
    if (!audit || audit.channels.length === 0) return [];
    const cx = 110;
    const cy = 110;
    const baseRadius = 60;

    return audit.channels.map((ch) => {
        // 3x zoom around 0° (upwards = -90° SVG radians), clamped to +/-165°
        const zoomedDeg = Math.max(-165, Math.min(165, ch.phaseOffsetDeg * 3));
        const rad = ((zoomedDeg - 90) * Math.PI) / 180;
        const r = Math.max(24, Math.min(82, baseRadius + ch.gainDeltaDb * 3.5));
        return {
            ch,
            x: Number((cx + r * Math.cos(rad)).toFixed(1)),
            y: Number((cy + r * Math.sin(rad)).toFixed(1)),
            color: slotAccent(ch.slot),
            label: `RX${ch.channel + 1}`,
        };
    });
});

let lastAppliedStateVersion = 0;

function applyNewState(next: XmassBoardState, forceReconcile = false) {
    if (!forceReconcile && typeof next.stateVersion === 'number' && next.stateVersion < lastAppliedStateVersion) {
        return;
    }
    if (typeof next.stateVersion === 'number') {
        lastAppliedStateVersion = Math.max(lastAppliedStateVersion, next.stateVersion);
    }
    state.value = next;
    if (!next.p1.rfEn && (next.p1.rfLbSw === 1 || next.calPath !== 0 || next.p1.rfNoiseEn)) {
        paShieldConfirmed.value = false;
    }
    emit('state-change', next);
    emit('spectrum-stream-change', next.spectrumStream.active);
}

async function loadState() {
    loading.value = true;
    errorMsg.value = null;
    try {
        applyNewState(await fetchXmassState(), true);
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

async function handleApplyProfile(profileId: XmassProfileId) {
    if (profileLoading.value) return;
    profileLoading.value = profileId;
    errorMsg.value = null;
    noticeMsg.value = null;
    paShieldConfirmed.value = false;
    try {
        const next = await applyXmassProfile(profileId);
        applyNewState(next);
        const spec = next.profiles.find((p) => p.id === profileId);
        const calNote =
            profileId === 'zero-rf-factory-cal' && next.mode !== 'hardware'
                ? ' · cal registers staged (seat PCIe xMASS to measure live IQ)'
                : '';
        noticeMsg.value = `Applied Wavelet profile "${spec?.name ?? profileId}" · P1.RF_EN locked OFF · PCIe ${next.pcieBudget.totalMBps} MB/s (${next.pcieBudget.utilizationPct}%)${calNote}.`;
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        profileLoading.value = null;
    }
}

async function handleDiscover() {
    loading.value = true;
    errorMsg.value = null;
    try {
        applyNewState(await discoverXmassHardware());
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        loading.value = false;
    }
}

async function patchBoard(payload: Record<string, unknown>) {
    errorMsg.value = null;
    const gen = ++boardConfigGen.value;
    const body = {
        ...payload,
        ...(typeof state.value?.stateVersion === 'number' ? { expectedVersion: state.value.stateVersion } : {}),
        commandId: `xmass-board-${gen}-${Date.now()}`,
    };
    try {
        const next = await updateXmassBoard(body);
        if (gen !== boardConfigGen.value) return;
        applyNewState(next);
    } catch (err) {
        if (gen !== boardConfigGen.value) return;
        const msg = formatApiError(err);
        errorMsg.value = msg;
        if (isAuthFailureError(err)) {
            emit('auth-expired', msg);
        } else if (/\b409\b|stale|version|conflict/i.test(msg)) {
            void loadState();
        }
    }
}

async function patchSlot(slot: XmassSlotId, payload: Record<string, unknown>) {
    errorMsg.value = null;
    const gen = (slotConfigGen.get(slot) ?? 0) + 1;
    slotConfigGen.set(slot, gen);
    const body = {
        ...payload,
        ...(typeof state.value?.stateVersion === 'number' ? { expectedVersion: state.value.stateVersion } : {}),
        commandId: `xmass-slot-${slot}-${gen}-${Date.now()}`,
    };
    try {
        const next = await updateXmassSlot(slot, body);
        if (gen !== slotConfigGen.get(slot)) return;
        applyNewState(next);
    } catch (err) {
        if (gen !== slotConfigGen.get(slot)) return;
        const msg = formatApiError(err);
        errorMsg.value = msg;
        if (isAuthFailureError(err)) {
            emit('auth-expired', msg);
        } else if (/\b409\b|stale|version|conflict/i.test(msg)) {
            void loadState();
        }
    }
}

async function handleTogglePa() {
    if (!state.value || paArmDisabled.value) return;
    const nextRfEn = !state.value.p1.rfEn;
    await patchBoard({
        rfContainmentConfirmed: paShieldConfirmed.value,
        p1: { rfEn: nextRfEn },
    });
}

async function handleRunCalibration() {
    if (calRunning.value) return;
    calRunning.value = true;
    errorMsg.value = null;
    try {
        applyNewState(await runXmassCalibration(calSource.value));
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        calRunning.value = false;
    }
}

async function handleToggleSlotStream(slot: XmassSlotConfig) {
    errorMsg.value = null;
    try {
        if (state.value?.spectrumStream.active && state.value.spectrumStream.slot === slot.slot) {
            applyNewState(await stopXmassSpectrum());
        } else {
            applyNewState(await startXmassSpectrum(slot.slot, 'rx'));
            emit('open-waterfall');
        }
    } catch (err) {
        errorMsg.value = formatApiError(err);
    }
}

async function copyCliPreview() {
    if (!state.value?.lastCommandPreview) return;
    try {
        await navigator.clipboard?.writeText(state.value.lastCommandPreview);
        copiedCmd.value = true;
        setTimeout(() => {
            copiedCmd.value = false;
        }, 1600);
    } catch {
        // ignore clipboard permission error
    }
}

async function copyHostShellScript() {
    const s = state.value;
    if (!s) return;
    const scriptLines = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `# Wavelet xMASS (${s.bifurcation.toUpperCase()} · ${s.wireFormat.toUpperCase()} · P1.RF_EN=${s.p1.rfEn ? 1 : 0})`,
        `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/refclk/path=${s.refclkPath}`,
        `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/refclk/frequency=${s.refclkFreqHz}`,
        `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/0/sync/cal/path=${s.calPath}`,
        `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/0/sync/cal/freq=${s.calFreqHz}`,
        s.lastCommandPreview,
    ];
    try {
        await navigator.clipboard?.writeText(scriptLines.join('\n'));
        copiedScript.value = true;
        setTimeout(() => {
            copiedScript.value = false;
        }, 1600);
    } catch {
        // ignore clipboard permission error
    }
}

function fmtMhz(hz: number): string {
    return (hz / 1_000_000).toFixed(2);
}

function fmtMsps(hz: number): string {
    return (hz / 1_000_000).toFixed(2);
}

function fmtClock(iso: string): string {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour12: false });
}

function setBifurcation(mode: XmassBifurcationMode) {
    void patchBoard({ bifurcation: mode });
}

function setWireFormat(fmt: XmassWireFormat) {
    void patchBoard({ wireFormat: fmt });
}

defineExpose({
    refreshState: loadState,
});

onMounted(() => {
    void loadState();
});
</script>

<template>
    <div v-if="state" class="space-y-4">
        <!-- Error & Notice Alerts -->
        <div
            v-if="errorMsg"
            class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-mono"
            role="alert"
            :style="tintStyle(RED, 14, 34)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <AlertTriangle class="w-4 h-4 shrink-0" />
                <span class="truncate">{{ errorMsg }}</span>
            </span>
            <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss xMASS error" @click="errorMsg = null">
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
            <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss xMASS notice" @click="noticeMsg = null">
                <X class="w-4 h-4" />
            </button>
        </div>

        <!-- PCIe 3.0 x2 CI12 Auto-Pack Guardrail Banner -->
        <div
            v-if="showCi12Guardrail"
            class="rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs font-mono"
            :style="tintStyle(state.pcieBudget.status === 'oversubscribed' ? RED : AMBER, 13, 34)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <Zap class="w-4 h-4 shrink-0" />
                <span>
                    PCIe 3.0 x2 bus is <strong>{{ state.pcieBudget.status.toUpperCase() }}</strong>
                    ({{ state.pcieBudget.totalMBps }} / {{ state.pcieBudget.maxSustainedMBps }} MB/s in 16-bit CI16).
                    Switch to Wavelet 12-bit packed <code class="font-bold">ci16@ci12</code> to cut DMA bandwidth by 25%.
                </span>
            </span>
            <button
                type="button"
                class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1 text-[11px] font-semibold shrink-0"
                @click="setWireFormat('ci16@ci12')"
            >
                <Zap class="w-3.5 h-3.5" />
                Pack CI16 &rarr; CI12 (-25% BW)
            </button>
        </div>

        <!-- 4-Column Hardware & PCIe x2 KPI Row -->
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <!-- KPI 1: Board Mode -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            xMASS PCIe Bus
                        </p>
                        <p
                            class="text-2xl font-bold font-mono tabular-nums tracking-tight"
                            :style="{ color: state.mode === 'hardware' ? GREEN : AMBER }"
                        >
                            {{ state.mode === 'hardware' ? 'LIVE PCIe' : 'STANDBY' }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: MUTED }">
                            {{ state.hardwareDetectedCount }}/4 /dev/usdr* · Slot A Master
                        </p>
                    </div>
                    <button
                        type="button"
                        class="p-2 rounded-lg transition-colors"
                        :style="tintStyle(GOLD, 10, 24)"
                        title="Re-scan /dev/usdr0..3 PCIe nodes"
                        aria-label="Re-scan xMASS PCIe nodes"
                        :disabled="loading"
                        @click="handleDiscover"
                    >
                        <RefreshCw class="w-4 h-4" :class="{ 'animate-spin': loading }" />
                    </button>
                </div>
            </div>

            <!-- KPI 2: Bifurcation & Wire Packing -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            Bifurcation Mode
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                            {{ state.bifurcation.toUpperCase() }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: CYAN }">
                            {{ state.wireFormat.toUpperCase() }} ({{ state.pcieBudget.bytesPerComplexSample }}B/smp) · 4× LMS7002M
                        </p>
                    </div>
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(CYAN, 10, 24)">
                        <Layers class="w-5 h-5" />
                    </div>
                </div>
            </div>

            <!-- KPI 3: PCIe 3.0 x2 Bandwidth Gauge -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 flex-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            PCIe 3.0 x2 Budget
                        </p>
                        <p class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: pcieColor }">
                            {{ state.pcieBudget.totalMBps }}
                            <span class="text-xs font-normal" :style="{ color: MUTED }">MB/s</span>
                        </p>
                        <div class="w-full h-1.5 rounded-full overflow-hidden mt-1" style="background: oklch(0.2 0.008 260)">
                            <div
                                class="h-full rounded-full transition-all duration-300"
                                :style="{
                                    width: `${Math.min(100, state.pcieBudget.utilizationPct)}%`,
                                    background: pcieColor,
                                }"
                            />
                        </div>
                        <p class="text-[10px] font-mono tabular-nums" :style="{ color: MUTED }">
                            {{ state.pcieBudget.utilizationPct }}% of {{ state.pcieBudget.maxSustainedMBps }} MB/s · {{ state.pcieBudget.activeRxChannels }}RX/{{ state.pcieBudget.activeTxChannels }}TX
                        </p>
                    </div>
                    <div class="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" :style="tintStyle(pcieColor, 12, 26)">
                        <Gauge class="w-4 h-4" />
                    </div>
                </div>
            </div>

            <!-- KPI 4: LMK05318B & Hardware PA -->
            <div class="glass-card gold-accent-top p-4">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1 min-w-0">
                        <p class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                            PA Interlock (P1.RF_EN)
                        </p>
                        <p
                            class="text-2xl font-bold font-mono tabular-nums tracking-tight"
                            :style="{ color: state.p1.rfEn ? RED : GREEN }"
                        >
                            {{ state.p1.rfEn ? 'PA ARMED' : 'LOCKED OFF' }}
                        </p>
                        <p class="text-[10.5px] font-mono tabular-nums" :style="{ color: MUTED }">
                            LMK05318B {{ state.p0.enLmx ? 'ON' : 'OFF' }} · {{ state.syncMode.toUpperCase() }} · GPS {{ state.p0.gpsPwren ? 'ON' : 'OFF' }}
                        </p>
                    </div>
                    <div
                        class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                        :class="{ 'pulse-critical': state.p1.rfEn }"
                        :style="tintStyle(state.p1.rfEn ? RED : GREEN, 12, 28)"
                    >
                        <ShieldAlert v-if="state.p1.rfEn" class="w-5 h-5" />
                        <ShieldCheck v-else class="w-5 h-5" />
                    </div>
                </div>
            </div>
        </div>

        <!-- Phase 5: Turnkey Wavelet Multi-RAT Bench Profiles -->
        <section class="glass-card gold-accent-top p-4 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                    <Zap class="w-4 h-4" :style="{ color: GOLD }" />
                    <div>
                        <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Wavelet xMASS Turnkey Multi-RAT Bench Profiles
                        </h2>
                        <p class="text-[10.5px]" :style="{ color: MUTED }">
                            Atomically configures Slots A–D, LMK05318B/SYSREF, and PCIe wire packing while locking P1.RF_EN OFF
                        </p>
                    </div>
                </div>
                <span class="status-pill font-mono text-[10px]" :style="tintStyle(state.activeProfileId === 'custom' ? CYAN : GOLD, 12, 26)">
                    PROFILE: {{ state.activeProfileId.toUpperCase() }}
                </span>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                <button
                    v-for="prof in state.profiles"
                    :key="prof.id"
                    type="button"
                    class="recessed-well p-3.5 text-left flex flex-col justify-between gap-2.5 transition-all hover:brightness-110 disabled:opacity-60"
                    :style="
                        state.activeProfileId === prof.id
                            ? { border: `1px solid ${GOLD}`, boxShadow: '0 0 0 1px oklch(0.769 0.108 85.805 / 22%) inset' }
                            : {}
                    "
                    :disabled="profileLoading !== null"
                    @click="handleApplyProfile(prof.id)"
                >
                    <div class="space-y-1.5">
                        <div class="flex items-center justify-between gap-1.5">
                            <span class="status-pill font-mono text-[9.5px]" :style="tintStyle(state.activeProfileId === prof.id ? GOLD : CYAN, 12, 26)">
                                {{ prof.badge }}
                            </span>
                            <span
                                v-if="state.activeProfileId === prof.id"
                                class="status-pill font-mono text-[9px]"
                                :style="tintStyle(GREEN, 14, 30)"
                            >
                                ACTIVE
                            </span>
                            <span
                                v-else
                                class="text-[9.5px] font-mono tabular-nums"
                                :style="{ color: MUTED }"
                            >
                                ~{{ prof.estimatedMBps }} MB/s
                            </span>
                        </div>
                        <div class="text-xs font-semibold leading-snug" :style="{ color: BRIGHT }">
                            {{ prof.name }}
                        </div>
                        <p class="text-[10.5px] leading-relaxed" :style="{ color: MUTED }">
                            {{ prof.summary }}
                        </p>
                    </div>

                    <div
                        class="pt-2 flex items-center justify-between text-[10px] font-mono"
                        style="border-top: 1px solid oklch(1 0 0 / 6%)"
                    >
                        <span :style="{ color: GREEN }">RF_EN=0 SAFE</span>
                        <span :style="{ color: GOLD }">
                            {{ profileLoading === prof.id ? 'Applying...' : 'Load Preset →' }}
                        </span>
                    </div>
                </button>
            </div>
        </section>

        <!-- Main 12-Col Operational Split -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <!-- Left 8-Col: Slot A-D Matrix + xmass_ctrl Registers + Command Ledger -->
            <div class="lg:col-span-8 space-y-4">
                <!-- 4x M.2 xSDR Slot Matrix -->
                <section class="glass-card gold-accent-top p-5 space-y-4">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                4× M.2 xSDR Module Matrix (Slots A–D)
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Slot A (/dev/usdr0) is hardware master for LMK05318B clocking, SYSREF, RF_CAL, and P1.RF_EN
                            </p>
                        </div>
                        <div class="flex items-center gap-1.5">
                            <span class="status-pill font-mono" :style="tintStyle(state.tools.usdrDmCreate ? GREEN : AMBER, 10, 24)">
                                usdr_dm_create: {{ state.tools.usdrDmCreate ? 'OK' : 'MISSING' }}
                            </span>
                            <span class="status-pill font-mono" :style="tintStyle(state.tools.soapySdrUtil ? CYAN : MUTED, 10, 24)">
                                SoapySDR: {{ state.tools.soapySdrUtil ? 'OK' : 'N/A' }}
                            </span>
                        </div>
                    </div>

                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div
                            v-for="slot in state.slots"
                            :key="slot.slot"
                            class="recessed-well p-3.5 space-y-3"
                            :style="{
                                borderLeft: `3px solid ${slot.enabled ? slotAccent(slot.slot) : MUTED}`,
                                opacity: slot.enabled ? 1 : 0.72,
                            }"
                        >
                            <div class="flex items-center justify-between gap-2">
                                <div class="flex items-center gap-2 min-w-0">
                                    <span class="text-xs font-bold" :style="{ color: BRIGHT }">
                                        Slot {{ slot.slot }}
                                    </span>
                                    <span class="text-[10px] font-mono" :style="{ color: MUTED }">
                                        {{ slot.devicePath }}
                                    </span>
                                    <span
                                        v-if="slot.isMaster"
                                        class="status-pill font-mono"
                                        :style="tintStyle(GOLD, 12, 28)"
                                    >
                                        MASTER
                                    </span>
                                    <span
                                        class="status-pill font-mono"
                                        :style="tintStyle(slot.detected ? GREEN : MUTED, 10, 24)"
                                    >
                                        {{ slot.detected ? 'PCIe' : 'OFFLINE' }}
                                    </span>
                                </div>

                                <label class="inline-flex items-center gap-1.5 text-[10px] font-mono select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-amber-400"
                                        :checked="slot.enabled"
                                        :disabled="slot.isMaster"
                                        @change="patchSlot(slot.slot, { enabled: ($event.target as HTMLInputElement).checked })"
                                    />
                                    <span>ON</span>
                                </label>
                            </div>

                            <!-- Role & Frequency Controls -->
                            <div class="grid grid-cols-2 gap-2">
                                <div class="space-y-1">
                                    <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                        Assigned Role
                                    </label>
                                    <select
                                        class="runtime-field w-full rounded px-2 py-1 text-[11px] font-mono"
                                        :value="slot.role"
                                        @change="patchSlot(slot.slot, { role: ($event.target as HTMLSelectElement).value })"
                                    >
                                        <option v-for="r in ROLE_OPTIONS" :key="r.value" :value="r.value">
                                            {{ r.label }}
                                        </option>
                                    </select>
                                </div>
                                <div class="space-y-1">
                                    <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                        Sample Rate (MSps)
                                    </label>
                                    <input
                                        type="number"
                                        step="0.5"
                                        min="0.1"
                                        max="100"
                                        class="runtime-field w-full rounded px-2 py-1 text-[11px] font-mono tabular-nums"
                                        :value="fmtMsps(slot.sampleRateHz)"
                                        @change="patchSlot(slot.slot, { sampleRateHz: Math.round(Number(($event.target as HTMLInputElement).value) * 1_000_000) })"
                                    />
                                </div>
                            </div>

                            <div class="grid grid-cols-3 gap-2">
                                <div class="space-y-1">
                                    <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                        RX MHz
                                    </label>
                                    <input
                                        type="number"
                                        step="0.2"
                                        min="30"
                                        max="3800"
                                        class="runtime-field w-full rounded px-2 py-1 text-[11px] font-mono tabular-nums"
                                        :value="fmtMhz(slot.rxFreqHz)"
                                        @change="patchSlot(slot.slot, { rxFreqHz: Math.round(Number(($event.target as HTMLInputElement).value) * 1_000_000) })"
                                    />
                                </div>
                                <div class="space-y-1">
                                    <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                        LNA / PGA dB
                                    </label>
                                    <div class="flex gap-1">
                                        <input
                                            type="number"
                                            min="0"
                                            max="30"
                                            class="runtime-field w-full rounded px-1.5 py-1 text-[11px] font-mono tabular-nums"
                                            :value="slot.rxGainLnaDb"
                                            title="RX LNA Gain (0-30 dB)"
                                            @change="patchSlot(slot.slot, { rxGainLnaDb: Number(($event.target as HTMLInputElement).value) })"
                                        />
                                        <input
                                            type="number"
                                            min="0"
                                            max="31"
                                            class="runtime-field w-full rounded px-1.5 py-1 text-[11px] font-mono tabular-nums"
                                            :value="slot.rxGainPgaDb"
                                            title="RX PGA Gain (0-31 dB)"
                                            @change="patchSlot(slot.slot, { rxGainPgaDb: Number(($event.target as HTMLInputElement).value) })"
                                        />
                                    </div>
                                </div>
                                <div class="space-y-1">
                                    <label class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: MUTED }">
                                        TX Gain / En
                                    </label>
                                    <div class="flex items-center gap-1.5">
                                        <input
                                            type="number"
                                            min="0"
                                            max="60"
                                            class="runtime-field w-full rounded px-1.5 py-1 text-[11px] font-mono tabular-nums"
                                            :value="slot.txGainDb"
                                            @change="patchSlot(slot.slot, { txGainDb: Number(($event.target as HTMLInputElement).value) })"
                                        />
                                        <input
                                            type="checkbox"
                                            class="h-3.5 w-3.5 rounded accent-amber-400 shrink-0"
                                            :checked="slot.txEnabled"
                                            title="Include TX channels in PCIe budget"
                                            @change="patchSlot(slot.slot, { txEnabled: ($event.target as HTMLInputElement).checked })"
                                        />
                                    </div>
                                </div>
                            </div>

                            <!-- Per-slot Host Spectrum Stream Trigger -->
                            <div class="flex items-center justify-between pt-1">
                                <span class="text-[10px] font-mono" :style="{ color: MUTED }">
                                    2×2 MIMO · BW {{ fmtMhz(slot.bandwidthHz) }} MHz
                                </span>
                                <button
                                    type="button"
                                    class="inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[10px] font-mono font-semibold transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                                    :disabled="!(state.spectrumStream.active && state.spectrumStream.slot === slot.slot) && (!slot.detected || !state.tools.usdrDmCreate)"
                                    :title="slot.detected && state.tools.usdrDmCreate ? `Stream live PCIe IQ from ${slot.devicePath} to Waterfall` : `Attach PCIe xMASS (${slot.devicePath}) to stream live IQ`"
                                    :style="state.spectrumStream.active && state.spectrumStream.slot === slot.slot
                                        ? tintStyle(ORANGE, 14, 32)
                                        : tintStyle(slot.detected && state.tools.usdrDmCreate ? CYAN : MUTED, 12, 26)"
                                    @click="handleToggleSlotStream(slot)"
                                >
                                    <Square v-if="state.spectrumStream.active && state.spectrumStream.slot === slot.slot" class="w-3 h-3 fill-current" />
                                    <Waves v-else class="w-3 h-3" />
                                    {{ state.spectrumStream.active && state.spectrumStream.slot === slot.slot ? 'Stop Stream' : (slot.detected ? 'Stream → Waterfall' : 'PCIe Offline') }}
                                </button>
                            </div>
                        </div>
                    </div>
                </section>

                <!-- Slot A Master xmass_ctrl Registers, Clocking & Calibration Routing -->
                <section class="glass-card gold-accent-top p-5 space-y-4">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                Board Control (`xmass_ctrl` P0/P1 &amp; LMK05318B)
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Bifurcation, wire packing, SYSREF / GPSDO distribution, and internal calibration switch matrix
                            </p>
                        </div>
                        <span class="status-pill font-mono" :style="tintStyle(GOLD, 10, 25)">
                            /dm/sdr/* · SLOT A
                        </span>
                    </div>

                    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <!-- Bifurcation -->
                        <div class="recessed-well p-3 space-y-2">
                            <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                                Array Bifurcation
                            </div>
                            <div class="grid grid-cols-3 gap-1">
                                <button
                                    v-for="m in (['4x2x2', '2x4x4', '8x8'] as XmassBifurcationMode[])"
                                    :key="m"
                                    type="button"
                                    class="py-1.5 rounded text-[10.5px] font-mono font-semibold"
                                    :style="state.bifurcation === m
                                        ? tintStyle(GOLD, 14, 32)
                                        : { background: 'oklch(0.09 0.005 260)', border: '1px solid oklch(1 0 0 / 7%)', color: MUTED }"
                                    @click="setBifurcation(m)"
                                >
                                    {{ m }}
                                </button>
                            </div>
                        </div>

                        <!-- Wire Packing -->
                        <div class="recessed-well p-3 space-y-2">
                            <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                                PCIe Wire Format
                            </div>
                            <div class="grid grid-cols-2 gap-1.5">
                                <button
                                    type="button"
                                    class="py-1.5 rounded text-[10.5px] font-mono font-semibold"
                                    :style="state.wireFormat === 'ci16'
                                        ? tintStyle(CYAN, 14, 30)
                                        : { background: 'oklch(0.09 0.005 260)', border: '1px solid oklch(1 0 0 / 7%)', color: MUTED }"
                                    @click="setWireFormat('ci16')"
                                >
                                    CI16 (4B)
                                </button>
                                <button
                                    type="button"
                                    class="py-1.5 rounded text-[10.5px] font-mono font-semibold"
                                    :style="state.wireFormat === 'ci16@ci12'
                                        ? tintStyle(CYAN, 14, 30)
                                        : { background: 'oklch(0.09 0.005 260)', border: '1px solid oklch(1 0 0 / 7%)', color: MUTED }"
                                    @click="setWireFormat('ci16@ci12')"
                                >
                                    CI12 (3B)
                                </button>
                            </div>
                        </div>

                        <!-- SYSREF Sync -->
                        <div class="recessed-well p-3 space-y-2">
                            <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                                SYSREF Sync Mode (-s)
                            </div>
                            <select
                                class="runtime-field w-full rounded px-2 py-1.5 text-[11px] font-mono"
                                :value="state.syncMode"
                                @change="patchBoard({ syncMode: ($event.target as HTMLSelectElement).value })"
                            >
                                <option v-for="s in SYNC_OPTIONS" :key="s" :value="s">{{ s }}</option>
                            </select>
                        </div>
                    </div>

                    <!-- Calibration & P0/P1 Switches -->
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div class="recessed-well p-3 space-y-2.5">
                            <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: GOLD }">
                                P0 · Clocking &amp; GPSDO
                            </div>
                            <div class="grid grid-cols-2 gap-2 text-[11px] font-mono">
                                <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-amber-400"
                                        :checked="state.p0.enLmx"
                                        @change="patchBoard({ p0: { enLmx: ($event.target as HTMLInputElement).checked } })"
                                    />
                                    <span>EN_LMX (LMK05318B)</span>
                                </label>
                                <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-amber-400"
                                        :checked="state.p0.gpsPwren"
                                        @change="patchBoard({ p0: { gpsPwren: ($event.target as HTMLInputElement).checked } })"
                                    />
                                    <span>GPS_PWREN (+Bias)</span>
                                </label>
                                <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-amber-400"
                                        :checked="state.p0.blocal"
                                        @change="patchBoard({ p0: { blocal: ($event.target as HTMLInputElement).checked } })"
                                    />
                                    <span>BLOCAL (Local PPS)</span>
                                </label>
                                <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-amber-400"
                                        :checked="state.p0.bdistrib"
                                        @change="patchBoard({ p0: { bdistrib: ($event.target as HTMLInputElement).checked } })"
                                    />
                                    <span>BDISTRIB (4-Board)</span>
                                </label>
                            </div>
                        </div>

                        <div class="recessed-well p-3 space-y-2.5">
                            <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: CYAN }">
                                P1 · Calibration &amp; Zero-RF Loopback
                            </div>
                            <select
                                class="runtime-field w-full rounded px-2 py-1 text-[11px] font-mono"
                                :value="state.calPath"
                                @change="patchBoard({ calPath: Number(($event.target as HTMLSelectElement).value) })"
                            >
                                <option v-for="c in CAL_PATH_OPTIONS" :key="c.value" :value="c.value">
                                    {{ c.label }}
                                </option>
                            </select>
                            <div class="grid grid-cols-2 gap-2 text-[11px] font-mono">
                                <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-cyan-400"
                                        :checked="state.p1.rfLbSw === 1"
                                        @change="patchBoard({ p1: { rfLbSw: ($event.target as HTMLInputElement).checked ? 1 : 0 } })"
                                    />
                                    <span>RF_LB_SW (Loopback)</span>
                                </label>
                                <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                                    <input
                                        type="checkbox"
                                        class="h-3.5 w-3.5 rounded accent-cyan-400"
                                        :checked="state.p1.rfNoiseEn"
                                        @change="patchBoard({ p1: { rfNoiseEn: ($event.target as HTMLInputElement).checked } })"
                                    />
                                    <span>RF_NOISE_EN (14V)</span>
                                </label>
                            </div>
                        </div>
                    </div>

                    <!-- Generated Wavelet CLI Preview -->
                    <div class="recessed-well p-3 flex items-center justify-between gap-2">
                        <code class="text-[10.5px] font-mono truncate" :style="{ color: CYAN }">
                            {{ state.lastCommandPreview }}
                        </code>
                        <button
                            type="button"
                            class="inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-mono shrink-0"
                            :style="tintStyle(copiedCmd ? GREEN : GOLD, 10, 24)"
                            @click="copyCliPreview"
                        >
                            <Check v-if="copiedCmd" class="w-3 h-3" />
                            <Copy v-else class="w-3 h-3" />
                            {{ copiedCmd ? 'Copied' : 'Copy CLI' }}
                        </button>
                    </div>
                </section>

                <!-- Phase 5: Wavelet usdr-lib Command & Register Audit Ledger -->
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <Terminal class="w-4 h-4" :style="{ color: CYAN }" />
                            <div>
                                <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                    Wavelet `usdr-lib` Command &amp; Register Ledger
                                </h2>
                                <p class="text-[10.5px]" :style="{ color: MUTED }">
                                    Exact `usdr_registers` `/dm/sdr/*` writes &amp; `usdr_dm_create` invocations
                                </p>
                            </div>
                        </div>
                        <button
                            type="button"
                            class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[10.5px] font-mono transition-colors hover:brightness-110"
                            :style="tintStyle(copiedScript ? GREEN : GOLD, 12, 26)"
                            @click="copyHostShellScript"
                        >
                            <Check v-if="copiedScript" class="w-3 h-3" />
                            <Copy v-else class="w-3 h-3" />
                            {{ copiedScript ? 'Copied Script!' : 'Copy Host .sh Script' }}
                        </button>
                    </div>

                    <div class="recessed-well p-3 space-y-2 overflow-y-auto" style="max-height: 210px">
                        <div
                            v-for="entry in [...state.commandHistory].reverse().slice(0, 12)"
                            :key="entry.seq"
                            class="pb-2 text-[10.5px] font-mono space-y-1"
                            style="border-bottom: 1px solid oklch(1 0 0 / 6%)"
                        >
                            <div class="flex items-center justify-between gap-2">
                                <span class="font-semibold" :style="{ color: BRIGHT }">
                                    #{{ entry.seq }} · {{ entry.action }}
                                </span>
                                <div class="flex items-center gap-2 shrink-0">
                                    <span
                                        class="px-1.5 py-0.5 rounded text-[9px]"
                                        :style="tintStyle(entry.mode === 'hardware' ? GREEN : AMBER, 12, 26)"
                                    >
                                        {{ entry.mode.toUpperCase() }}
                                    </span>
                                    <span class="tabular-nums" :style="{ color: MUTED }">
                                        {{ fmtClock(entry.timestamp) }}
                                    </span>
                                </div>
                            </div>
                            <div
                                v-for="(cmd, cIdx) in entry.commands"
                                :key="cIdx"
                                class="truncate"
                                :style="{ color: cmd.startsWith('usdr_dm_create') ? CYAN : SECONDARY_INK }"
                                :title="cmd"
                            >
                                $ {{ cmd }}
                            </div>
                        </div>
                    </div>
                </section>
            </div>

            <!-- Right 4-Col: Silicon PA Interlock + 8-Channel Polar Phasor & Cal Audit -->
            <div class="lg:col-span-4 space-y-4">
                <!-- Hardware PA Interlock Card -->
                <section class="glass-card gold-accent-top p-5 space-y-3.5">
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                Hardware PA Gate (`P1.RF_EN`)
                            </h2>
                            <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                Silicon Power Amplifier rail on xMASS board
                            </p>
                        </div>
                        <span
                            class="status-pill font-mono"
                            :style="tintStyle(state.p1.rfEn ? RED : GREEN, 12, 28)"
                        >
                            {{ state.p1.rfEn ? 'RF_EN = 1' : 'RF_EN = 0' }}
                        </span>
                    </div>

                    <div
                        class="rounded-md p-3 space-y-2"
                        :style="tintStyle(paBlockedByCalOrLoopback ? CYAN : AMBER, 9, 26)"
                    >
                        <p class="text-[11px] leading-relaxed" :style="{ color: SECONDARY_INK }">
                            <template v-if="state.paHardwareControlImplemented === false">
                                <strong :style="{ color: AMBER }">Hardware GPIO Unwired (Fail-Closed):</strong>
                                {{ state.paHardwareControlNote || 'P1.RF_EN hardware GPIO write (/debug/hw/xmass_ctrl/0/reg) is not implemented — PA arming is disabled.' }}
                            </template>
                            <template v-else-if="paBlockedByCalOrLoopback">
                                <strong :style="{ color: CYAN }">Zero-RF Protection Active:</strong> `P1.RF_EN` is automatically
                                locked OFF while internal loopback (`RF_LB_SW`), calibration (`RF_CAL`), or Zener noise (`RF_NOISE_EN`) is active.
                            </template>
                            <template v-else>
                                Confirm all active MMCX TX ports are terminated into a Faraday cage, RF shield box, ≥30–60 dB
                                attenuators, or 50 Ω loads before enabling physical PAs.
                            </template>
                        </p>
                        <label class="flex items-start gap-2 text-[11px] font-medium select-none" :style="{ color: BRIGHT }">
                            <input
                                v-model="paShieldConfirmed"
                                type="checkbox"
                                class="mt-0.5 h-3.5 w-3.5 rounded accent-amber-400 shrink-0"
                                :disabled="state.p1.rfEn"
                            />
                            <span>Confirm MMCX RF containment before arming P1.RF_EN</span>
                        </label>
                    </div>

                    <button
                        type="button"
                        class="w-full inline-flex items-center justify-center gap-2 rounded-md px-4 py-2 text-xs font-bold uppercase tracking-wider"
                        :class="state.p1.rfEn ? 'runtime-button-danger' : 'runtime-button'"
                        :disabled="paArmDisabled"
                        @click="handleTogglePa"
                    >
                        <Radio class="w-3.5 h-3.5" />
                        {{ state.p1.rfEn ? 'Disarm Hardware PAs (RF_EN = 0)' : 'Arm Hardware PAs (RF_EN = 1)' }}
                    </button>
                </section>

                <!-- 8-Channel Pre-Flight Calibration, Polar Phasor Scope & Nemotron VL Audit -->
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <h2 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                8-Channel Zero-RF Cal &amp; Polar Scope
                            </h2>
                            <p class="text-[10.5px]" :style="{ color: MUTED }">
                                LMK05318B, SYSREF &amp; MHF4 phase/gain coherence (RF_EN = 0)
                            </p>
                        </div>
                        <span class="status-pill font-mono" :style="tintStyle(GREEN, 10, 24)">
                            ZERO RF
                        </span>
                    </div>

                    <div class="flex items-center gap-1.5">
                        <div
                            class="inline-flex rounded p-0.5 flex-1"
                            :style="{ background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <button
                                v-for="src in (['LO', 'NOISE', 'LOOPBACK'] as const)"
                                :key="src"
                                type="button"
                                class="flex-1 py-1 rounded text-[10px] font-mono font-semibold"
                                :style="calSource === src ? tintStyle(GOLD, 14, 28) : { color: MUTED }"
                                @click="calSource = src"
                            >
                                {{ src }}
                            </button>
                        </div>
                        <button
                            type="button"
                            class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-[10.5px] font-semibold shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                            :disabled="calRunning || state.mode !== 'hardware' || !state.tools.usdrDmCreate"
                            :title="state.mode === 'hardware' && state.tools.usdrDmCreate ? 'Sweep live zero-RF IQ phase & gain across detected xSDR modules' : 'Seat PCIe xMASS (/dev/usdr0..3) hardware and click Re-scan to run live calibration'"
                            @click="handleRunCalibration"
                        >
                            <Activity class="w-3.5 h-3.5" />
                            {{ calRunning ? 'Sweeping...' : 'Run Cal' }}
                        </button>
                    </div>

                    <!-- 8-Channel Polar Phasor Plot + Coherence Metrics + Table -->
                    <div v-if="state.lastCalAudit" class="space-y-3">
                        <!-- 3-Chip Array Coherence Summary -->
                        <div class="grid grid-cols-3 gap-2 text-center font-mono tabular-nums">
                            <div class="recessed-well py-2 px-1.5">
                                <div class="text-[9px] uppercase" :style="{ color: MUTED }">Max &Delta;Gain</div>
                                <div class="text-xs font-bold mt-0.5" :style="{ color: CYAN }">
                                    {{ state.lastCalAudit.maxGainSkewDb }} dB
                                </div>
                            </div>
                            <div class="recessed-well py-2 px-1.5">
                                <div class="text-[9px] uppercase" :style="{ color: MUTED }">Max |&Delta;&phi;|</div>
                                <div class="text-xs font-bold mt-0.5" :style="{ color: GOLD }">
                                    {{ state.lastCalAudit.maxPhaseSkewDeg }}&deg;
                                </div>
                            </div>
                            <div class="recessed-well py-2 px-1.5">
                                <div class="text-[9px] uppercase" :style="{ color: MUTED }">RMS &Delta;&phi;</div>
                                <div class="text-xs font-bold mt-0.5" :style="{ color: GREEN }">
                                    {{ state.lastCalAudit.rmsPhaseErrorDeg }}&deg;
                                </div>
                            </div>
                        </div>

                        <!-- Obsidian SVG Polar Phasor Scope -->
                        <div class="recessed-well p-3 flex flex-col items-center gap-2">
                            <div class="w-full flex items-center justify-between text-[9.5px] font-mono">
                                <span class="inline-flex items-center gap-1" :style="{ color: SECONDARY_INK }">
                                    <Compass class="w-3 h-3" :style="{ color: GOLD }" />
                                    8-CH IQ PHASOR DIAL (3&times; &Delta;&phi; ZOOM)
                                </span>
                                <span :style="{ color: MUTED }">REF: RX1 (0.0&deg;)</span>
                            </div>

                            <svg
                                viewBox="0 0 220 220"
                                class="w-full max-w-[215px] h-auto select-none"
                                role="img"
                                aria-label="8-channel xMASS IQ phase and gain polar scope"
                            >
                                <!-- Concentric Gain Rings -->
                                <circle cx="110" cy="110" r="82" fill="none" stroke="rgba(255,255,255,0.10)" stroke-width="1" />
                                <circle cx="110" cy="110" r="60" fill="none" stroke="rgba(212,179,106,0.28)" stroke-dasharray="3 3" stroke-width="1" />
                                <circle cx="110" cy="110" r="36" fill="none" stroke="rgba(255,255,255,0.07)" stroke-width="1" />

                                <!-- Crosshairs -->
                                <line x1="110" y1="20" x2="110" y2="200" stroke="rgba(212,179,106,0.25)" stroke-width="1" />
                                <line x1="20" y1="110" x2="200" y2="110" stroke="rgba(255,255,255,0.08)" stroke-width="1" />

                                <!-- Angular Zoom Labels -->
                                <text x="110" y="14" text-anchor="middle" fill="rgba(212,179,106,0.9)" font-size="8.5" font-family="monospace">
                                    0&deg; REF
                                </text>
                                <text x="206" y="113" text-anchor="start" fill="rgba(160,166,184,0.75)" font-size="8" font-family="monospace">
                                    +30&deg;
                                </text>
                                <text x="14" y="113" text-anchor="end" fill="rgba(160,166,184,0.75)" font-size="8" font-family="monospace">
                                    -30&deg;
                                </text>

                                <!-- 8 RX Phasor Vectors -->
                                <g v-for="vec in polarVectors" :key="vec.ch.channel">
                                    <line
                                        x1="110"
                                        y1="110"
                                        :x2="vec.x"
                                        :y2="vec.y"
                                        :stroke="vec.color"
                                        stroke-width="1.75"
                                        stroke-opacity="0.82"
                                    />
                                    <circle
                                        :cx="vec.x"
                                        :cy="vec.y"
                                        r="3.4"
                                        :fill="vec.color"
                                    >
                                        <title>{{ vec.ch.rxPort }} · {{ vec.ch.gainDb }} dB ({{ vec.ch.gainDeltaDb >= 0 ? '+' : '' }}{{ vec.ch.gainDeltaDb }} dB) · {{ vec.ch.phaseOffsetDeg }}°</title>
                                    </circle>
                                </g>
                                <circle cx="110" cy="110" r="2.5" fill="#f5f2eb" />
                            </svg>

                            <!-- Slot Legend -->
                            <div class="flex flex-wrap items-center justify-center gap-3 text-[9.5px] font-mono">
                                <span class="inline-flex items-center gap-1" :style="{ color: GOLD }">● Slot A</span>
                                <span class="inline-flex items-center gap-1" :style="{ color: CYAN }">● Slot B</span>
                                <span class="inline-flex items-center gap-1" :style="{ color: GREEN }">● Slot C</span>
                                <span class="inline-flex items-center gap-1" :style="{ color: PURPLE }">● Slot D</span>
                            </div>
                        </div>

                        <!-- 8-Channel Calibration Table -->
                        <div class="recessed-well overflow-x-auto">
                            <table class="w-full text-[10.5px] font-mono tabular-nums">
                                <thead>
                                    <tr style="border-bottom: 1px solid oklch(1 0 0 / 8%)">
                                        <th class="text-left py-1.5 px-2 font-medium" :style="{ color: MUTED }">Port</th>
                                        <th class="text-right py-1.5 px-1.5 font-medium" :style="{ color: MUTED }">Gain</th>
                                        <th class="text-right py-1.5 px-1.5 font-medium" :style="{ color: MUTED }">&Delta;G</th>
                                        <th class="text-right py-1.5 px-1.5 font-medium" :style="{ color: MUTED }">Phase</th>
                                        <th class="text-right py-1.5 px-2 font-medium" :style="{ color: MUTED }">SNR</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr
                                        v-for="ch in state.lastCalAudit.channels"
                                        :key="ch.channel"
                                        style="border-bottom: 1px solid oklch(1 0 0 / 4%)"
                                    >
                                        <td class="py-1 px-2" :style="{ color: slotAccent(ch.slot) }">{{ ch.rxPort }}</td>
                                        <td class="py-1 px-1.5 text-right" :style="{ color: BRIGHT }">{{ ch.gainDb }}</td>
                                        <td class="py-1 px-1.5 text-right" :style="{ color: CYAN }">
                                            {{ ch.gainDeltaDb >= 0 ? '+' : '' }}{{ ch.gainDeltaDb }}
                                        </td>
                                        <td class="py-1 px-1.5 text-right" :style="{ color: GOLD }">{{ ch.phaseOffsetDeg }}&deg;</td>
                                        <td class="py-1 px-2 text-right" :style="{ color: GREEN }">{{ ch.snrDb }}</td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>

                        <p class="text-[10.5px] leading-relaxed" :style="{ color: MUTED }">
                            {{ state.lastCalAudit.summary }}
                        </p>

                        <!-- 1-Click Nemotron VL 120B Calibration Audit -->
                        <button
                            type="button"
                            class="w-full inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-[11px] font-bold uppercase tracking-wider"
                            :style="tintStyle(PURPLE, 16, 38)"
                            @click="emit('audit-cal-vl', state)"
                        >
                            <Sparkles class="w-3.5 h-3.5" />
                            Audit Cal with Nemotron VL (120B)
                        </button>
                    </div>
                    <div
                        v-else
                        class="recessed-well p-3.5 text-center text-[11px] font-mono space-y-1"
                        :style="{ color: MUTED }"
                    >
                        <Cpu class="w-4 h-4 mx-auto opacity-70" />
                        <div v-if="state.mode === 'hardware'">
                            Click Run Cal to measure live zero-RF RX gain &amp; phase vectors (P1.RF_EN = 0)
                        </div>
                        <div v-else>
                            PCIe hardware standby (0/4 /dev/usdr* detected). Seat xMASS board &amp; Re-scan to sweep live RX vectors.
                        </div>
                    </div>
                </section>
            </div>
        </div>
    </div>
    <section
        v-else
        class="glass-card gold-accent-top p-6 flex flex-wrap items-center justify-between gap-3"
        aria-label="xMASS initialization status"
    >
        <div class="flex items-center gap-2.5">
            <Layers class="w-5 h-5" :style="{ color: errorMsg ? RED : GOLD }" />
            <div>
                <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                    {{ errorMsg ? 'xMASS Control Service Unreachable' : 'Loading Wavelet xMASS 8×8 State...' }}
                </h2>
                <p class="text-xs font-mono mt-0.5" :style="{ color: errorMsg ? RED : MUTED }">
                    {{ errorMsg || 'Querying /api/v1/xmass/state...' }}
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
