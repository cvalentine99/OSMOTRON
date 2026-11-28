<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    Activity,
    AlertTriangle,
    ArrowDown,
    ArrowUp,
    ArrowUpDown,
    Check,
    Copy,
    Download,
    FileCode2,
    Pause,
    Play,
    Radio,
    RefreshCw,
    Search,
    Sparkles,
    Trash2,
    X,
} from 'lucide-vue-next';
import { apiWsUrl } from '@websdr/frontend-core';
import { isAuthFailureError } from '@/composables/useSessionResilience';
import type { SignalingInspectionState } from '@/types/console';
import {
    clearSignalingEvents,
    downloadSignalingPcap,
    fetchSignalingEvents,
    fetchSignalingStatus,
} from '@/services/signaling';
import type {
    SignalingEvent,
    SignalingSeverity,
    SignalingStatusResponse,
} from '@/services/signaling';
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
    (event: 'summary-change', summary: { total: number; status: SignalingStatusResponse | null; recentEvents: SignalingEvent[] }): void;
    (event: 'audit-signaling-vl', payload: { status: SignalingStatusResponse | null; events: SignalingEvent[] }): void;
    (event: 'auth-expired', reason: string): void;
    (event: 'poll-error', error: string | null): void;
}>();

type FilterTab = 'all' | 'um' | 'rach' | 'paging' | 'mobility' | 'sms_ussd' | 'abis' | 'errors';

const FILTER_TABS: Array<{ id: FilterTab; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'um', label: 'Um / L3' },
    { id: 'rach', label: 'RACH' },
    { id: 'paging', label: 'Paging' },
    { id: 'mobility', label: 'MM / Auth' },
    { id: 'sms_ussd', label: 'SMS / USSD' },
    { id: 'abis', label: 'Abis OML/RSL' },
    { id: 'errors', label: 'Rejects / Err' },
];

const status = ref<SignalingStatusResponse | null>(null);
const events = ref<SignalingEvent[]>([]);
const selectedSeq = ref<number | null>(null);
const activeFilter = ref<FilterTab>('all');
const searchQuery = ref('');
const newestFirst = ref(false);
const paused = ref(false);
const wsConnected = ref(false);
const wsStale = ref(false);
const seqGapCount = ref(0);
const loading = ref(false);
const busyPcap = ref(false);
const errorMsg = ref<string | null>(null);
const noticeMsg = ref<string | null>(null);
const copiedHex = ref(false);

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let unmounted = false;

const isFiltered = computed(() => activeFilter.value !== 'all' || searchQuery.value.trim().length > 0);

