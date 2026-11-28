<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    Activity,
    AlertTriangle,
    Check,
    CheckCircle2,
    Database,
    KeyRound,
    Pencil,
    Plus,
    Radio,
    RefreshCw,
    Search,
    Server,
    ShieldCheck,
    Sparkles,
    Trash2,
    Users,
    Wand2,
    X,
} from 'lucide-vue-next';
import {
    createCoreSubscriber,
    deleteCoreSubscriber,
    fetchCoreOverview,
    updateCoreSubscriber,
} from '@/services/coreOps';
import { isAuthFailureError } from '@/composables/useSessionResilience';
import type {
    CoreDaemonKey,
    CoreOverviewResponse,
    CoreSubscriberRecord,
    OsmoAuthAlgorithm,
    OsmoDaemonHealth,
} from '@/services/coreOps';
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
    (event: 'overview-change', overview: CoreOverviewResponse): void;
    (event: 'audit-core-vl', overview: CoreOverviewResponse): void;
    (event: 'auth-expired', reason: string): void;
    (event: 'poll-error', error: string | null): void;
}>();

const overview = ref<CoreOverviewResponse | null>(null);
const loading = ref(false);
const autoPoll = ref(true);
const stale = ref(false);
const errorMsg = ref<string | null>(null);
const noticeMsg = ref<string | null>(null);
const searchQuery = ref('');
const pendingDeleteImsi = ref<string | null>(null);
let pollInFlight = false;

// Provision / Edit SIM Form
const editingImsi = ref<string | null>(null);
const formImsi = ref('');
const formMsisdn = ref('');
const formAlgorithm = ref<OsmoAuthAlgorithm>('none');
const formKi = ref('');
const formOpc = ref('');
const submitting = ref(false);

let pollTimer: ReturnType<typeof setInterval> | undefined;

const DAEMON_ORDER: CoreDaemonKey[] = ['bsc', 'msc', 'hlr', 'mgw', 'stp'];

const AUTH_OPTIONS: Array<{ value: OsmoAuthAlgorithm; label: string; kind: 'open' | '2g' | '3g' }> = [
    { value: 'none', label: 'None · 2G Open-Auth / Spare SIM', kind: 'open' },
    { value: 'comp128v1', label: 'COMP128v1 · 2G SIM (Ki)', kind: '2g' },
    { value: 'comp128v2', label: 'COMP128v2 · 2G SIM (Ki)', kind: '2g' },
    { value: 'comp128v3', label: 'COMP128v3 · 2G SIM (Ki)', kind: '2g' },
    { value: 'xor-2g', label: 'XOR-2G · Lab Test (Ki)', kind: '2g' },
    { value: 'milenage', label: 'Milenage · 3G/USIM (K + OPc)', kind: '3g' },
    { value: 'tuak', label: 'TUAK · 3G/USIM (K + OPc)', kind: '3g' },
    { value: 'xor-3g', label: 'XOR-3G · Lab Test (K + OPc)', kind: '3g' },
];

const daemonList = computed<OsmoDaemonHealth[]>(() => {
    if (!overview.value) return [];
    return DAEMON_ORDER.map((key) => overview.value!.daemons[key]);
});

const needsKi = computed(() => formAlgorithm.value !== 'none');
const supportsOpc = computed(() =>
    formAlgorithm.value === 'milenage' || formAlgorithm.value === 'tuak' || formAlgorithm.value === 'xor-3g',
);

const filteredSubscribers = computed<CoreSubscriberRecord[]>(() => {
    const subs = overview.value?.subscribers ?? [];
    const q = searchQuery.value.trim().toLowerCase();
    if (!q) return subs;
    return subs.filter(
        (s) =>
            s.imsi.toLowerCase().includes(q) ||
            (s.msisdn ?? '').toLowerCase().includes(q) ||
            (s.algorithm ?? '').toLowerCase().includes(q) ||
            (s.imei ?? '').toLowerCase().includes(q),
    );
});

const hlrEndpoint = computed(() => {
    const hlr = overview.value?.daemons.hlr;
    return hlr ? `${hlr.host}:${hlr.vtyPort}` : 'VTY :4258';
});

const clusterColor = computed(() => {
    const ov = overview.value;
    if (!ov) return MUTED;
    if (ov.onlineCount === ov.totalCount) return GREEN;
    if (ov.onlineCount > 0) return AMBER;
    return RED;
});

