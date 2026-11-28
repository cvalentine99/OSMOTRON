import { markRaw, reactive } from 'vue';
import type { SpectrumChannel, SpectrumFrame } from '@osmoweb/frontend-core/osmo';
import { sanitizeAcquisitionTimestampMs } from '@/lib/hardwareIdentity';
import type { CapturedSpectrumFrame, OperatorSourceKey } from '@/types/console';

const MAX_HISTORY_FRAMES = 160;

export type SpectrumWsState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'stale';

export interface SourceSpectrumSession {
    sourceKey: OperatorSourceKey;
    sourceLabel: string;
    canonicalDeviceId: string | null;
    deviceIdentity: string | null;
    bus: string | null;
    sessionId: string | null;
    rxOnly: boolean;
    running: boolean;
    wsState: SpectrumWsState;
    configuredCenterFreqHz: number | null;
    configuredTxFreqHz: number | null;
    configuredSampleRateHz: number | null;
    latestRxFrame: CapturedSpectrumFrame | null;
    latestTxFrame: CapturedSpectrumFrame | null;
    rxHistory: CapturedSpectrumFrame[];
    txHistory: CapturedSpectrumFrame[];
    rxPeakHold: Float32Array | null;
    txPeakHold: Float32Array | null;
    rxTuningKey: string | null;
    txTuningKey: string | null;
    lastFrameReceiptMs: number | null;
    totalFramesReceived: number;
    version: number;
}

export interface IngestFrameOptions {
    sourceLabel?: string;
    canonicalDeviceId?: string | null;
    deviceIdentity?: string | null;
    bus?: string | null;
    sessionId?: string | null;
    frameSeq?: number | null;
    amplitudeUnit?: 'dBFS' | 'dBm';
    calibrated?: boolean;
    acquisitionTimestampMs?: number | null;
    serverEmitTimestampMs?: number | null;
    uiReceiptTimestampMs?: number;
}

export function buildTuningKey(
    sourceKey: OperatorSourceKey,
    deviceIdentity: string | null,
    channel: SpectrumChannel,
    centerFreqHz: number,
    sampleRateHz: number,
): string {
    return `${sourceKey}|${deviceIdentity ?? 'unknown-dev'}|${channel}|${Math.round(centerFreqHz)}|${Math.round(sampleRateHz)}`;
}

function createEmptySession(
    sourceKey: OperatorSourceKey,
    sourceLabel: string,
    rxOnly: boolean,
): SourceSpectrumSession {
    return reactive({
        sourceKey,
        sourceLabel,
        canonicalDeviceId: null,
        deviceIdentity: null,
        bus: null,
        sessionId: null,
        rxOnly,
        running: false,
        wsState: 'idle',
        configuredCenterFreqHz: null,
        configuredTxFreqHz: null,
        configuredSampleRateHz: null,
        latestRxFrame: null,
        latestTxFrame: null,
        rxHistory: [],
        txHistory: [],
        rxPeakHold: null,
        txPeakHold: null,
        rxTuningKey: null,
        txTuningKey: null,
        lastFrameReceiptMs: null,
        totalFramesReceived: 0,
        version: 0,
    }) as SourceSpectrumSession;
}

const DEFAULT_META: Record<OperatorSourceKey, { label: string; rxOnly: boolean }> = {
    'usdr-passive': { label: 'Wavelet uSDR Passive RX', rxOnly: true },
    'gsm-bts': { label: '2G GSM WebUSB BTS', rxOnly: false },
    'lte-enb': { label: '4G LTE eNodeB', rxOnly: false },
    'xmass:A': { label: 'xMASS Slot A', rxOnly: true },
    'xmass:B': { label: 'xMASS Slot B', rxOnly: true },
    'xmass:C': { label: 'xMASS Slot C', rxOnly: true },
    'xmass:D': { label: 'xMASS Slot D', rxOnly: true },
};

