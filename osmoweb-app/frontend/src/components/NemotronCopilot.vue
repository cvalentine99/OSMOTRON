<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
    AlertTriangle,
    ArrowLeft,
    Brain,
    Camera,
    Check,
    CheckCircle2,
    Cpu,
    Loader2,
    RefreshCw,
    Send,
    Settings2,
    ShieldCheck,
    Sparkles,
    X,
    Zap,
} from 'lucide-vue-next';
import {
    analyzeRfWithAi,
    fetchAiStatus,
} from '@/services/aiCopilot';
import type {
    AiAnalysisResult,
    AiPresetMode,
    AiRecommendedAction,
    AiSeverity,
    AiStatusResult,
} from '@/services/aiCopilot';
import { formatClockTime, formatFreqMhz, formatSampleRate, redactSensitiveText } from '@/lib/telemetryFormat';
import type {
    CopilotActionExecutionRequest,
    CopilotActionOutcome,
    EvidenceAttachment,
    OperatorSourceKey,
    ReturnNavigationContext,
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
    formatApiError,
    tintStyle,
} from '@/lib/obsidian';

const STORAGE_KEY_URL = 'osmoweb:ai-api-url';
const STORAGE_KEY_MODEL = 'osmoweb:ai-model';

const props = defineProps<{
    rxGain: number;
    txGain: number;
    activeSourceKey: OperatorSourceKey;
    activeSourceLabel: string;
    activeSessionId: string | null;
    activeSourceRxOnly: boolean;
    returnContext: ReturnNavigationContext | null;
    stagedEvidence: EvidenceAttachment | null;
    captureEvidence: () => EvidenceAttachment;
    executeAction: (req: CopilotActionExecutionRequest) => Promise<CopilotActionOutcome>;
}>();

const emit = defineEmits<{
    (event: 'status-change', status: AiStatusResult | null): void;
    (event: 'return-to-origin'): void;
    (event: 'analyzing-change', active: boolean): void;
}>();

interface InvestigationRecord {
    id: string;
    timestamp: string;
    preset: AiPresetMode;
    prompt: string;
    originSourceKey: OperatorSourceKey;
    originSourceLabel: string;
    originSessionId: string | null;
    originRxOnly: boolean;
    evidence: EvidenceAttachment;
    result: AiAnalysisResult;
    actionOutcomes: Record<string, CopilotActionOutcome>;
}

const apiUrlOverride = ref(globalThis.localStorage?.getItem(STORAGE_KEY_URL) ?? '');
const modelOverride = ref(globalThis.localStorage?.getItem(STORAGE_KEY_MODEL) ?? '');
const showConfig = ref(false);
const status = ref<AiStatusResult | null>(null);
const statusLoading = ref(false);

const selectedPreset = ref<AiPresetMode>('rf-health');
const deepThinking = ref(false);
const customPrompt = ref('');
const attachSnapshot = ref(true);
const localStagedEvidence = ref<EvidenceAttachment | null>(props.stagedEvidence ?? null);
const analyzing = ref(false);
const analyzeElapsedSec = ref(0);
let elapsedTimer: ReturnType<typeof setInterval> | undefined;
const analyzeError = ref<string | null>(null);
const actionBanner = ref<CopilotActionOutcome | null>(null);
const records = ref<InvestigationRecord[]>([]);
const activeRecordId = ref<string | null>(null);

watch(
    () => props.stagedEvidence,
    (next) => {
        // Accept newly pushed staged evidence only when explicitly updated from parent
        if (next && (!localStagedEvidence.value || next.id !== localStagedEvidence.value.id)) {
            localStagedEvidence.value = next;
            attachSnapshot.value = Boolean(next.imageDataUrl);
        }
    },
);

watch(analyzing, (v) => emit('analyzing-change', v));

const activeRecord = computed(() =>
    records.value.find((r) => r.id === activeRecordId.value) ?? records.value[0] ?? null,
);

const visibleEvidence = computed<EvidenceAttachment | null>(
    () => localStagedEvidence.value ?? activeRecord.value?.evidence ?? null,
);

const returnButtonLabel = computed(() => {
    if (props.returnContext) {
        return `Return to ${props.returnContext.workspaceLabel}`;
    }
    return 'Return to Overview';
});

const presets: Array<{ id: AiPresetMode; label: string; desc: string }> = [
    { id: 'rf-health', label: 'RF & Gain Audit', desc: 'Triage carrier, SNR, clipping & link health' },
    { id: 'gain-tuning', label: 'Gain Staging', desc: 'Recommend clamped RX/TX gain adjustments' },
    { id: 'spur-check', label: 'Spur & LO Check', desc: 'Inspect DC spike, IMD3 & adjacent spurs' },
    { id: 'session-rca', label: '1M Session RCA', desc: 'Correlate logs, counters & waterfall' },
];

function severityColor(sev: AiSeverity): string {
    switch (sev) {
        case 'critical': return RED;
        case 'high': return ORANGE;
        case 'medium': return AMBER;
        case 'nominal': return GREEN;
        default: return CYAN;
    }
}

function outcomeColor(statusVal: CopilotActionOutcome['status']): string {
    switch (statusVal) {
        case 'verified': return GREEN;
        case 'acknowledged': return CYAN;
        case 'readback_mismatch': return AMBER;
        case 'rejected': return RED;
        case 'timed_out': return ORANGE;
        case 'pending': return PURPLE;
        default: return MUTED;
    }
}

