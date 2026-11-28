import { apiFetch } from '@websdr/frontend-core';

export type AiSeverity = 'nominal' | 'low' | 'medium' | 'high' | 'critical';
export type AiPresetMode = 'rf-health' | 'gain-tuning' | 'spur-check' | 'session-rca' | 'custom';

export interface AiVisualFinding {
    type: 'carrier' | 'spur' | 'clipping' | 'noise_floor' | 'lo_leakage' | 'imd3' | 'idle' | 'other';
    freqOffsetKhz: number | null;
    severity: AiSeverity;
    evidence: string;
}

export interface AiHypothesis {
    title: string;
    confidence: number;
    reasoning: string;
    citations: string[];
}

export interface AiRecommendedAction {
    id: string;
    kind: 'set_rx_gain' | 'set_tx_gain' | 'advisory';
    label: string;
    rationale: string;
    params?: {
        rxGainDb?: number;
        txGainDb?: number;
    };
    requiresHumanApproval: true;
}

export interface AiAnalysisResult {
    severity: AiSeverity;
    model: string;
    apiUrl: string;
    latencyMs: number;
    usedImage: boolean;
    triage: {
        summary: string;
        rfSignalQuality: string;
        transportHealth: string;
    };
    visualFindings: AiVisualFinding[];
    correlations: string[];
    hypotheses: AiHypothesis[];
    recommendedActions: AiRecommendedAction[];
    reasoningTrace?: string;
    rawFallbackText?: string;
    redactionSummary?: {
        redactedFields: string[];
        strippedRawPayloads: number;
        redactedCount: number;
    };
}

export interface AiStatusResult {
    configured: boolean;
    reachable: boolean;
    apiUrl: string;
    model: string;
    availableModels: string[];
    error?: string;
}

export interface AiAnalyzePayload {
    apiUrl?: string;
    model?: string;
    preset?: AiPresetMode;
    prompt?: string;
    deepThinking?: boolean;
    waterfallImageBase64?: string;
    telemetry?: {
        radio?: Record<string, unknown>;
        spectrum?: Record<string, unknown>;
        streamMeter?: Record<string, unknown>;
        recentLogs?: string[];
        osmoBtsStats?: Record<string, unknown>;
        xmass?: Record<string, unknown>;
        coreOps?: Record<string, unknown>;
        signaling?: Record<string, unknown>;
        lte?: Record<string, unknown>;
        usdrRfic?: Record<string, unknown>;
    };
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export async function fetchAiStatus(params?: { apiUrl?: string; model?: string }): Promise<AiStatusResult> {
    const query = new URLSearchParams();
    if (params?.apiUrl?.trim()) query.set('apiUrl', params.apiUrl.trim());
    if (params?.model?.trim()) query.set('model', params.model.trim());
    const qs = query.toString();
    return apiFetch(`/api/v1/ai/status${qs ? `?${qs}` : ''}`, {
        method: 'GET',
    }) as Promise<AiStatusResult>;
}

export async function analyzeRfWithAi(payload: AiAnalyzePayload): Promise<AiAnalysisResult> {
    return apiFetch('/api/v1/ai/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    }) as Promise<AiAnalysisResult>;
}
