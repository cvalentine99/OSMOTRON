import type { SpectrumChannel, SpectrumFrame, SpectrumSource } from '@osmoweb/frontend-core/osmo';
import type { AiRecommendedAction } from '@/services/aiCopilot';

export type WorkspaceView =
    | 'overview'
    | 'usdr'
    | 'spectrum'
    | 'copilot'
    | 'gsm'
    | 'lte'
    | 'xmass'
    | 'core'
    | 'signaling'
    | 'topology'
    | 'logs';

export type TelemetryFreshness =
    | 'loading'
    | 'live'
    | 'stale'
    | 'paused'
    | 'disconnected'
    | 'unavailable'
    | 'unknown'
    | 'error'
    | 'idle';

export type OperatorSourceKey =
    | 'usdr-passive'
    | 'gsm-bts'
    | 'lte-enb'
    | 'xmass:A'
    | 'xmass:B'
    | 'xmass:C'
    | 'xmass:D';

export type SourceRunState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'error';
export type SourceConnectionState = 'connected' | 'disconnected' | 'unavailable' | 'unknown';
export type SourceClaimState = 'unclaimed' | 'claimed_local' | 'claimed_peer' | 'unknown';
export type SourceVerifiedState = 'verified' | 'unverified' | 'mismatch' | 'unavailable';

export interface OperatorSourceDescriptor {
    sourceKey: OperatorSourceKey;
    label: string;
    shortLabel: string;
    workspace: WorkspaceView;
    rxOnly: boolean;
    hardwareBacked: boolean;
    canonicalDeviceId: string | null;
    deviceIdentity: string | null;
    bus: string | null;
    sessionId: string | null;
    connectionState: SourceConnectionState;
    claimState: SourceClaimState;
    claimOwner: string | null;
    runState: SourceRunState;
    verifiedState: SourceVerifiedState;
    freshness: TelemetryFreshness;
    centerFreqHz: number | null;
    sampleRateHz: number | null;
    lastObservationMs: number | null;
    lastReceiptMs: number | null;
    summaryLine: string;
    needsAttention: boolean;
    attentionReason: string | null;
}

export interface CapturedSpectrumFrame {
    frame: SpectrumFrame;
    sourceKey: OperatorSourceKey;
    sourceLabel: string;
    canonicalDeviceId: string | null;
    deviceIdentity: string | null;
    bus: string | null;
    sessionId: string | null;
    frameSeq: number | null;
    amplitudeUnit: 'dBFS' | 'dBm';
    calibrated: boolean;
    channel: SpectrumChannel;
    direction: 'RX' | 'TX';
    source: SpectrumSource;
    centerFreqHz: number;
    sampleRateHz: number;
    acquisitionTimestampMs: number | null;
    serverEmitTimestampMs: number | null;
    uiReceiptTimestampMs: number;
    seq: number;
    tuningKey: string;
}

export interface PendingTuningState {
    centerFreqHz: number | null;
    sampleRateHz: number | null;
    differsFromDisplayed: boolean;
    reason: string | null;
}

export type SpectrumDisplayStatus =
    | 'waiting'
    | 'live'
    | 'paused'
    | 'stale'
    | 'last_frame'
    | 'idle';

export interface RedactionReport {
    redactedFields: string[];
    strippedRawPayloads: number;
    redactedCount: number;
}

export interface RedactedCopilotTelemetry {
    radio: Record<string, unknown>;
    spectrum: Record<string, unknown>;
    streamMeter: Record<string, unknown>;
    recentLogs: string[];
    osmoBtsStats: Record<string, unknown>;
    xmass?: Record<string, unknown>;
    coreOps?: Record<string, unknown>;
    signaling?: Record<string, unknown>;
    lte?: Record<string, unknown>;
    usdrRfic?: Record<string, unknown>;
}

export interface EvidenceAttachment {
    id: string;
    capturedAtMs: number;
    originWorkspace: WorkspaceView;
    originSourceKey: OperatorSourceKey;
    originSourceLabel: string;
    originSessionId: string | null;
    originDeviceIdentity: string | null;
    originRxOnly: boolean;
    displayStatusAtCapture: SpectrumDisplayStatus;
    imageDataUrl: string | null;
    headerText: string | null;
    capturedFrame: CapturedSpectrumFrame | null;
    pendingTuningAtCapture: PendingTuningState | null;
    telemetry: RedactedCopilotTelemetry;
    redactionReport: RedactionReport;
}

export interface SignalingInspectionState {
    activeFilter: string;
    searchQuery: string;
    selectedSeq: number | null;
    newestFirst: boolean;
}

export interface ReturnNavigationContext {
    workspace: WorkspaceView;
    workspaceLabel: string;
    sourceKey: OperatorSourceKey;
    sourceLabel: string;
    signalingState?: SignalingInspectionState;
    capturedAtMs: number;
}

export interface GsmReadinessStep {
    id: 'device' | 'containment' | 'worker';
    label: string;
    complete: boolean;
    active: boolean;
    blocked: boolean;
    detail: string;
}

export interface GsmReadinessResult {
    ready: boolean;
    primaryBlocker: string | null;
    blockingReasons: string[];
    steps: GsmReadinessStep[];
}

export type CommandLifecycleStatus =
    | 'requested'
    | 'validated'
    | 'pending'
    | 'acknowledged'
    | 'verified'
    | 'readback_mismatch'
    | 'rejected'
    | 'timed_out';

export interface CommandRecord<T = unknown> {
    requestId: string;
    resourceKey: string;
    generation: number;
    label: string;
    status: CommandLifecycleStatus;
    requestedValue: T;
    acceptedValue?: T;
    verifiedValue?: T;
    mismatchDetail?: string;
    errorMessage?: string;
    requestedAtMs: number;
    settledAtMs?: number;
}

export type CopilotActionOutcomeStatus =
    | 'idle'
    | 'pending'
    | 'acknowledged'
    | 'verified'
    | 'readback_mismatch'
    | 'rejected'
    | 'timed_out'
    | 'dismissed';

export interface CopilotActionOutcome {
    status: CopilotActionOutcomeStatus;
    message: string;
    requestedValue?: number;
    acceptedValue?: number;
    verifiedValue?: number;
    timestampMs: number;
}

export interface CopilotActionExecutionRequest {
    recordId: string;
    action: AiRecommendedAction;
    originSourceKey: OperatorSourceKey;
    originSessionId: string | null;
}

export interface AttentionAlert {
    id: string;
    severity: 'critical' | 'warn' | 'info';
    scope: string;
    title: string;
    detail: string;
    targetWorkspace: WorkspaceView;
    targetSourceKey?: OperatorSourceKey;
}