const filteredEvents = computed<SignalingEvent[]>(() => {
    const cat = activeFilter.value;
    const q = searchQuery.value.trim().toLowerCase();

    const matched = events.value.filter((ev) => {
        if (cat !== 'all') {
            if (cat === 'errors') {
                if (ev.severity !== 'error' && ev.severity !== 'warn') return false;
            } else if (cat === 'um') {
                if (ev.gsmtapType !== 'UM') return false;
            } else if (ev.category !== cat) {
                return false;
            }
        }

        if (q) {
            const hay = [
                ev.channel,
                ev.protocol,
                ev.messageType,
                ev.summary,
                ev.imsi ?? '',
                ev.tmsi ?? '',
                ev.cause ?? '',
                String(ev.arfcn),
            ]
                .join(' ')
                .toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    return newestFirst.value ? [...matched].reverse() : matched;
});

const selectedEvent = computed<SignalingEvent | null>(() => {
    const list = filteredEvents.value;
    if (list.length === 0) return null;
    if (selectedSeq.value !== null) {
        const hit = list.find((e) => e.seq === selectedSeq.value);
        if (hit) return hit;
    }
    return newestFirst.value ? list[0]! : list[list.length - 1]!;
});

const isWiredAbis = computed(() => selectedEvent.value?.gsmtapType === 'ABIS');

const hexDumpLines = computed<Array<{ offset: string; isHeader: boolean; hex: string; ascii: string }>>(() => {
    const rawHex = selectedEvent.value?.payloadHex ?? '';
    if (!rawHex) return [];
    const bytes: number[] = [];
    for (let i = 0; i + 1 < rawHex.length; i += 2) {
        bytes.push(Number.parseInt(rawHex.slice(i, i + 2), 16));
    }
    const lines: Array<{ offset: string; isHeader: boolean; hex: string; ascii: string }> = [];
    for (let row = 0; row < bytes.length; row += 16) {
        const chunk = bytes.slice(row, row + 16);
        const offset = row.toString(16).padStart(4, '0').toUpperCase();
        const left = chunk
            .slice(0, 8)
            .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
            .join(' ');
        const right = chunk
            .slice(8)
            .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
            .join(' ');
        const hex = `${left.padEnd(23, ' ')}  ${right.padEnd(23, ' ')}`;
        const ascii = chunk.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');
        lines.push({ offset, isHeader: row === 0, hex, ascii });
    }
    return lines;
});

function severityColor(sev: SignalingSeverity): string {
    switch (sev) {
        case 'error':
            return RED;
        case 'warn':
            return ORANGE;
        case 'success':
            return GREEN;
        default:
            return CYAN;
    }
}

function formatTimeMs(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
}

function emitSummary() {
    emit('summary-change', {
        total: status.value?.stats.totalCaptured ?? events.value.length,
        status: status.value,
        recentEvents: events.value.slice(-60),
    });
}

async function loadSnapshot() {
    loading.value = true;
    errorMsg.value = null;
    try {
        const [st, evRes] = await Promise.all([
            fetchSignalingStatus(),
            fetchSignalingEvents({ limit: 500 }),
        ]);
        status.value = st;
        events.value = evRes.events;
        wsStale.value = false;
        emit('poll-error', null);
        emitSummary();
    } catch (err) {
        const msg = formatApiError(err);
        errorMsg.value = msg;
        emit('poll-error', msg);
        if (isAuthFailureError(err)) emit('auth-expired', msg);
    } finally {
        loading.value = false;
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
    const sock = new WebSocket(apiWsUrl('/wsdr/signaling'));
    ws = sock;

    sock.onopen = () => {
        if (ws !== sock) return;
        wsConnected.value = true;
        wsStale.value = false;
        void loadSnapshot();
    };

    sock.onmessage = (evt) => {
        if (ws !== sock) return;
        try {
            const msg = JSON.parse(String(evt.data));
            if (msg?.type === 'SIGNALING_CLEARED') {
                events.value = [];
                selectedSeq.value = null;
                seqGapCount.value = 0;
                if (status.value) {
                    status.value.stats = {
                        ...status.value.stats,
                        totalCaptured: 0,
                        bufferedCount: 0,
                        rachCount: 0,
                        pagingCount: 0,
                        mobilityCount: 0,
                        smsUssdCount: 0,
                        abisCount: 0,
                        rejectErrorCount: 0,
                        uniqueImsis: [],
                    };
                }
                emitSummary();
                return;
            }

            if (paused.value) return;

            if (msg?.type === 'SIGNALING_EVENT' && msg.event) {
                const ev = msg.event as SignalingEvent;
                const alreadyExists = events.value.some((existing) => existing.seq === ev.seq);
                if (alreadyExists) return;

                const lastEv = events.value[events.value.length - 1];
                if (lastEv && ev.seq > lastEv.seq + 1) {
                    seqGapCount.value += ev.seq - lastEv.seq - 1;
                }

                events.value = [...events.value.slice(-499), ev];
                if (status.value) {
                    status.value.stats.totalCaptured++;
                    status.value.stats.bufferedCount = Math.min(
                        status.value.stats.maxBufferSize,
                        status.value.stats.bufferedCount + 1,
                    );
                    if (ev.category === 'rach') status.value.stats.rachCount++;
                    else if (ev.category === 'paging') status.value.stats.pagingCount++;
                    else if (ev.category === 'mobility') status.value.stats.mobilityCount++;
                    else if (ev.category === 'sms_ussd') status.value.stats.smsUssdCount++;
                    else if (ev.category === 'abis') status.value.stats.abisCount++;
                    if (ev.severity === 'error' || ev.severity === 'warn') status.value.stats.rejectErrorCount++;
                    if (ev.imsi && !status.value.stats.uniqueImsis.includes(ev.imsi)) {
                        status.value.stats.uniqueImsis = [...status.value.stats.uniqueImsis.slice(-31), ev.imsi];
                    }
                }
                emitSummary();
            }
        } catch {
            // ignore malformed WS frames
        }
    };

    sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
        wsConnected.value = false;
        wsStale.value = events.value.length > 0;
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
        wsStale.value = events.value.length > 0;
    };
}

function handleTogglePause() {
    paused.value = !paused.value;
    if (!paused.value) {
        // Resync any frames & exact server stats accumulated while paused
        void loadSnapshot();
    }
}

async function handleClear() {
    errorMsg.value = null;
    noticeMsg.value = null;
    try {
        status.value = await clearSignalingEvents();
        events.value = [];
        selectedSeq.value = null;
        emitSummary();
    } catch (err) {
        errorMsg.value = formatApiError(err);
    }
}

async function handleExportPcap() {
    if (busyPcap.value) return;
    busyPcap.value = true;
    errorMsg.value = null;
    noticeMsg.value = null;
    try {
        const filename = await downloadSignalingPcap({
            category: activeFilter.value,
            search: searchQuery.value,
        });
        noticeMsg.value = `Exported Wireshark-ready GSMTAP PCAP: ${filename}`;
    } catch (err) {
        errorMsg.value = formatApiError(err);
    } finally {
        busyPcap.value = false;
    }
}

async function handleCopyHex() {
    if (!selectedEvent.value?.payloadHex) return;
    try {
        await navigator.clipboard?.writeText(selectedEvent.value.payloadHex);
        copiedHex.value = true;
        setTimeout(() => {
            copiedHex.value = false;
        }, 1600);
    } catch {
        // ignore clipboard permission error
    }
}

function handleRunSignalingVlAudit() {
    // Always pass chronological order to Nemotron VL for clean call-flow sequencing
    const chronological = newestFirst.value ? [...filteredEvents.value].reverse() : filteredEvents.value;
    emit('audit-signaling-vl', {
        status: status.value,
        events: chronological.slice(-60),
    });
}

function getInspectionState(): SignalingInspectionState {
    return {
        activeFilter: activeFilter.value,
        searchQuery: searchQuery.value,
        selectedSeq: selectedSeq.value,
        newestFirst: newestFirst.value,
    };
}

function restoreInspectionState(st?: SignalingInspectionState) {
    if (!st) return;
    if (FILTER_TABS.some((t) => t.id === st.activeFilter)) {
        activeFilter.value = st.activeFilter as FilterTab;
    }
    searchQuery.value = st.searchQuery ?? '';
    selectedSeq.value = st.selectedSeq ?? null;
    newestFirst.value = Boolean(st.newestFirst);
}

defineExpose({
    getInspectionState,
    restoreInspectionState,
    refreshSnapshot: loadSnapshot,
});

onMounted(async () => {
    unmounted = false;
    // Load initial snapshot first so apiFetch guarantees guest JWT cookie before WS handshake
    await loadSnapshot();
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
    <div class="space-y-4">
        <!-- Error & Notice Banners -->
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
                    @click="loadSnapshot"
                >
                    Retry
                </button>
                <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss signaling error" @click="errorMsg = null">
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
                <Check class="w-4 h-4 shrink-0" />
                <span class="truncate">{{ noticeMsg }}</span>
            </span>
            <button type="button" class="p-0.5 hover:bg-white/10 rounded" aria-label="Dismiss signaling notice" @click="noticeMsg = null">
                <X class="w-4 h-4" />
            </button>
        </div>

        <!-- 4-Column Protocol KPI Row -->
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <!-- KPI 1: GSMTAP UDP Listener -->
            <div class="glass-card gold-accent-top p-4 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                        GSMTAP UDP Tap
                    </span>
                    <span
                        class="status-pill font-mono text-[10px]"
                        :style="tintStyle(status?.listening ? GREEN : AMBER, 12, 28)"
                    >
                        {{ status?.listening ? `:${status.bindPort} LIVE` : 'STANDBY' }}
                    </span>
                </div>
                <div class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                    {{ status?.stats.totalCaptured ?? 0 }}
                    <span class="text-xs font-normal" :style="{ color: MUTED }">FRAMES</span>
                </div>
                <div class="text-[10.5px] font-mono tabular-nums flex items-center justify-between" :style="{ color: MUTED }">
                    <span>ABIS TAP: {{ status?.abisTapEnabled ? 'ENABLED' : 'OFF' }}</span>
                    <span>BUF {{ status?.stats.bufferedCount ?? 0 }}/{{ status?.stats.maxBufferSize ?? 1000 }}</span>
                </div>
            </div>

            <!-- KPI 2: RACH & Paging -->
            <div class="glass-card gold-accent-top p-4 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                        RACH &amp; Paging
                    </span>
                    <Radio class="w-4 h-4" :style="{ color: GOLD }" />
                </div>
                <div class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: GOLD }">
                    {{ status?.stats.rachCount ?? 0 }}
                    <span class="text-sm font-normal" :style="{ color: MUTED }">/ {{ status?.stats.pagingCount ?? 0 }}</span>
                </div>
                <div class="text-[10.5px] font-mono tabular-nums" :style="{ color: MUTED }">
                    RACH ACCESS · CCCH PAGING
                </div>
            </div>

            <!-- KPI 3: Mobility / LU / Auth -->
            <div class="glass-card gold-accent-top p-4 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                        Mobility &amp; IMSIs
                    </span>
                    <Activity class="w-4 h-4" :style="{ color: CYAN }" />
                </div>
                <div class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: CYAN }">
                    {{ status?.stats.mobilityCount ?? 0 }}
                    <span class="text-xs font-normal" :style="{ color: MUTED }">MM / AUTH</span>
                </div>
                <div class="text-[10.5px] font-mono tabular-nums" :style="{ color: MUTED }">
                    {{ status?.stats.uniqueImsis.length ?? 0 }} UNIQUE IMSI · {{ status?.stats.abisCount ?? 0 }} ABIS
                </div>
            </div>

            <!-- KPI 4: SMS / USSD & Rejects -->
            <div class="glass-card gold-accent-top p-4 flex flex-col justify-between gap-2">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-medium uppercase tracking-wider" :style="{ color: MUTED }">
                        SMS / USSD &amp; Faults
                    </span>
                    <span
                        class="status-pill font-mono text-[10px] tabular-nums"
                        :style="tintStyle((status?.stats.rejectErrorCount ?? 0) > 0 ? RED : GREEN, 12, 28)"
                    >
                        {{ status?.stats.rejectErrorCount ?? 0 }} ERR
                    </span>
                </div>
                <div class="text-2xl font-bold font-mono tabular-nums tracking-tight" :style="{ color: BRIGHT }">
                    {{ status?.stats.smsUssdCount ?? 0 }}
                    <span class="text-xs font-normal" :style="{ color: MUTED }">SMS / USSD</span>
                </div>
                <div class="text-[10.5px] font-mono tabular-nums" :style="{ color: wsStale ? AMBER : MUTED }">
                    WS {{ wsConnected ? 'STREAMING' : (wsStale ? 'STALE (RECONNECTING)' : 'DISCONNECTED') }}
                    <span v-if="seqGapCount > 0" :style="{ color: ORANGE }"> · {{ seqGapCount }} SEQ GAPS</span>
                </div>
            </div>
        </div>

        <!-- Control & Filter Toolbar -->
        <div class="glass-card gold-accent-top px-4 py-3 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2.5">
                <!-- Category Filter Pills -->
                <div class="flex flex-wrap items-center gap-1.5">
                    <button
                        v-for="tab in FILTER_TABS"
                        :key="tab.id"
                        type="button"
                        class="px-2.5 py-1 rounded text-[11px] font-mono transition-all"
                        :style="
                            activeFilter === tab.id
                                ? tintStyle(tab.id === 'errors' ? RED : GOLD, 16, 36)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: MUTED }
                        "
                        @click="activeFilter = tab.id"
                    >
                        {{ tab.label }}
                    </button>
                </div>

                <!-- Right Controls -->
                <div class="flex flex-wrap items-center gap-2">
                    <div class="relative">
                        <Search
                            class="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                            :style="{ color: MUTED }"
                        />
                        <input
                            data-testid="signaling-search-input"
                            v-model="searchQuery"
                            type="text"
                            aria-label="Filter signaling events"
                            placeholder="Filter IMSI, message, ARFCN..."
                            class="runtime-field pl-8 pr-2.5 py-1 text-xs font-mono w-48"
                        />
                    </div>

                    <button
                        type="button"
                        class="inline-flex items-center gap-1 px-2 py-1.5 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                        :style="tintStyle(newestFirst ? CYAN : MUTED, 12, 24)"
                        :title="newestFirst ? 'Showing newest frames at top' : 'Showing chronological order'"
                        @click="newestFirst = !newestFirst"
                    >
                        <ArrowUpDown class="w-3.5 h-3.5" />
                        {{ newestFirst ? 'NEWEST' : 'CHRONO' }}
                    </button>

                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                        :style="tintStyle(paused ? AMBER : GREEN, 12, 26)"
                        @click="handleTogglePause"
                    >
                        <Play v-if="paused" class="w-3.5 h-3.5" />
                        <Pause v-else class="w-3.5 h-3.5" />
                        {{ paused ? 'PAUSED' : 'LIVE' }}
                    </button>

                    <button
                        type="button"
                        class="inline-flex items-center gap-1 px-2 py-1.5 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                        :style="tintStyle(MUTED, 12, 24)"
                        :disabled="loading"
                        title="Refresh buffer"
                        aria-label="Refresh signaling buffer"
                        @click="loadSnapshot"
                    >
                        <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
                    </button>

                    <button
                        type="button"
                        class="inline-flex items-center gap-1 px-2 py-1.5 rounded text-[11px] font-mono transition-colors hover:brightness-110"
                        :style="tintStyle(RED, 10, 24)"
                        title="Clear signaling buffer"
                        aria-label="Clear signaling buffer"
                        @click="handleClear"
                    >
                        <Trash2 class="w-3.5 h-3.5" />
                    </button>

                    <button
                        type="button"
                        class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-[11px] font-semibold"
                        :disabled="busyPcap || filteredEvents.length === 0"
                        :title="isFiltered ? 'Export currently filtered frames to Wireshark .pcap' : 'Export full buffer to Wireshark .pcap'"
                        @click="handleExportPcap"
                    >
                        <Download class="w-3.5 h-3.5" />
                        {{ isFiltered ? 'Export Filtered .PCAP' : 'Export .PCAP' }}
                    </button>

                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold transition-all hover:brightness-110 disabled:opacity-50"
                        :style="tintStyle(PURPLE, 16, 36)"
                        :disabled="filteredEvents.length === 0"
                        @click="handleRunSignalingVlAudit"
                    >
                        <Sparkles class="w-3.5 h-3.5" />
                        Call Flow RCA (VL)
                    </button>
                </div>
            </div>
        </div>

        <!-- 12-Col Master / Detail Packet Analyzer -->
        <div class="grid grid-cols-1 xl:grid-cols-12 gap-4">
            <!-- LEFT 8-COL: Live Protocol Trace Table -->
            <section class="xl:col-span-8 glass-card gold-accent-top p-4 flex flex-col gap-3">
                <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                        <FileCode2 class="w-4 h-4" :style="{ color: GOLD }" />
                        <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                            Live GSMTAP &amp; Abis Signaling Timeline
                        </h2>
                    </div>
                    <span class="status-pill font-mono tabular-nums" :style="tintStyle(CYAN, 10, 24)">
                        {{ filteredEvents.length }} SHOWN
                    </span>
                </div>

                <div class="recessed-well overflow-auto" style="max-height: 540px">
                    <table class="w-full text-left border-collapse">
                        <thead class="sticky top-0 z-10" :style="{ background: SD }">
                            <tr
                                class="text-[10px] font-semibold uppercase tracking-wider"
                                style="border-bottom: 1px solid oklch(1 0 0 / 8%); color: oklch(0.6 0.01 260)"
                            >
                                <th class="py-2 px-2.5">#</th>
                                <th class="py-2 px-2.5">Time</th>
                                <th class="py-2 px-2.5">Dir</th>
                                <th class="py-2 px-2.5">Channel</th>
                                <th class="py-2 px-2.5">Protocol</th>
                                <th class="py-2 px-2.5">Summary</th>
                                <th class="py-2 px-2.5 text-right">RF / Plane</th>
                            </tr>
                        </thead>
                        <tbody class="text-[11.5px] font-mono tabular-nums">
                            <tr v-if="filteredEvents.length === 0">
                                <td colspan="7" class="py-10 px-4 text-center">
                                    <div class="flex flex-col items-center gap-2.5">
                                        <Radio class="w-5 h-5" :style="{ color: MUTED }" />
                                        <p class="text-xs font-sans" :style="{ color: SECONDARY_INK }">
                                            {{
                                                events.length > 0
                                                    ? 'No captured frames match the active filter.'
                                                    : `Listening on UDP ${status?.bindHost ?? '127.0.0.1'}:${status?.bindPort ?? 4729} & Abis OML/RSL tap.`
                                            }}
                                        </p>
                                        <p class="text-[11px] font-sans max-w-md" :style="{ color: MUTED }">
                                            Start the Wavelet uSDR BTS or point Osmocom GSMTAP output to UDP <span class="font-mono">:{{ status?.bindPort ?? 4729 }}</span> to capture live Abis OML/RSL &amp; Um traffic for Wireshark <span class="font-mono">.pcap</span> export and Nemotron VL call-flow triage.
                                        </p>
                                    </div>
                                </td>
                            </tr>

                            <tr
                                v-for="ev in filteredEvents"
                                :key="ev.seq"
                                class="cursor-pointer transition-colors"
                                :style="
                                    selectedEvent?.seq === ev.seq
                                        ? { background: 'oklch(0.769 0.108 85.805 / 12%)', borderBottom: '1px solid oklch(0.769 0.108 85.805 / 22%)' }
                                        : { borderBottom: '1px solid oklch(1 0 0 / 5%)' }
                                "
                                @click="selectedSeq = ev.seq"
                            >
                                <td class="py-2 px-2.5" :style="{ color: MUTED }">{{ ev.seq }}</td>
                                <td class="py-2 px-2.5 whitespace-nowrap" :style="{ color: SECONDARY_INK }">
                                    {{ formatTimeMs(ev.timestamp) }}
                                </td>
                                <td class="py-2 px-2.5 whitespace-nowrap">
                                    <span
                                        class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9.5px] font-bold"
                                        :style="tintStyle(ev.direction === 'UL' ? CYAN : GOLD, 12, 28)"
                                    >
                                        <ArrowUp v-if="ev.direction === 'UL'" class="w-2.5 h-2.5" />
                                        <ArrowDown v-else class="w-2.5 h-2.5" />
                                        {{ ev.direction }}
                                    </span>
                                </td>
                                <td class="py-2 px-2.5 whitespace-nowrap" :style="{ color: BRIGHT }">
                                    {{ ev.channel }}
                                </td>
                                <td class="py-2 px-2.5 whitespace-nowrap">
                                    <span
                                        class="status-pill font-mono text-[9.5px]"
                                        :style="tintStyle(severityColor(ev.severity), 12, 26)"
                                    >
                                        {{ ev.protocol }}
                                    </span>
                                </td>
                                <td class="py-2 px-2.5 max-w-[320px] truncate" :style="{ color: BRIGHT }" :title="ev.summary">
                                    {{ ev.summary }}
                                </td>
                                <td class="py-2 px-2.5 text-right whitespace-nowrap" :style="{ color: MUTED }">
                                    {{ ev.gsmtapType === 'ABIS' ? 'ABIS/IP' : `${ev.arfcn} / TS${ev.timeslot}` }}
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </section>

            <!-- RIGHT 4-COL: Packet Inspector & Hex/ASCII Dump -->
            <div class="xl:col-span-4 space-y-4">
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex items-center justify-between gap-2">
                        <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Frame Inspector
                        </h3>
                        <span
                            v-if="selectedEvent"
                            class="status-pill font-mono text-[10px]"
                            :style="tintStyle(selectedEvent.source === 'abis-tap' ? CYAN : GREEN, 12, 26)"
                        >
                            {{ selectedEvent.source.toUpperCase() }}
                        </span>
                    </div>

                    <div v-if="selectedEvent" class="recessed-well p-3.5">
                        <dl class="runtime-evidence-facts">
                            <dt>Message</dt>
                            <dd :style="{ color: GOLD }">{{ selectedEvent.messageType }}</dd>
                            <dt>Protocol / Ch</dt>
                            <dd>{{ selectedEvent.protocol }} · {{ selectedEvent.channel }}</dd>
                            <dt>Direction</dt>
                            <dd>{{ selectedEvent.direction === 'UL' ? 'Uplink (MS/BTS -> Core)' : 'Downlink (Core/BTS -> MS)' }}</dd>
                            <template v-if="isWiredAbis">
                                <dt>Transport</dt>
                                <dd>Abis/IP IPA Tap (GSMTAP v2 ABIS)</dd>
                                <dt>Signal / SNR</dt>
                                <dd>N/A (Wired IP Plane)</dd>
                            </template>
                            <template v-else>
                                <dt>ARFCN / TS</dt>
                                <dd>ARFCN {{ selectedEvent.arfcn }} · TS {{ selectedEvent.timeslot }} (sub {{ selectedEvent.subSlot }})</dd>
                                <dt>Frame Number</dt>
                                <dd>{{ selectedEvent.frameNumber }}</dd>
                                <dt>Signal / SNR</dt>
                                <dd>{{ selectedEvent.signalDbm }} dBm · {{ selectedEvent.snrDb }} dB</dd>
                            </template>
                            <template v-if="selectedEvent.imsi">
                                <dt>IMSI</dt>
                                <dd :style="{ color: CYAN }">{{ selectedEvent.imsi }}</dd>
                            </template>
                            <template v-if="selectedEvent.tmsi">
                                <dt>TMSI</dt>
                                <dd :style="{ color: CYAN }">{{ selectedEvent.tmsi }}</dd>
                            </template>
                            <template v-if="selectedEvent.cause">
                                <dt>Reject Cause</dt>
                                <dd :style="{ color: RED }">{{ selectedEvent.cause }}</dd>
                            </template>
                            <dt>Raw Length</dt>
                            <dd>{{ selectedEvent.lengthBytes }} bytes (GSMTAP v2)</dd>
                        </dl>
                    </div>
                    <div v-else class="recessed-well p-6 text-center text-xs font-mono" :style="{ color: MUTED }">
                        Select a frame to inspect GSMTAP &amp; L3 fields.
                    </div>
                </section>

                <!-- Hex + ASCII Dump -->
                <section class="glass-card gold-accent-top p-4 space-y-2.5">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                            <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                                Raw GSMTAP Hex / ASCII
                            </h3>
                            <span
                                v-if="selectedEvent"
                                class="text-[9.5px] font-mono px-1.5 py-0.5 rounded"
                                :style="tintStyle(GOLD, 10, 22)"
                            >
                                {{ selectedEvent.lengthBytes > 512 ? '0000 = HDR · FIRST 512B' : '0000 = 16B HDR' }}
                            </span>
                        </div>
                        <button
                            v-if="selectedEvent"
                            type="button"
                            class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono transition-colors hover:brightness-110"
                            :style="tintStyle(copiedHex ? GREEN : CYAN, 12, 26)"
                            @click="handleCopyHex"
                        >
                            <Check v-if="copiedHex" class="w-3 h-3" />
                            <Copy v-else class="w-3 h-3" />
                            {{ copiedHex ? 'Copied' : 'Copy Hex' }}
                        </button>
                    </div>

                    <div
                        class="recessed-well p-3 font-mono text-[10.5px] leading-relaxed overflow-x-auto tabular-nums"
                        style="max-height: 220px"
                    >
                        <div v-if="hexDumpLines.length === 0" :style="{ color: MUTED }">
                            No raw bytes selected.
                        </div>
                        <div
                            v-for="row in hexDumpLines"
                            :key="row.offset"
                            class="whitespace-pre flex gap-3"
                        >
                            <span :style="{ color: row.isHeader ? GOLD : MUTED }">{{ row.offset }}</span>
                            <span :style="{ color: row.isHeader ? GOLD : CYAN }">{{ row.hex }}</span>
                            <span :style="{ color: SECONDARY_INK }">|{{ row.ascii }}|</span>
                        </div>
                    </div>
                </section>
            </div>
        </div>
    </div>
</template>