function outcomeLabel(statusVal: CopilotActionOutcome['status']): string {
    switch (statusVal) {
        case 'verified': return 'VERIFIED BY READBACK';
        case 'acknowledged': return 'ACKNOWLEDGED · UNVERIFIED';
        case 'readback_mismatch': return 'READBACK MISMATCH';
        case 'rejected': return 'REJECTED';
        case 'timed_out': return 'TIMED OUT · AMBIGUOUS';
        case 'pending': return 'PENDING...';
        case 'dismissed': return 'DISMISSED';
        default: return 'AWAITING APPROVAL';
    }
}

function actionBlockerForRecord(record: InvestigationRecord, action: AiRecommendedAction): string | null {
    if (record.originSourceKey !== props.activeSourceKey || record.originSessionId !== props.activeSessionId) {
        return `Session/source changed (${record.originSourceLabel} → ${props.activeSourceLabel}) — recommendation locked to originating session`;
    }
    if (action.kind === 'set_tx_gain' && (record.originRxOnly || props.activeSourceRxOnly)) {
        return 'Blocked: Passive RX source is strictly RX-only';
    }
    return null;
}

async function checkEndpointStatus() {
    statusLoading.value = true;
    try {
        status.value = await fetchAiStatus({
            apiUrl: apiUrlOverride.value || undefined,
            model: modelOverride.value || undefined,
        });
    } catch (err) {
        status.value = {
            configured: false,
            reachable: false,
            apiUrl: apiUrlOverride.value || '',
            model: modelOverride.value || '',
            availableModels: [],
            error: err instanceof Error ? err.message : String(err),
        };
    } finally {
        statusLoading.value = false;
        emit('status-change', status.value);
    }
}

function saveConfig() {
    try {
        if (apiUrlOverride.value.trim()) {
            globalThis.localStorage?.setItem(STORAGE_KEY_URL, apiUrlOverride.value.trim());
        } else {
            globalThis.localStorage?.removeItem(STORAGE_KEY_URL);
        }
        if (modelOverride.value.trim()) {
            globalThis.localStorage?.setItem(STORAGE_KEY_MODEL, modelOverride.value.trim());
        } else {
            globalThis.localStorage?.removeItem(STORAGE_KEY_MODEL);
        }
    } catch {
        // ignore storage errors
    }
    void checkEndpointStatus();
}

function stageNewEvidence(evidenceOverride?: EvidenceAttachment) {
    const frozen = evidenceOverride ?? props.captureEvidence();
    localStagedEvidence.value = frozen;
    attachSnapshot.value = Boolean(frozen.imageDataUrl);
    return frozen;
}

async function runAnalysis(opts?: { evidenceOverride?: EvidenceAttachment; presetOverride?: AiPresetMode }) {
    if (analyzing.value) return;
    analyzing.value = true;
    analyzeError.value = null;
    actionBanner.value = null;
    analyzeElapsedSec.value = 0;
    const t0 = Date.now();
    if (elapsedTimer !== undefined) clearInterval(elapsedTimer);
    elapsedTimer = setInterval(() => {
        analyzeElapsedSec.value = (Date.now() - t0) / 1000;
    }, 100);

    const preset = opts?.presetOverride ?? selectedPreset.value;
    // Always bind to an immutable frozen EvidenceAttachment captured BEFORE network dispatch
    const frozenEvidence = opts?.evidenceOverride
        ? opts.evidenceOverride
        : (localStagedEvidence.value ?? stageNewEvidence());
    localStagedEvidence.value = frozenEvidence;

    const imageToSend = attachSnapshot.value ? (frozenEvidence.imageDataUrl ?? undefined) : undefined;
    const rawPromptText = customPrompt.value.trim();
    const promptRedactionReport = {
        redactedFields: [...frozenEvidence.redactionReport.redactedFields],
        strippedRawPayloads: frozenEvidence.redactionReport.strippedRawPayloads,
        redactedCount: frozenEvidence.redactionReport.redactedCount,
    };
    const promptText = rawPromptText
        ? redactSensitiveText(rawPromptText, promptRedactionReport, 'prompt')
        : '';

    // Scoped history: include only prior records from the SAME source & session, redacted before transit
    const history = records.value
        .filter((r) => r.originSourceKey === frozenEvidence.originSourceKey && r.originSessionId === frozenEvidence.originSessionId)
        .slice(0, 4)
        .reverse()
        .flatMap((rec, idx) => [
            { role: 'user' as const, content: redactSensitiveText(`[${rec.preset}] ${rec.prompt}`, promptRedactionReport, `history[${idx * 2}]`) },
            { role: 'assistant' as const, content: redactSensitiveText(JSON.stringify(rec.result.triage), promptRedactionReport, `history[${idx * 2 + 1}]`) },
        ]);

    if (promptRedactionReport.redactedCount !== frozenEvidence.redactionReport.redactedCount) {
        localStagedEvidence.value = {
            ...frozenEvidence,
            redactionReport: promptRedactionReport,
        };
    }

    try {
        const result = await analyzeRfWithAi({
            apiUrl: apiUrlOverride.value.trim() || undefined,
            model: modelOverride.value.trim() || undefined,
            preset: promptText ? 'custom' : preset,
            prompt: promptText || undefined,
            deepThinking: deepThinking.value,
            waterfallImageBase64: imageToSend,
            telemetry: frozenEvidence.telemetry,
            history,
        });

        const actionOutcomes: Record<string, CopilotActionOutcome> = {};
        for (const act of result.recommendedActions) {
            actionOutcomes[act.id] = {
                status: 'idle',
                message: 'Awaiting explicit operator approval',
                timestampMs: Date.now(),
            };
        }

        const record: InvestigationRecord = {
            id: `inv-${Date.now()}`,
            timestamp: new Date().toLocaleTimeString(),
            preset: promptText ? 'custom' : preset,
            prompt: promptText || presets.find((p) => p.id === preset)?.label || preset,
            originSourceKey: frozenEvidence.originSourceKey,
            originSourceLabel: frozenEvidence.originSourceLabel,
            originSessionId: frozenEvidence.originSessionId,
            originRxOnly: frozenEvidence.originRxOnly,
            evidence: frozenEvidence,
            result,
            actionOutcomes,
        };

        records.value = [record, ...records.value].slice(0, 8);
        activeRecordId.value = record.id;
        customPrompt.value = '';
    } catch (err) {
        analyzeError.value = formatApiError(err);
    } finally {
        analyzing.value = false;
        if (elapsedTimer !== undefined) {
            clearInterval(elapsedTimer);
            elapsedTimer = undefined;
        }
    }
}