function formatUptime(totalSec: number): string {
    if (!Number.isFinite(totalSec) || totalSec <= 0) return '—';
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = Math.floor(totalSec % 60);
    if (days > 0) return `${days}d ${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
}

function formatClock(iso?: string): string {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString([], { hour12: false });
}

function generateRandomHex128(): string {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
}

function generateTestImsi() {
    const existing = new Set((overview.value?.subscribers ?? []).map((s) => s.imsi));
    const mcc = overview.value?.plmn.mcc || '901';
    const mnc = overview.value?.plmn.mnc || '70';
    const prefix = `${mcc}${mnc}`;
    const padLen = Math.max(4, 15 - prefix.length);

    let seq = 1;
    while (seq < 9999) {
        const candidate = `${prefix}${String(seq).padStart(padLen, '0')}`;
        if (!existing.has(candidate)) {
            formImsi.value = candidate;
            if (!formMsisdn.value.trim()) {
                formMsisdn.value = String(1000 + seq);
            }
            return;
        }
        seq++;
    }
    const rnd = Math.floor(10000 + Math.random() * 89999);
    formImsi.value = `${prefix}${String(rnd).padStart(padLen, '0')}`;
}

function resetForm() {
    editingImsi.value = null;
    formImsi.value = '';
    formMsisdn.value = '';
    formAlgorithm.value = 'none';
    formKi.value = '';
    formOpc.value = '';
}

function startEditSubscriber(sub: CoreSubscriberRecord) {
    editingImsi.value = sub.imsi;
    formImsi.value = sub.imsi;
    formMsisdn.value = sub.msisdn ?? '';
    const matchOpt = AUTH_OPTIONS.find((opt) => opt.value === sub.algorithm.toLowerCase());
    formAlgorithm.value = matchOpt ? matchOpt.value : 'none';
    formKi.value = '';
    formOpc.value = '';
    errorMsg.value = null;
    noticeMsg.value = `Editing IMSI ${sub.imsi}. Leave Ki/OPc empty unless rotating keys, or pick None to clear auth.`;
}

async function refreshOverview(silent = false) {
    if (pollInFlight) return;
    pollInFlight = true;
    if (!silent) loading.value = true;
    try {
        const next = await fetchCoreOverview();
        overview.value = next;
        stale.value = false;
        emit('overview-change', next);
        emit('poll-error', null);
        if (!silent) errorMsg.value = null;
    } catch (err) {
        const msg = formatApiError(err);
        errorMsg.value = msg;
        if (overview.value) stale.value = true;
        emit('poll-error', msg);
        if (isAuthFailureError(err)) emit('auth-expired', msg);
    } finally {
        pollInFlight = false;
        if (!silent) loading.value = false;
    }
}

async function handleSubmitSubscriber() {
    if (submitting.value) return;
    errorMsg.value = null;
    noticeMsg.value = null;

    const imsi = formImsi.value.trim();
    if (!/^[0-9]{5,15}$/.test(imsi)) {
        errorMsg.value = 'IMSI must be 5 to 15 numeric digits (e.g. 901700000000001).';
        return;
    }

    const msisdn = formMsisdn.value.trim();
    if (msisdn && !/^(none|[0-9]{1,15})$/i.test(msisdn)) {
        errorMsg.value = 'MSISDN must be 1 to 15 digits (or "none").';
        return;
    }

    const ki = formKi.value.replace(/[\s:-]/g, '').toUpperCase();
    const opc = formOpc.value.replace(/[\s:-]/g, '').toUpperCase();
    if (needsKi.value && !editingImsi.value && !ki) {
        errorMsg.value = `Algorithm "${formAlgorithm.value}" requires a 32-hex Ki / K key (click Random 128-bit or enter SIM Ki).`;
        return;
    }
    if (needsKi.value && editingImsi.value && ki && ki.length < 16) {
        errorMsg.value = 'Ki / K must be at least 16 hex characters (32 hex for 128-bit).';
        return;
    }

    submitting.value = true;
    try {
        if (editingImsi.value) {
            const payload: Record<string, string> = {};
            if (msisdn) payload.msisdn = msisdn;
            if (formAlgorithm.value === 'none') {
                payload.algorithm = 'none';
            } else if (ki) {
                payload.algorithm = formAlgorithm.value;
                payload.ki = ki;
                if (supportsOpc.value && opc) payload.opc = opc;
            }
            const updated = await updateCoreSubscriber(editingImsi.value, payload);
            noticeMsg.value = `Updated HLR subscriber IMSI ${updated.imsi}${updated.msisdn ? ` (MSISDN ${updated.msisdn})` : ''}.`;
        } else {
            const payload: Record<string, string> = {
                imsi,
                algorithm: formAlgorithm.value,
            };
            if (msisdn) payload.msisdn = msisdn;
            if (needsKi.value && ki) {
                payload.ki = ki;
                if (supportsOpc.value && opc) payload.opc = opc;
            }
            const created = await createCoreSubscriber(payload);
            noticeMsg.value = `Provisioned SIM IMSI ${created.imsi}${created.msisdn ? ` · MSISDN ${created.msisdn}` : ''} in osmo-hlr.`;
        }
        resetForm();
        await refreshOverview(true);
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        submitting.value = false;
    }
}

async function handleDeleteSubscriber(imsi: string) {
    if (pendingDeleteImsi.value !== imsi) {
        pendingDeleteImsi.value = imsi;
        return;
    }
    errorMsg.value = null;
    noticeMsg.value = null;
    try {
        await deleteCoreSubscriber(imsi);
        pendingDeleteImsi.value = null;
        if (editingImsi.value === imsi) resetForm();
        noticeMsg.value = `Deleted subscriber IMSI ${imsi} from osmo-hlr.`;
        await refreshOverview(true);
    } catch (err) {
        errorMsg.value = formatApiError(err);
    }
}

function handleRunCoreVlAudit() {
    if (!overview.value) return;
    emit('audit-core-vl', overview.value);
}

function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
        if (autoPoll.value) {
            void refreshOverview(true);
        }
    }, 10000);
}

function stopPolling() {
    if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
    }
}

defineExpose({
    refreshOverview: () => refreshOverview(false),
});

onMounted(() => {
    void refreshOverview(false);
    startPolling();
});

onBeforeUnmount(() => {
    stopPolling();
});
</script>

<template>
    <div class="space-y-4">
        <!-- Top Cluster Telemetry & Action Strip -->
        <div class="glass-card gold-accent-top px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2.5 text-xs font-mono">
                <span class="status-pill font-mono" :style="tintStyle(clusterColor, 14, 32)">
                    <span
                        class="w-1.5 h-1.5 rounded-full mr-1.5 inline-block"
                        :style="{ background: clusterColor }"
                    />
                    {{ overview ? `${overview.onlineCount}/${overview.totalCount} DAEMONS ONLINE` : 'POLLING VTY...' }}
                </span>
                <span class="status-pill font-mono" :style="tintStyle(GOLD, 12, 26)">
                    PLMN {{ overview && overview.plmn.mcc && overview.plmn.mnc ? `${overview.plmn.mcc}-${overview.plmn.mnc}` : '—' }}
                </span>
                <span class="status-pill font-mono" :style="tintStyle(overview ? (overview.plmn.emergencyCallsAllowed ? RED : GREEN) : MUTED, 12, 26)">
                    <ShieldCheck class="w-3 h-3 mr-1 inline-block" />
                    {{ overview ? (overview.plmn.emergencyCallsAllowed ? 'RACH EMERG: 1' : 'RACH EMERG: 0') : 'RACH EMERG: —' }}
                </span>
                <span class="text-[11px] tabular-nums" :style="{ color: stale ? AMBER : MUTED }">
                    LAST VTY POLL: <strong :style="{ color: stale ? AMBER : SECONDARY_INK }">{{ formatClock(overview?.timestamp) }}</strong>
                    <span v-if="stale" class="ml-1.5 font-bold" :style="{ color: AMBER }">· STALE</span>
                </span>
            </div>

            <div class="flex flex-wrap items-center gap-2">
                <button
                    type="button"
                    class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                    :style="tintStyle(autoPoll ? CYAN : MUTED, 12, 26)"
                    @click="autoPoll = !autoPoll"
                >
                    <Activity class="w-3.5 h-3.5" />
                    AUTO 10S: {{ autoPoll ? 'ON' : 'OFF' }}
                </button>
                <button
                    type="button"
                    class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                    :style="tintStyle(GOLD, 12, 26)"
                    :disabled="loading"
                    @click="refreshOverview(false)"
                >
                    <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
                    Refresh VTY
                </button>
                <button
                    type="button"
                    class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold transition-all hover:brightness-110 disabled:opacity-50"
                    :style="tintStyle(PURPLE, 16, 36)"
                    :disabled="!overview"
                    @click="handleRunCoreVlAudit"
                >
                    <Sparkles class="w-3.5 h-3.5" />
                    1M Core + RF RCA (VL)
                </button>
            </div>
        </div>

        <!-- Inline Error / Success Feedback Banners -->
        <div
            v-if="errorMsg"
            class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-mono"
            role="alert"
            :style="tintStyle(RED, 14, 34)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <AlertTriangle class="w-4 h-4 shrink-0" />
                <span class="break-words">{{ errorMsg }}</span>
            </span>
            <div class="flex items-center gap-1.5 shrink-0">
                <button
                    type="button"
                    class="runtime-button px-2 py-0.5 rounded text-[10px] font-semibold"
                    @click="refreshOverview(false)"
                >
                    Retry
                </button>
                <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss core error" @click="errorMsg = null">
                    <X class="w-4 h-4" />
                </button>
            </div>
        </div>

        <div
            v-if="noticeMsg"
            class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-2 text-xs font-mono"
            :style="tintStyle(GREEN, 12, 30)"
        >
            <span class="flex items-center gap-2 min-w-0">
                <CheckCircle2 class="w-4 h-4 shrink-0" />
                <span class="truncate">{{ noticeMsg }}</span>
            </span>
            <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss core notice" @click="noticeMsg = null">
                <X class="w-4 h-4" />
            </button>
        </div>

        <!-- 5-Daemon Live VTY Health Row -->
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
            <div
                v-for="daemon in daemonList"
                :key="daemon.key"
                class="glass-card gold-accent-top p-4 flex flex-col justify-between gap-3"
            >
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <div class="flex items-center gap-2">
                            <span class="relative flex h-2 w-2 shrink-0">
                                <span
                                    v-if="daemon.online"
                                    class="animate-ping absolute inline-flex h-full w-full rounded-full opacity-60"
                                    :style="{ background: GREEN }"
                                />
                                <span
                                    class="relative inline-flex rounded-full h-2 w-2"
                                    :style="{ background: daemon.online ? GREEN : RED }"
                                />
                            </span>
                            <span class="text-xs font-mono font-bold truncate" :style="{ color: BRIGHT }">
                                {{ daemon.name }}
                            </span>
                        </div>
                        <p class="text-[10px] mt-0.5 truncate" :style="{ color: MUTED }">
                            {{ daemon.role }}
                        </p>
                    </div>
                    <span
                        class="text-[9.5px] font-mono font-semibold px-1.5 py-0.5 rounded tabular-nums shrink-0"
                        :style="tintStyle(daemon.online ? CYAN : RED, 10, 24)"
                    >
                        :{{ daemon.vtyPort }}
                    </span>
                </div>

                <div>
                    <div class="text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                        {{ daemon.summaryMetricLabel }}
                    </div>
                    <div
                        class="text-2xl font-bold font-mono tabular-nums tracking-tight mt-0.5"
                        :style="{ color: daemon.online ? (daemon.key === 'hlr' ? GOLD : BRIGHT) : RED }"
                    >
                        {{ daemon.summaryMetricValue }}
                    </div>
                </div>

                <div
                    class="pt-2 flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums"
                    style="border-top: 1px solid oklch(1 0 0 / 7%)"
                >
                    <span :style="{ color: MUTED }">
                        UP {{ formatUptime(daemon.uptimeSeconds) }}
                    </span>
                    <span
                        v-if="daemon.version"
                        class="truncate max-w-[115px]"
                        :style="{ color: SECONDARY_INK }"
                        :title="daemon.version"
                    >
                        {{ daemon.version }}
                    </span>
                    <span
                        v-else-if="daemon.error"
                        class="truncate max-w-[115px]"
                        :style="{ color: ORANGE }"
                        :title="daemon.error"
                    >
                        VTY unreachable
                    </span>
                </div>
            </div>
        </div>

        <!-- Main 12-Column Ops Workspace -->
        <div class="grid grid-cols-1 xl:grid-cols-12 gap-4">
            <!-- LEFT 7-COL: Live HLR Subscriber Registry & Provisioning -->
            <section class="xl:col-span-7 glass-card gold-accent-top p-5 flex flex-col gap-4">
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex items-center gap-2.5">
                        <div
                            class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                            :style="tintStyle(GOLD, 14, 30)"
                        >
                            <Users class="w-4 h-4" />
                        </div>
                        <div>
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                OsmoHLR Subscriber &amp; SIM Registry
                            </h2>
                            <p class="text-[11px]" :style="{ color: MUTED }">
                                Live VTY SQLite CRUD on <span class="font-mono">{{ hlrEndpoint }}</span> · Secrets pushed one-way (never echoed)
                            </p>
                        </div>
                    </div>

                    <div class="flex items-center gap-2">
                        <div class="relative">
                            <Search
                                class="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                                :style="{ color: MUTED }"
                            />
                            <input
                                v-model="searchQuery"
                                type="text"
                                placeholder="Filter IMSI / MSISDN..."
                                class="runtime-field pl-8 pr-2.5 py-1 text-xs font-mono w-44"
                            />
                        </div>
                        <span class="status-pill font-mono tabular-nums" :style="tintStyle(GOLD, 12, 26)">
                            {{ overview?.subscribers.length ?? 0 }} SIMS
                        </span>
                    </div>
                </div>

                <!-- Compact Obsidian Subscriber Table -->
                <div class="recessed-well overflow-x-auto">
                    <table class="w-full text-left border-collapse">
                        <thead>
                            <tr
                                class="text-[10px] font-semibold uppercase tracking-wider"
                                style="border-bottom: 1px solid oklch(1 0 0 / 8%); color: oklch(0.6 0.01 260)"
                            >
                                <th class="py-2.5 px-3">ID</th>
                                <th class="py-2.5 px-3">IMSI</th>
                                <th class="py-2.5 px-3">MSISDN</th>
                                <th class="py-2.5 px-3">Auth</th>
                                <th class="py-2.5 px-3">NAM</th>
                                <th class="py-2.5 px-3 text-right">Actions</th>
                            </tr>
                        </thead>
                        <tbody class="text-xs font-mono tabular-nums">
                            <tr v-if="filteredSubscribers.length === 0">
                                <td colspan="6" class="py-7 px-4 text-center">
                                    <div class="flex flex-col items-center gap-2">
                                        <Database class="w-5 h-5" :style="{ color: MUTED }" />
                                        <p class="text-xs font-sans" :style="{ color: SECONDARY_INK }">
                                            {{
                                                (overview?.subscribers.length ?? 0) === 0
                                                    ? 'No subscribers provisioned in osmo-hlr yet.'
                                                    : 'No subscribers match your filter.'
                                            }}
                                        </p>
                                        <p class="text-[11px] font-sans max-w-md" :style="{ color: MUTED }">
                                            Use the form below to provision a subscriber IMSI in <span class="font-mono">osmo-hlr</span> (Auth: <span class="font-mono">none</span> for open-auth 2G bench attach, or <span class="font-mono">comp128v1</span> / <span class="font-mono">milenage</span> for programmable SIM cards).
                                        </p>
                                        <button
                                            v-if="(overview?.subscribers.length ?? 0) === 0"
                                            type="button"
                                            class="mt-1 inline-flex items-center gap-1.5 px-3 py-1 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                                            :style="tintStyle(GOLD, 14, 30)"
                                            @click="generateTestImsi"
                                        >
                                            <Wand2 class="w-3.5 h-3.5" />
                                            Next Unused IMSI
                                        </button>
                                    </div>
                                </td>
                            </tr>

                            <tr
                                v-for="sub in filteredSubscribers"
                                :key="sub.imsi"
                                class="transition-colors hover:bg-white/[0.025]"
                                style="border-bottom: 1px solid oklch(1 0 0 / 5%)"
                            >
                                <td class="py-2.5 px-3" :style="{ color: MUTED }">
                                    {{ sub.id ?? '—' }}
                                </td>
                                <td class="py-2.5 px-3 font-semibold" :style="{ color: BRIGHT }">
                                    {{ sub.imsi }}
                                </td>
                                <td class="py-2.5 px-3" :style="{ color: sub.msisdn ? CYAN : MUTED }">
                                    {{ sub.msisdn ?? '—' }}
                                </td>
                                <td class="py-2.5 px-3">
                                    <span
                                        class="status-pill font-mono text-[10px]"
                                        :style="tintStyle(sub.algorithm === 'none' ? CYAN : GOLD, 12, 26)"
                                    >
                                        {{ sub.algorithm.toUpperCase() }}
                                    </span>
                                </td>
                                <td class="py-2.5 px-3 text-[11px]" :style="{ color: SECONDARY_INK }">
                                    {{ sub.nam ?? 'cs+ps' }}
                                </td>
                                <td class="py-2.5 px-3 text-right">
                                    <div class="inline-flex items-center gap-1.5">
                                        <button
                                            type="button"
                                            class="inline-flex items-center gap-1 px-2 py-1 rounded text-[10.5px] transition-colors hover:brightness-110"
                                            :style="tintStyle(GOLD, 10, 24)"
                                            title="Edit MSISDN or Auth"
                                            @click="startEditSubscriber(sub)"
                                        >
                                            <Pencil class="w-3 h-3" />
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            class="inline-flex items-center gap-1 px-2 py-1 rounded text-[10.5px] transition-colors hover:brightness-110"
                                            :style="tintStyle(RED, pendingDeleteImsi === sub.imsi ? 22 : 10, pendingDeleteImsi === sub.imsi ? 48 : 26)"
                                            :title="pendingDeleteImsi === sub.imsi ? 'Click again to confirm deletion' : 'Delete subscriber'"
                                            @click="handleDeleteSubscriber(sub.imsi)"
                                        >
                                            <Trash2 class="w-3 h-3" />
                                            {{ pendingDeleteImsi === sub.imsi ? 'Confirm?' : 'Del' }}
                                        </button>
                                        <button
                                            v-if="pendingDeleteImsi === sub.imsi"
                                            type="button"
                                            class="p-1 rounded text-[10px] hover:bg-white/10"
                                            :style="{ color: MUTED }"
                                            aria-label="Cancel subscriber deletion"
                                            @click="pendingDeleteImsi = null"
                                        >
                                            <X class="w-3 h-3" />
                                        </button>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                <!-- Provision / Update Test SIM Form -->
                <form
                    class="recessed-well p-4 space-y-3.5"
                    @submit.prevent="handleSubmitSubscriber"
                >
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <KeyRound class="w-4 h-4" :style="{ color: editingImsi ? CYAN : GOLD }" />
                            <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                {{ editingImsi ? `Update Subscriber · ${editingImsi}` : 'Provision HLR Subscriber / SIM' }}
                            </h3>
                        </div>
                        <div class="flex items-center gap-2">
                            <button
                                v-if="!editingImsi"
                                type="button"
                                class="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[10.5px] font-mono transition-colors hover:brightness-110"
                                :style="tintStyle(CYAN, 12, 26)"
                                @click="generateTestImsi"
                            >
                                <Wand2 class="w-3 h-3" />
                                Next Unused IMSI
                            </button>
                            <button
                                v-else
                                type="button"
                                class="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[10.5px] font-mono transition-colors hover:brightness-110"
                                :style="tintStyle(MUTED, 12, 26)"
                                @click="resetForm"
                            >
                                <X class="w-3 h-3" />
                                Cancel Edit
                            </button>
                        </div>
                    </div>

                    <div class="grid grid-cols-1 md:grid-cols-12 gap-3">
                        <div class="md:col-span-5 space-y-1">
                            <label class="block text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                                IMSI (5–15 digits)
                            </label>
                            <input
                                v-model="formImsi"
                                type="text"
                                inputmode="numeric"
                                maxlength="15"
                                :disabled="Boolean(editingImsi)"
                                placeholder="901700000000001"
                                class="runtime-field w-full px-3 py-1.5 text-xs font-mono tabular-nums disabled:opacity-60"
                            />
                        </div>

                        <div class="md:col-span-3 space-y-1">
                            <label class="block text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                                MSISDN (Extension)
                            </label>
                            <input
                                v-model="formMsisdn"
                                type="text"
                                inputmode="numeric"
                                maxlength="15"
                                placeholder="1001"
                                class="runtime-field w-full px-3 py-1.5 text-xs font-mono tabular-nums"
                            />
                        </div>

                        <div class="md:col-span-4 space-y-1">
                            <label class="block text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                                Auth Algorithm
                            </label>
                            <select
                                v-model="formAlgorithm"
                                class="runtime-field w-full px-2.5 py-1.5 text-xs font-mono"
                            >
                                <option
                                    v-for="opt in AUTH_OPTIONS"
                                    :key="opt.value"
                                    :value="opt.value"
                                >
                                    {{ opt.label }}
                                </option>
                            </select>
                        </div>
                    </div>

                    <!-- Conditional Ki / OPc Key Fields -->
                    <div
                        v-if="needsKi"
                        class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1"
                    >
                        <div class="space-y-1">
                            <div class="flex items-center justify-between gap-2">
                                <label class="text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                                    {{ supportsOpc ? 'K (32-hex 128-bit)' : 'Ki (32-hex 128-bit)' }}
                                </label>
                                <button
                                    type="button"
                                    class="text-[10px] font-mono hover:underline"
                                    :style="{ color: CYAN }"
                                    @click="formKi = generateRandomHex128()"
                                >
                                    Random 128-bit
                                </button>
                            </div>
                            <input
                                v-model="formKi"
                                type="text"
                                maxlength="64"
                                placeholder="00112233445566778899AABBCCDDEEFF"
                                class="runtime-field w-full px-3 py-1.5 text-xs font-mono uppercase tabular-nums"
                            />
                        </div>

                        <div v-if="supportsOpc" class="space-y-1">
                            <div class="flex items-center justify-between gap-2">
                                <label class="text-[10px] font-semibold uppercase tracking-wider" :style="{ color: MUTED }">
                                    OPc (32-hex, optional)
                                </label>
                                <button
                                    type="button"
                                    class="text-[10px] font-mono hover:underline"
                                    :style="{ color: CYAN }"
                                    @click="formOpc = generateRandomHex128()"
                                >
                                    Random 128-bit
                                </button>
                            </div>
                            <input
                                v-model="formOpc"
                                type="text"
                                maxlength="64"
                                placeholder="Optional 32-hex OPc"
                                class="runtime-field w-full px-3 py-1.5 text-xs font-mono uppercase tabular-nums"
                            />
                        </div>
                    </div>

                    <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <p class="text-[11px]" :style="{ color: MUTED }">
                            {{
                                needsKi
                                    ? 'Keys are written directly to osmo-hlr VTY and never echoed back over HTTP.'
                                    : 'Open-auth mode works with osmo-msc "authentication optional" for bench testing.'
                            }}
                        </p>
                        <button
                            type="submit"
                            class="runtime-button inline-flex items-center gap-1.5 rounded px-4 py-1.5 text-xs font-semibold"
                            :disabled="submitting || !overview?.daemons.hlr.online"
                        >
                            <Check v-if="editingImsi" class="w-3.5 h-3.5" />
                            <Plus v-else class="w-3.5 h-3.5" />
                            {{ submitting ? 'Writing VTY...' : editingImsi ? 'Update Subscriber' : 'Provision SIM' }}
                        </button>
                    </div>
                </form>
            </section>

            <!-- RIGHT 5-COL: Live osmo-bsc BTS Table, Network Profile & 1M Core RCA -->
            <div class="xl:col-span-5 space-y-4">
                <!-- Live osmo-bsc BTS Table -->
                <section class="glass-card gold-accent-top p-5 space-y-3.5">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <Radio class="w-4 h-4" :style="{ color: CYAN }" />
                            <div>
                                <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                    osmo-bsc Live BTS Table
                                </h2>
                                <p class="text-[11px]" :style="{ color: MUTED }">
                                    Abis IPA OML (:3002) &amp; RSL (:3003) site state
                                </p>
                            </div>
                        </div>
                        <span class="status-pill font-mono tabular-nums" :style="tintStyle(CYAN, 12, 26)">
                            {{ overview?.btsList.length ?? 0 }} CONFIGURED
                        </span>
                    </div>

                    <div class="recessed-well overflow-x-auto">
                        <table class="w-full text-left border-collapse">
                            <thead>
                                <tr
                                    class="text-[10px] font-semibold uppercase tracking-wider"
                                    style="border-bottom: 1px solid oklch(1 0 0 / 8%); color: oklch(0.6 0.01 260)"
                                >
                                    <th class="py-2 px-3">BTS</th>
                                    <th class="py-2 px-3">Band / ARFCN</th>
                                    <th class="py-2 px-3">Unit ID</th>
                                    <th class="py-2 px-3">OML</th>
                                </tr>
                            </thead>
                            <tbody class="text-xs font-mono tabular-nums">
                                <tr v-if="!overview || overview.btsList.length === 0">
                                    <td colspan="4" class="py-5 px-3 text-center text-[11px]" :style="{ color: MUTED }">
                                        No BTS slots reported by osmo-bsc yet.
                                    </td>
                                </tr>
                                <tr
                                    v-for="bts in overview?.btsList ?? []"
                                    :key="bts.id"
                                    style="border-bottom: 1px solid oklch(1 0 0 / 5%)"
                                >
                                    <td class="py-2.5 px-3">
                                        <div class="font-semibold" :style="{ color: BRIGHT }">BTS {{ bts.id }}</div>
                                        <div class="text-[10px]" :style="{ color: MUTED }">
                                            LAC {{ bts.lac ?? '—' }} · CI {{ bts.ci ?? '—' }}
                                        </div>
                                    </td>
                                    <td class="py-2.5 px-3">
                                        <div :style="{ color: GOLD }">{{ bts.band }}</div>
                                        <div class="text-[10px]" :style="{ color: MUTED }">
                                            ARFCN {{ bts.arfcn ?? '—' }} · {{ bts.trxCount }} TRX
                                        </div>
                                    </td>
                                    <td class="py-2.5 px-3" :style="{ color: SECONDARY_INK }">
                                        {{ bts.unitId }}
                                    </td>
                                    <td class="py-2.5 px-3">
                                        <span
                                            class="status-pill font-mono text-[10px]"
                                            :style="tintStyle(bts.connected ? GREEN : AMBER, 12, 28)"
                                        >
                                            {{ bts.connected ? 'OML UP' : bts.omlState.toUpperCase() }}
                                        </span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>

                    <div
                        v-if="overview?.btsList[0]"
                        class="rounded px-3 py-2 text-[10.5px] font-mono truncate"
                        :style="{ background: SD, border: '1px solid oklch(1 0 0 / 7%)', color: MUTED }"
                        :title="overview.btsList[0].nmState"
                    >
                        BTS 0 NM: <span :style="{ color: SECONDARY_INK }">{{ overview.btsList[0].nmState }}</span>
                    </div>
                </section>

                <!-- Network Profile, USSD & Live Core Counters -->
                <section class="glass-card gold-accent-top p-5 space-y-3.5">
                    <div class="flex items-center gap-2">
                        <Server class="w-4 h-4" :style="{ color: GOLD }" />
                        <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                            PLMN Profile, USSD &amp; Core Counters
                        </h2>
                    </div>

                    <div class="recessed-well p-3.5">
                        <dl class="runtime-evidence-facts">
                            <dt>PLMN Identity</dt>
                            <dd>
                                {{
                                    overview && overview.plmn.mcc && overview.plmn.mnc
                                        ? `MCC ${overview.plmn.mcc} / MNC ${overview.plmn.mnc}`
                                        : '—'
                                }}
                            </dd>
                            <dt>Air Encryption</dt>
                            <dd>{{ overview?.plmn.encryption || '—' }}</dd>
                            <dt>Emergency RACH</dt>
                            <dd :style="{ color: overview ? (overview.plmn.emergencyCallsAllowed ? RED : GREEN) : MUTED }">
                                {{ overview ? (overview.plmn.emergencyCallsAllowed ? 'ALLOWED (1)' : 'LOCKED OFF (0)') : '—' }}
                            </dd>
                            <dt>USSD Loopback</dt>
                            <dd>
                                {{
                                    overview?.ussdCodes.length
                                        ? overview.ussdCodes.map((u) => `${u.code} (${u.description})`).join(' · ')
                                        : '—'
                                }}
                            </dd>
                            <dt>MSC VLR / Calls</dt>
                            <dd>
                                {{ overview?.daemons.msc.metrics.vlrSubscribers ?? 0 }} VLR ·
                                {{ overview?.daemons.msc.metrics.activeCalls ?? 0 }} active
                            </dd>
                            <dt>MSC Rates</dt>
                            <dd>
                                LU {{ overview?.daemons.msc.metrics.luPerMinute ?? 0 }}/m ·
                                SMS {{ overview?.daemons.msc.metrics.smsPerMinute ?? 0 }}/m
                            </dd>
                            <dt>MGW Osmux</dt>
                            <dd>
                                {{ overview?.daemons.mgw.metrics.connectionCount ?? 0 }} /
                                {{ overview?.daemons.mgw.metrics.endpointCount ?? 0 }} endpoints
                            </dd>
                            <dt>STP SIGTRAN</dt>
                            <dd>{{ overview?.daemons.stp.metrics.rateCounterSum ?? 0 }} counter events</dd>
                        </dl>
                    </div>
                </section>

                <!-- 1M-Context Nemotron VL Core + RF RCA CTA -->
                <section
                    class="glass-card p-5 space-y-3"
                    style="border-top: 2px solid oklch(0.65 0.18 300 / 65%)"
                >
                    <div class="flex items-start justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <Sparkles class="w-4 h-4 shrink-0" :style="{ color: PURPLE }" />
                            <div>
                                <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                    1M-Context Core + RF Root-Cause Analysis
                                </h2>
                                <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                    Bundles all 5 Osmocom VTY states, BTS OML/NM health, HLR subscriber auth modes, recent osmo-bts-trx logs, and your live thermal waterfall frame for local Nemotron 3.5 Super VL 120B.
                                </p>
                            </div>
                        </div>
                    </div>
                    <button
                        type="button"
                        class="w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-md text-xs font-semibold transition-all hover:brightness-110 disabled:opacity-50"
                        :style="tintStyle(PURPLE, 18, 40)"
                        :disabled="!overview"
                        @click="handleRunCoreVlAudit"
                    >
                        <Sparkles class="w-4 h-4" />
                        Run 1M Core + RF RCA in Nemotron VL Copilot
                    </button>
                </section>
            </div>
        </div>
    </div>
</template>