export function createSpectrumStore() {
    const sessions = new Map<OperatorSourceKey, SourceSpectrumSession>();
    let seqCounter = 0;

    function ensureSession(sourceKey: OperatorSourceKey): SourceSpectrumSession {
        let existing = sessions.get(sourceKey);
        if (!existing) {
            const meta = DEFAULT_META[sourceKey] ?? { label: sourceKey, rxOnly: true };
            existing = createEmptySession(sourceKey, meta.label, meta.rxOnly);
            sessions.set(sourceKey, existing);
        }
        return existing;
    }

    function updateSourceConfig(
        sourceKey: OperatorSourceKey,
        patch: {
            sourceLabel?: string;
            canonicalDeviceId?: string | null;
            deviceIdentity?: string | null;
            bus?: string | null;
            sessionId?: string | null;
            configuredCenterFreqHz?: number | null;
            configuredTxFreqHz?: number | null;
            configuredSampleRateHz?: number | null;
            rxOnly?: boolean;
        },
    ): SourceSpectrumSession {
        const s = ensureSession(sourceKey);
        if (patch.sourceLabel !== undefined) s.sourceLabel = patch.sourceLabel;
        if (patch.canonicalDeviceId !== undefined) s.canonicalDeviceId = patch.canonicalDeviceId;
        if (patch.deviceIdentity !== undefined) s.deviceIdentity = patch.deviceIdentity;
        if (patch.bus !== undefined) s.bus = patch.bus;
        if (patch.sessionId !== undefined) s.sessionId = patch.sessionId;
        if (patch.configuredCenterFreqHz !== undefined) s.configuredCenterFreqHz = patch.configuredCenterFreqHz;
        if (patch.configuredTxFreqHz !== undefined) s.configuredTxFreqHz = patch.configuredTxFreqHz;
        if (patch.configuredSampleRateHz !== undefined) s.configuredSampleRateHz = patch.configuredSampleRateHz;
        if (patch.rxOnly !== undefined) s.rxOnly = patch.rxOnly;
        return s;
    }

    function setSourceRunning(sourceKey: OperatorSourceKey, running: boolean): void {
        const s = ensureSession(sourceKey);
        s.running = running;
    }

    function setSourceWsState(sourceKey: OperatorSourceKey, wsState: SpectrumWsState): void {
        const s = ensureSession(sourceKey);
        s.wsState = wsState;
    }

    function resetPeakHold(sourceKey: OperatorSourceKey, channel: SpectrumChannel): void {
        const s = ensureSession(sourceKey);
        if (channel === 'rx') {
            s.rxPeakHold = null;
        } else {
            s.txPeakHold = null;
        }
        s.version += 1;
    }

    function ingestFrame(
        sourceKey: OperatorSourceKey,
        rawFrame: SpectrumFrame & {
            canonicalDeviceId?: string | null;
            bus?: string | null;
            sessionId?: string | null;
            frameSeq?: number;
            amplitudeUnit?: 'dBFS' | 'dBm';
            calibrated?: boolean;
            acquisitionTimestampMs?: number | null;
            serverEmitTimestampMs?: number | null;
        },
        opts: IngestFrameOptions = {},
    ): CapturedSpectrumFrame {
        const s = ensureSession(sourceKey);
        if (opts.sourceLabel !== undefined) s.sourceLabel = opts.sourceLabel;
        if (opts.canonicalDeviceId !== undefined) s.canonicalDeviceId = opts.canonicalDeviceId;
        if (opts.deviceIdentity !== undefined) s.deviceIdentity = opts.deviceIdentity;
        if (opts.bus !== undefined) s.bus = opts.bus;
        if (opts.sessionId !== undefined) s.sessionId = opts.sessionId;

        const binsCopy = markRaw(new Float32Array(rawFrame.binsDb));
        const immutableFrame: SpectrumFrame = markRaw({
            ...rawFrame,
            binsDb: binsCopy,
        });

        const acqRaw = opts.acquisitionTimestampMs !== undefined
            ? opts.acquisitionTimestampMs
            : (rawFrame.acquisitionTimestampMs !== undefined ? rawFrame.acquisitionTimestampMs : rawFrame.timestampMs);
        const acqMs = sanitizeAcquisitionTimestampMs(acqRaw);
        const serverEmitMs = sanitizeAcquisitionTimestampMs(opts.serverEmitTimestampMs ?? rawFrame.serverEmitTimestampMs);
        const receiptMs = opts.uiReceiptTimestampMs ?? Date.now();
        const canonicalDeviceId = opts.canonicalDeviceId ?? rawFrame.canonicalDeviceId ?? s.canonicalDeviceId ?? null;
        const deviceIdentity = opts.deviceIdentity ?? s.deviceIdentity ?? null;
        const bus = opts.bus ?? rawFrame.bus ?? s.bus ?? null;
        const sessionId = opts.sessionId ?? rawFrame.sessionId ?? s.sessionId ?? null;
        const frameSeq = typeof (opts.frameSeq ?? rawFrame.frameSeq) === 'number'
            ? (opts.frameSeq ?? rawFrame.frameSeq ?? null)
            : null;
        const amplitudeUnit = opts.amplitudeUnit ?? rawFrame.amplitudeUnit ?? 'dBFS';
        const calibrated = Boolean(opts.calibrated ?? rawFrame.calibrated ?? false);
        const channel: SpectrumChannel = rawFrame.channel === 'tx' ? 'tx' : 'rx';
        const tuningKey = buildTuningKey(
            sourceKey,
            canonicalDeviceId ?? deviceIdentity,
            channel,
            rawFrame.centerFreqHz,
            rawFrame.sampleRateHz,
        );

        const captured: CapturedSpectrumFrame = markRaw({
            frame: immutableFrame,
            sourceKey,
            sourceLabel: s.sourceLabel,
            canonicalDeviceId,
            deviceIdentity,
            bus,
            sessionId,
            frameSeq,
            amplitudeUnit,
            calibrated,
            channel,
            direction: channel === 'tx' ? 'TX' : 'RX',
            source: rawFrame.source,
            centerFreqHz: rawFrame.centerFreqHz,
            sampleRateHz: rawFrame.sampleRateHz,
            acquisitionTimestampMs: acqMs,
            serverEmitTimestampMs: serverEmitMs,
            uiReceiptTimestampMs: receiptMs,
            seq: ++seqCounter,
            tuningKey,
        });

        if (channel === 'rx') {
            if (s.rxTuningKey !== null && s.rxTuningKey !== tuningKey) {
                s.rxHistory = [];
                s.rxPeakHold = null;
            }
            s.rxTuningKey = tuningKey;
            s.latestRxFrame = captured;
            s.rxHistory.push(captured);
            if (s.rxHistory.length > MAX_HISTORY_FRAMES) {
                s.rxHistory.splice(0, s.rxHistory.length - MAX_HISTORY_FRAMES);
            }
            if (!s.rxPeakHold || s.rxPeakHold.length !== binsCopy.length) {
                s.rxPeakHold = markRaw(new Float32Array(binsCopy));
            } else {
                const ph = s.rxPeakHold;
                for (let i = 0; i < binsCopy.length; i++) {
                    if (binsCopy[i]! > ph[i]!) ph[i] = binsCopy[i]!;
                }
            }
        } else {
            if (s.txTuningKey !== null && s.txTuningKey !== tuningKey) {
                s.txHistory = [];
                s.txPeakHold = null;
            }
            s.txTuningKey = tuningKey;
            s.latestTxFrame = captured;
            s.txHistory.push(captured);
            if (s.txHistory.length > MAX_HISTORY_FRAMES) {
                s.txHistory.splice(0, s.txHistory.length - MAX_HISTORY_FRAMES);
            }
            if (!s.txPeakHold || s.txPeakHold.length !== binsCopy.length) {
                s.txPeakHold = markRaw(new Float32Array(binsCopy));
            } else {
                const ph = s.txPeakHold;
                for (let i = 0; i < binsCopy.length; i++) {
                    if (binsCopy[i]! > ph[i]!) ph[i] = binsCopy[i]!;
                }
            }
        }

        s.lastFrameReceiptMs = receiptMs;
        s.totalFramesReceived += 1;
        s.version += 1;
        return captured;
    }

    // Pre-register standard sources so reactive lookups never create entries during render
    for (const key of Object.keys(DEFAULT_META) as OperatorSourceKey[]) {
        ensureSession(key);
    }

    return {
        getSession: ensureSession,
        updateSourceConfig,
        setSourceRunning,
        setSourceWsState,
        resetPeakHold,
        ingestFrame,
        maxHistoryFrames: MAX_HISTORY_FRAMES,
    };
}