async function approveAction(record: InvestigationRecord, action: AiRecommendedAction) {
    const blocker = actionBlockerForRecord(record, action);
    if (blocker) {
        const rejected: CopilotActionOutcome = {
            status: 'rejected',
            message: blocker,
            timestampMs: Date.now(),
        };
        record.actionOutcomes[action.id] = rejected;
        actionBanner.value = rejected;
        return;
    }

    const current = record.actionOutcomes[action.id];
    if (current?.status === 'pending') return;

    record.actionOutcomes[action.id] = {
        status: 'pending',
        message: 'Executing authorized change and awaiting readback...',
        timestampMs: Date.now(),
    };

    const outcome = await props.executeAction({
        recordId: record.id,
        action,
        originSourceKey: record.originSourceKey,
        originSessionId: record.originSessionId,
    });
    record.actionOutcomes[action.id] = outcome;
    actionBanner.value = outcome;
}

function dismissAction(record: InvestigationRecord, action: AiRecommendedAction) {
    record.actionOutcomes[action.id] = {
        status: 'dismissed',
        message: 'Dismissed by operator',
        timestampMs: Date.now(),
    };
}

defineExpose({
    triggerSnapAnalysis(evidence: EvidenceAttachment) {
        if (analyzing.value) return;
        stageNewEvidence(evidence);
        void runAnalysis({ evidenceOverride: evidence, presetOverride: 'rf-health' });
    },
    triggerCustomAnalysis(promptText: string, evidence?: EvidenceAttachment) {
        if (analyzing.value) return;
        customPrompt.value = promptText;
        const frozen = evidence ? stageNewEvidence(evidence) : stageNewEvidence();
        void runAnalysis({ evidenceOverride: frozen, presetOverride: 'custom' });
    },
});

onMounted(() => {
    void checkEndpointStatus();
});

onBeforeUnmount(() => {
    if (elapsedTimer !== undefined) {
        clearInterval(elapsedTimer);
        elapsedTimer = undefined;
    }
});
</script>

<template>
    <div data-testid="copilot-root" class="space-y-4">
        <!-- Connection, Context Return & Endpoint Bar -->
        <section class="glass-card gold-accent-top p-5 space-y-4" aria-label="Local Nemotron VL Copilot configuration">
            <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-3">
                    <div
                        class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                        :style="tintStyle(PURPLE, 14, 32)"
                    >
                        <Sparkles class="w-5 h-5" />
                    </div>
                    <div>
                        <div class="flex items-center gap-2 flex-wrap">
                            <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                Nemotron 3.5 Super VL · Local RF Analyst
                            </h2>
                            <span
                                class="status-pill font-mono"
                                :style="tintStyle(status?.reachable ? GREEN : AMBER, 12, 28)"
                            >
                                <span
                                    class="w-1.5 h-1.5 rounded-full"
                                    :style="{ background: status?.reachable ? GREEN : AMBER }"
                                />
                                {{ status?.reachable ? 'ENDPOINT ONLINE' : 'ENDPOINT STANDBY' }}
                            </span>
                            <span class="status-pill font-mono" :style="tintStyle(PURPLE, 12, 26)">
                                ADVISORY ONLY · HUMAN APPROVAL
                            </span>
                        </div>
                        <p class="text-[11px] font-mono mt-0.5" :style="{ color: MUTED }">
                            {{ status?.apiUrl || apiUrlOverride || 'Probing backend AI endpoint...' }}
                            <template v-if="status?.model || modelOverride">
                                · <span :style="{ color: CYAN }">{{ status?.model || modelOverride }}</span>
                            </template>
                            <template v-if="returnContext">
                                · Origin: <strong :style="{ color: GOLD }">{{ returnContext.workspaceLabel }} / {{ returnContext.sourceLabel }}</strong>
                            </template>
                        </p>
                    </div>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                    <button
                        data-testid="copilot-return-btn"
                        type="button"
                        class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-mono font-semibold transition-colors"
                        :style="tintStyle(GOLD, 12, 28)"
                        @click="emit('return-to-origin')"
                    >
                        <ArrowLeft class="w-3.5 h-3.5" />
                        {{ returnButtonLabel }}
                    </button>
                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[11px] font-mono font-semibold transition-colors"
                        :style="{ background: SD, border: '1px solid oklch(1 0 0 / 10%)', color: SECONDARY_INK }"
                        :disabled="statusLoading"
                        @click="checkEndpointStatus"
                    >
                        <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': statusLoading }" />
                        Probe
                    </button>
                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-[11px] font-mono font-semibold transition-colors"
                        :style="showConfig
                            ? tintStyle(GOLD, 12, 28)
                            : { background: SD, border: '1px solid oklch(1 0 0 / 10%)', color: SECONDARY_INK }"
                        @click="showConfig = !showConfig"
                    >
                        <Settings2 class="w-3.5 h-3.5" />
                        Endpoint
                    </button>
                </div>
            </div>

            <!-- Collapsible Local Endpoint Override Form -->
            <div v-if="showConfig" class="recessed-well p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                <div class="md:col-span-5 space-y-1">
                    <label for="ai-api-url-input" class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                        OpenAI-Compatible Base URL (Loopback / LAN)
                    </label>
                    <input
                        id="ai-api-url-input"
                        v-model="apiUrlOverride"
                        type="text"
                        placeholder="http://127.0.0.1:8000/v1"
                        class="runtime-field w-full rounded px-2.5 py-1.5 text-xs font-mono"
                    />
                </div>
                <div class="md:col-span-5 space-y-1">
                    <label for="ai-model-id-input" class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: MUTED }">
                        Model ID (leave blank to auto-detect from /models)
                    </label>
                    <input
                        id="ai-model-id-input"
                        v-model="modelOverride"
                        type="text"
                        list="available-ai-models"
                        placeholder="nemotron-3.5-super-vl-120b"
                        class="runtime-field w-full rounded px-2.5 py-1.5 text-xs font-mono"
                    />
                    <datalist id="available-ai-models">
                        <option v-for="m in (status?.availableModels ?? [])" :key="m" :value="m" />
                    </datalist>
                </div>
                <div class="md:col-span-2">
                    <button
                        type="button"
                        class="runtime-button w-full inline-flex items-center justify-center gap-1.5 rounded px-3 py-1.5 text-[11px] font-semibold"
                        @click="saveConfig"
                    >
                        <Check class="w-3.5 h-3.5" />
                        Save &amp; Test
                    </button>
                </div>
                <div
                    v-if="status && !status.reachable && status.error"
                    class="md:col-span-12 text-[11px] font-mono"
                    :style="{ color: AMBER }"
                >
                    Probe note: {{ status.error }} — point Endpoint URL at your running local vLLM / llama.cpp / SGLang / Ollama `/v1` server.
                </div>
            </div>

            <!-- Preset Selector + Prompt Input + Snapshot Controls -->
            <div class="space-y-3">
                <div class="grid grid-cols-2 lg:grid-cols-4 gap-2">
                    <button
                        v-for="p in presets"
                        :key="p.id"
                        type="button"
                        class="text-left rounded-md px-3 py-2 transition-colors"
                        :style="selectedPreset === p.id
                            ? tintStyle(PURPLE, 14, 34)
                            : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: SECONDARY_INK }"
                        @click="selectedPreset = p.id"
                    >
                        <div class="text-xs font-semibold" :style="{ color: selectedPreset === p.id ? PURPLE : BRIGHT }">
                            {{ p.label }}
                        </div>
                        <div class="text-[10px] mt-0.5 leading-snug" :style="{ color: MUTED }">
                            {{ p.desc }}
                        </div>
                    </button>
                </div>

                <div class="flex flex-col sm:flex-row gap-2.5">
                    <input
                        v-model="customPrompt"
                        type="text"
                        aria-label="Custom RF analysis question"
                        placeholder="Optional custom RF / cellular question (or leave blank to run selected preset)..."
                        class="runtime-field flex-1 rounded px-3 py-2 text-xs font-mono"
                        @keydown.enter="runAnalysis()"
                    />
                    <button
                        type="button"
                        class="inline-flex items-center justify-center gap-1.5 rounded px-3 py-2 text-[11px] font-mono font-semibold shrink-0"
                        :style="{ background: SD, border: '1px solid oklch(1 0 0 / 10%)', color: SECONDARY_INK }"
                        @click="stageNewEvidence()"
                    >
                        <Camera class="w-3.5 h-3.5" />
                        Capture Current Frame
                    </button>
                    <button
                        type="button"
                        class="inline-flex items-center justify-center gap-2 rounded px-4 py-2 text-xs font-bold uppercase tracking-wider shrink-0 transition-colors"
                        :style="tintStyle(PURPLE, 18, 42)"
                        :disabled="analyzing"
                        @click="runAnalysis()"
                    >
                        <Loader2 v-if="analyzing" class="w-3.5 h-3.5 animate-spin" />
                        <Send v-else class="w-3.5 h-3.5" />
                        {{ analyzing ? 'Analyzing...' : 'Run VL Analysis' }}
                    </button>
                </div>

                <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <div class="flex flex-wrap items-center gap-3">
                        <label class="inline-flex items-center gap-2 select-none" :style="{ color: SECONDARY_INK }">
                            <input
                                v-model="attachSnapshot"
                                type="checkbox"
                                class="h-3.5 w-3.5 rounded accent-purple-400"
                            />
                            <span>Attach frozen Spectrum + Waterfall PNG</span>
                        </label>
                        <div
                            class="inline-flex rounded p-0.5"
                            :style="{ background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
                        >
                            <button
                                type="button"
                                class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-semibold transition-colors"
                                :style="!deepThinking ? tintStyle(CYAN, 14, 30) : { color: MUTED }"
                                title="Fast structured JSON mode"
                                @click="deepThinking = false"
                            >
                                <Zap class="w-3 h-3" />
                                Fast VL
                            </button>
                            <button
                                type="button"
                                class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-semibold transition-colors"
                                :style="deepThinking ? tintStyle(PURPLE, 14, 32) : { color: MUTED }"
                                title="Extended chain-of-thought reasoning"
                                @click="deepThinking = true"
                            >
                                <Brain class="w-3 h-3" />
                                Deep Think
                            </button>
                        </div>
                    </div>
                    <span class="font-mono text-[10px]" :style="{ color: GREEN }">
                        <ShieldCheck class="w-3 h-3 inline mr-1" />
                        Redacted identifiers · Clamped gains · Verified readback
                    </span>
                </div>
            </div>

            <!-- Live Analysis Progress Strip -->
            <div
                v-if="analyzing"
                class="rounded-md px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs font-mono"
                :style="tintStyle(PURPLE, 12, 30)"
            >
                <div class="flex items-center gap-2.5">
                    <Loader2 class="w-4 h-4 animate-spin shrink-0" />
                    <span>
                        Running {{ deepThinking ? 'Deep Think' : 'Fast VL' }} multimodal analysis on
                        <strong>{{ status?.model || 'Nemotron 3.5 Super VL' }}</strong> (evidence frozen at capture)...
                    </span>
                </div>
                <span class="tabular-nums font-bold" :style="{ color: GOLD }">
                    {{ analyzeElapsedSec.toFixed(1) }}s
                </span>
            </div>

            <!-- Action Outcome Banner -->
            <div
                v-if="actionBanner"
                class="rounded-md px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs font-mono"
                :style="tintStyle(outcomeColor(actionBanner.status), 12, 30)"
            >
                <span class="flex items-center gap-2">
                    <CheckCircle2 class="w-4 h-4 shrink-0" />
                    <span><strong>{{ outcomeLabel(actionBanner.status) }}:</strong> {{ actionBanner.message }}</span>
                </span>
                <div class="flex items-center gap-2 shrink-0">
                    <button
                        type="button"
                        class="underline text-[11px]"
                        :style="{ color: BRIGHT }"
                        @click="emit('return-to-origin')"
                    >
                        {{ returnButtonLabel }}
                    </button>
                    <button type="button" class="p-0.5" aria-label="Dismiss action notice" @click="actionBanner = null">
                        <X class="w-3.5 h-3.5" />
                    </button>
                </div>
            </div>

            <!-- Full Error Banner (evidence stays accessible below!) -->
            <div
                v-if="analyzeError"
                class="rounded-md px-3.5 py-2.5 flex items-start justify-between gap-2 text-xs font-mono"
                role="alert"
                :style="tintStyle(RED, 12, 30)"
            >
                <span class="flex items-start gap-2 min-w-0">
                    <AlertTriangle class="w-4 h-4 shrink-0 mt-0.5" />
                    <span class="break-words">{{ analyzeError }}</span>
                </span>
                <button type="button" class="p-0.5 shrink-0" aria-label="Dismiss AI analysis error" @click="analyzeError = null">
                    <X class="w-3.5 h-3.5" />
                </button>
            </div>
        </section>

        <!-- Structured Triage -> Correlation -> Hypothesis Investigation Panel -->
        <div v-if="activeRecord" class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <!-- Left 8-Col -->
            <div class="lg:col-span-8 space-y-4">
                <section class="glass-card gold-accent-top p-5 space-y-4">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2 flex-wrap">
                            <span
                                class="status-pill font-mono"
                                :style="tintStyle(severityColor(activeRecord.result.severity), 14, 32)"
                            >
                                {{ activeRecord.result.severity }}
                            </span>
                            <span class="text-xs font-semibold" :style="{ color: BRIGHT }">
                                {{ activeRecord.prompt }}
                            </span>
                        </div>
                        <div class="flex items-center gap-2 text-[10px] font-mono tabular-nums" :style="{ color: MUTED }">
                            <span>{{ activeRecord.timestamp }}</span>
                            <span>·</span>
                            <span :style="{ color: PURPLE }">{{ activeRecord.result.model }}</span>
                            <span>·</span>
                            <span :style="{ color: CYAN }">{{ activeRecord.result.latencyMs }} ms</span>
                        </div>
                    </div>

                    <div class="recessed-well p-3.5 space-y-2">
                        <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: GOLD }">
                            Stage 01 · Triage Assessment
                        </div>
                        <p class="text-xs leading-relaxed" :style="{ color: BRIGHT }">
                            {{ activeRecord.result.triage.summary }}
                        </p>
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1 text-[11px]">
                            <div class="rounded p-2.5" style="background: oklch(0.08 0.005 260); border-left: 3px solid oklch(0.75 0.15 195)">
                                <div class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: CYAN }">
                                    RF Signal Quality
                                </div>
                                <div class="mt-1 leading-relaxed" :style="{ color: SECONDARY_INK }">
                                    {{ activeRecord.result.triage.rfSignalQuality }}
                                </div>
                            </div>
                            <div class="rounded p-2.5" style="background: oklch(0.08 0.005 260); border-left: 3px solid oklch(0.769 0.108 85.805)">
                                <div class="text-[9.5px] uppercase tracking-wider font-semibold" :style="{ color: GOLD }">
                                    Transport &amp; Link Health
                                </div>
                                <div class="mt-1 leading-relaxed" :style="{ color: SECONDARY_INK }">
                                    {{ activeRecord.result.triage.transportHealth }}
                                </div>
                            </div>
                        </div>
                    </div>

                    <div v-if="activeRecord.result.visualFindings.length > 0" class="space-y-2">
                        <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: CYAN }">
                            Stage 02 · Multimodal Visual Findings
                        </div>
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <div
                                v-for="(vf, idx) in activeRecord.result.visualFindings"
                                :key="idx"
                                class="recessed-well p-3 space-y-1"
                            >
                                <div class="flex items-center justify-between gap-2">
                                    <span class="status-pill font-mono" :style="tintStyle(severityColor(vf.severity), 12, 28)">
                                        {{ vf.type.replace('_', ' ') }}
                                    </span>
                                    <span v-if="vf.freqOffsetKhz !== null" class="text-[10px] font-mono tabular-nums" :style="{ color: GOLD }">
                                        {{ vf.freqOffsetKhz >= 0 ? '+' : '' }}{{ vf.freqOffsetKhz }} kHz
                                    </span>
                                </div>
                                <p class="text-[11px] leading-relaxed" :style="{ color: SECONDARY_INK }">
                                    {{ vf.evidence }}
                                </p>
                            </div>
                        </div>
                    </div>

                    <div v-if="activeRecord.result.correlations.length > 0" class="space-y-1.5">
                        <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: GOLD }">
                            Cross-Layer Correlations
                        </div>
                        <ul class="space-y-1 text-[11px]" :style="{ color: SECONDARY_INK }">
                            <li
                                v-for="(corr, idx) in activeRecord.result.correlations"
                                :key="idx"
                                class="recessed-well px-3 py-2 font-mono text-[11px]"
                            >
                                {{ corr }}
                            </li>
                        </ul>
                    </div>

                    <div v-if="activeRecord.result.hypotheses.length > 0" class="space-y-2">
                        <div class="text-[10px] font-semibold uppercase tracking-widest" :style="{ color: PURPLE }">
                            Stage 03 · Ranked Hypotheses
                        </div>
                        <div
                            v-for="(hyp, idx) in activeRecord.result.hypotheses"
                            :key="idx"
                            class="rounded-md p-3.5 space-y-1.5"
                            :style="{
                                background: SD,
                                border: '1px solid oklch(1 0 0 / 8%)',
                                borderLeft: `3px solid ${PURPLE}`,
                            }"
                        >
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-xs font-semibold" :style="{ color: BRIGHT }">
                                    {{ hyp.title }}
                                </span>
                                <span class="status-pill font-mono tabular-nums" :style="tintStyle(PURPLE, 12, 28)">
                                    {{ Math.round(hyp.confidence * 100) }}% CONF
                                </span>
                            </div>
                            <p class="text-[11px] leading-relaxed" :style="{ color: SECONDARY_INK }">
                                {{ hyp.reasoning }}
                            </p>
                            <div v-if="hyp.citations.length > 0" class="flex flex-wrap gap-1.5 pt-1">
                                <span
                                    v-for="(cite, cIdx) in hyp.citations"
                                    :key="cIdx"
                                    class="px-2 py-0.5 rounded text-[10px] font-mono"
                                    :style="tintStyle(CYAN, 10, 22)"
                                >
                                    {{ cite }}
                                </span>
                            </div>
                        </div>
                    </div>

                    <details
                        v-if="activeRecord.result.reasoningTrace"
                        class="recessed-well overflow-hidden"
                    >
                        <summary
                            class="px-3 py-2 text-[10.5px] font-mono font-semibold uppercase tracking-wider cursor-pointer select-none"
                            :style="{ color: PURPLE }"
                        >
                            Model Reasoning Trace (Deep Think)
                        </summary>
                        <pre
                            class="px-3 pb-3 pt-1 text-[11px] font-mono whitespace-pre-wrap overflow-x-auto max-h-64 overflow-y-auto"
                            :style="{ color: MUTED }"
                        >{{ activeRecord.result.reasoningTrace }}</pre>
                    </details>

                    <pre
                        v-if="activeRecord.result.rawFallbackText"
                        class="recessed-well p-3 text-[11px] font-mono whitespace-pre-wrap overflow-x-auto"
                        :style="{ color: SECONDARY_INK }"
                    >{{ activeRecord.result.rawFallbackText }}</pre>
                </section>
            </div>

            <!-- Right 4-Col: Actions + Frozen Evidence Provenance + History -->
            <div class="lg:col-span-4 space-y-4">
                <section class="glass-card gold-accent-top p-4 space-y-3">
                    <div class="flex items-center justify-between">
                        <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Proposed Actions
                        </h3>
                        <span class="status-pill font-mono" :style="tintStyle(GOLD, 10, 25)">
                            APPROVAL REQUIRED
                        </span>
                    </div>

                    <div v-if="activeRecord.result.recommendedActions.length === 0" class="recessed-well p-3 text-[11px] font-mono" :style="{ color: MUTED }">
                        No parameter mutations proposed.
                    </div>

                    <div
                        v-for="act in activeRecord.result.recommendedActions"
                        :key="act.id"
                        class="recessed-well p-3 space-y-2"
                    >
                        <div class="flex items-start justify-between gap-2">
                            <span class="text-xs font-semibold" :style="{ color: BRIGHT }">
                                {{ act.label }}
                            </span>
                            <span
                                v-if="act.kind === 'set_rx_gain'"
                                class="text-[10px] font-mono font-bold whitespace-nowrap"
                                :style="{ color: CYAN }"
                            >
                                {{ props.rxGain }} &rarr; {{ act.params?.rxGainDb }} dB
                            </span>
                            <span
                                v-else-if="act.kind === 'set_tx_gain'"
                                class="text-[10px] font-mono font-bold whitespace-nowrap"
                                :style="{ color: GOLD }"
                            >
                                {{ props.txGain }} &rarr; {{ act.params?.txGainDb }} dB
                            </span>
                        </div>
                        <p class="text-[11px] leading-relaxed" :style="{ color: MUTED }">
                            {{ act.rationale }}
                        </p>

                        <div
                            v-if="act.kind === 'set_rx_gain' || act.kind === 'set_tx_gain'"
                            class="space-y-1.5 pt-1"
                        >
                            <div
                                v-if="actionBlockerForRecord(activeRecord, act)"
                                class="text-[10px] font-mono"
                                :style="{ color: AMBER }"
                            >
                                {{ actionBlockerForRecord(activeRecord, act) }}
                            </div>

                            <div
                                v-if="!activeRecord.actionOutcomes[act.id] || activeRecord.actionOutcomes[act.id]?.status === 'idle'"
                                class="flex items-center gap-2"
                            >
                                <button
                                    :data-testid="`approve-action-${act.id}`"
                                    type="button"
                                    class="runtime-button flex-1 inline-flex items-center justify-center gap-1.5 rounded px-2.5 py-1 text-[10.5px] font-semibold"
                                    :disabled="Boolean(actionBlockerForRecord(activeRecord, act))"
                                    @click="approveAction(activeRecord, act)"
                                >
                                    <CheckCircle2 class="w-3.5 h-3.5" />
                                    Approve &amp; Apply
                                </button>
                                <button
                                    :data-testid="`dismiss-action-${act.id}`"
                                    type="button"
                                    class="px-2.5 py-1 rounded text-[10.5px] font-mono"
                                    :style="{ background: 'oklch(0.1 0.005 260)', border: '1px solid oklch(1 0 0 / 10%)', color: MUTED }"
                                    @click="dismissAction(activeRecord, act)"
                                >
                                    Dismiss
                                </button>
                            </div>

                            <div v-else class="space-y-1">
                                <span
                                    class="status-pill font-mono"
                                    :style="tintStyle(outcomeColor(activeRecord.actionOutcomes[act.id]!.status), 12, 28)"
                                >
                                    {{ outcomeLabel(activeRecord.actionOutcomes[act.id]!.status) }}
                                </span>
                                <div class="text-[10px] font-mono" :style="{ color: SECONDARY_INK }">
                                    {{ activeRecord.actionOutcomes[act.id]!.message }}
                                </div>
                            </div>
                        </div>
                    </div>
                </section>

                <!-- Immutable Captured Evidence Card -->
                <section class="glass-card gold-accent-top p-4 space-y-2.5">
                    <div class="flex items-center justify-between gap-2">
                        <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                            Captured Evidence (Frozen)
                        </h3>
                        <span class="status-pill font-mono" :style="tintStyle(CYAN, 10, 25)">
                            {{ activeRecord.evidence.displayStatusAtCapture.toUpperCase() }}
                        </span>
                    </div>
                    <img
                        v-if="activeRecord.evidence.imageDataUrl"
                        data-testid="copilot-evidence-img"
                        :src="activeRecord.evidence.imageDataUrl"
                        alt="Captured spectrum and waterfall frame sent to Nemotron VL"
                        class="w-full rounded border"
                        style="border-color: oklch(1 0 0 / 10%)"
                    />
                    <dl class="runtime-evidence-facts">
                        <dt>Origin Source</dt>
                        <dd>{{ activeRecord.evidence.originSourceLabel }} ({{ activeRecord.evidence.originDeviceIdentity || 'Unavailable' }})</dd>
                        <dt>Center / Rate</dt>
                        <dd>
                            {{ activeRecord.evidence.capturedFrame
                                ? `${formatFreqMhz(activeRecord.evidence.capturedFrame.centerFreqHz)} · ${formatSampleRate(activeRecord.evidence.capturedFrame.sampleRateHz)}`
                                : 'No spectrum frame' }}
                        </dd>
                        <dt>Direction / Acq</dt>
                        <dd>
                            {{ activeRecord.evidence.capturedFrame
                                ? `${activeRecord.evidence.capturedFrame.direction} · Acq ${formatClockTime(activeRecord.evidence.capturedFrame.acquisitionTimestampMs)} · Rx ${formatClockTime(activeRecord.evidence.capturedFrame.uiReceiptTimestampMs)}`
                                : `Captured ${formatClockTime(activeRecord.evidence.capturedAtMs)}` }}
                        </dd>
                        <dt>Redaction</dt>
                        <dd>
                            {{ activeRecord.evidence.redactionReport.redactedCount }} redacted / {{ activeRecord.evidence.redactionReport.strippedRawPayloads }} raw payload stripped
                        </dd>
                    </dl>
                </section>

                <!-- Session History -->
                <section v-if="records.length > 1" class="glass-card gold-accent-top p-4 space-y-2">
                    <h3 class="text-xs font-semibold uppercase tracking-wider" :style="{ color: BRIGHT }">
                        Session Investigations ({{ records.length }})
                    </h3>
                    <div class="space-y-1.5">
                        <button
                            v-for="rec in records"
                            :key="rec.id"
                            type="button"
                            class="w-full text-left rounded px-2.5 py-2 text-[11px] flex items-center justify-between gap-2 transition-colors"
                            :style="activeRecord.id === rec.id
                                ? tintStyle(PURPLE, 12, 28)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 6%)', color: SECONDARY_INK }"
                            @click="activeRecordId = rec.id"
                        >
                            <span class="truncate font-medium">{{ rec.prompt }}</span>
                            <span class="font-mono text-[9.5px] shrink-0" :style="{ color: MUTED }">{{ rec.originSourceLabel }}</span>
                        </button>
                    </div>
                </section>
            </div>
        </div>

        <!-- Staged Evidence Preview (remains accessible even when AI endpoint fails!) -->
        <section v-else class="glass-card gold-accent-top p-5">
            <div class="grid grid-cols-1 md:grid-cols-12 gap-5 items-start">
                <div class="md:col-span-7 space-y-2.5">
                    <div class="flex items-center gap-2 text-xs font-mono" :style="{ color: PURPLE }">
                        <Cpu class="w-4 h-4" />
                        <span>IMMUTABLE CAPTURED EVIDENCE CONTEXT</span>
                    </div>
                    <p class="text-xs leading-relaxed" :style="{ color: SECONDARY_INK }">
                        Select a preset or ask a question above to analyze the frozen spectrum snapshot and redacted telemetry with local
                        <strong :style="{ color: BRIGHT }">Nemotron 3.5 Super VL</strong>. If the AI endpoint is offline or unreachable, your captured evidence and provenance stay preserved here and you can return directly to your originating workspace.
                    </p>
                    <dl v-if="visibleEvidence" class="runtime-evidence-facts recessed-well p-3">
                        <dt>Origin Workspace</dt>
                        <dd>{{ visibleEvidence.originWorkspace.toUpperCase() }} · {{ visibleEvidence.originSourceLabel }}</dd>
                        <dt>Device Identity</dt>
                        <dd>{{ visibleEvidence.originDeviceIdentity || 'Unavailable' }}</dd>
                        <dt>Spectrum Frame</dt>
                        <dd>
                            {{ visibleEvidence.capturedFrame
                                ? `${visibleEvidence.capturedFrame.direction} · ${formatFreqMhz(visibleEvidence.capturedFrame.centerFreqHz)} · ${formatSampleRate(visibleEvidence.capturedFrame.sampleRateHz)}`
                                : 'No spectrum frame captured' }}
                        </dd>
                        <dt>Acq / Rx Time</dt>
                        <dd>
                            {{ visibleEvidence.capturedFrame
                                ? `${formatClockTime(visibleEvidence.capturedFrame.acquisitionTimestampMs)} / ${formatClockTime(visibleEvidence.capturedFrame.uiReceiptTimestampMs)}`
                                : formatClockTime(visibleEvidence.capturedAtMs) }}
                        </dd>
                        <dt>Redaction Guard</dt>
                        <dd>{{ visibleEvidence.redactionReport.redactedCount }} fields masked · {{ visibleEvidence.redactionReport.strippedRawPayloads }} raw hex stripped</dd>
                    </dl>
                </div>
                <div class="md:col-span-5">
                    <img
                        v-if="visibleEvidence?.imageDataUrl"
                        data-testid="copilot-evidence-img"
                        :src="visibleEvidence.imageDataUrl"
                        alt="Staged waterfall snapshot"
                        class="w-full rounded border"
                        style="border-color: oklch(1 0 0 / 12%)"
                    />
                    <div v-else class="recessed-well p-4 text-center text-[11px] font-mono" :style="{ color: MUTED }">
                        No snapshot staged yet — click Capture Current Frame or Snap &amp; Analyze (VL)
                    </div>
                </div>
            </div>
        </section>
    </div>
</template>
