import type { WaveletSoapyDevice, WaveletUsdrTelemetry } from '../lte/lte.types';

export type UsdrRxAntenna = 'AUTO' | 'LNAH' | 'LNAL' | 'LNAW';
export type UsdrClockSource = 'internal' | 'external';
export type UsdrLinkFormat = 'CS16' | 'CS12';
export type UsdrRxStatus = 'stopped' | 'starting' | 'streaming' | 'stopping' | 'error';

export interface UsdrPassiveConfig {
    bus: string;
    centerFreqHz: number;
    sampleRateHz: number;
    bandwidthHz: number;
    lnaDb: number;
    vga1Db: number;
    vga2Db: number;
    rxAntenna: UsdrRxAntenna;
    clockSource: UsdrClockSource;
    linkFormat: UsdrLinkFormat;
    dcRemoval: boolean;
}

export interface UsdrLiveSensors {
    updatedAt: string;
    boardTempC?: number;
    clockLocked?: boolean;
    refLocked?: boolean;
    loLocked?: boolean;
    actualFreqHz: number;
    actualSampleRateHz: number;
    actualBandwidthHz: number;
    rxAntenna: UsdrRxAntenna;
    clockSource: UsdrClockSource;
    lnaDb: number;
    vga1Db: number;
    vga2Db: number;
    dcRemoval: boolean;
    framesEmitted: number;
    streamErrors: number;
}

export interface UsdrSpectrumWireFrame {
    channel: 'rx';
    source: 'usdr';
    sourceKey?: 'usdr-passive';
    bus?: string | null;
    canonicalDeviceId?: string | null;
    sessionId?: string | null;
    frameSeq?: number;
    amplitudeUnit?: 'dBFS';
    calibrated?: false;
    centerFreqHz: number;
    sampleRateHz: number;
    fftSize: number;
    binsDb: number[];
    peakDbfs: number;
    rmsDbfs: number;
    noiseFloorDbfs: number;
    snrDb: number;
    dcOffsetDbfs: number;
    clipCount: number;
    timestampMs: number;
    acquisitionTimestampMs?: number | null;
    serverEmitTimestampMs?: number;
}

export interface UsdrStateResponse {
    stateVersion: number;
    safetyEpoch: number;
    lastCommandId: string | null;
    sessionId: string | null;
    canonicalDeviceId: string | null;
    status: UsdrRxStatus;
    txCapable: false; // Strictly RX-only passive worker
    pid: number | null;
    mtu: number | null;
    startedAt: string | null;
    uptimeSec: number;
    lastError: string | null;
    pythonSoapyReady: boolean;
    devices: WaveletSoapyDevice[];
    probeTelemetry: WaveletUsdrTelemetry | null;
    liveSensors: UsdrLiveSensors | null;
    lastFrameSummary: {
        peakDbfs: number;
        rmsDbfs: number;
        noiseFloorDbfs: number;
        snrDb: number;
        dcOffsetDbfs: number;
        clipCount: number;
        timestampMs: number;
    } | null;
    config: UsdrPassiveConfig;
    totalRxGainDb: number;
    rxLinkMBps: number;
    usb2Safe: boolean;
    readbackMismatch: string | null;
}

export interface UpdateUsdrConfigInput {
    expectedVersion?: number;
    commandId?: string;
    bus?: string;
    centerFreqHz?: number;
    sampleRateHz?: number;
    bandwidthHz?: number;
    lnaDb?: number;
    vga1Db?: number;
    vga2Db?: number;
    rxAntenna?: UsdrRxAntenna;
    clockSource?: UsdrClockSource;
    linkFormat?: UsdrLinkFormat;
    dcRemoval?: boolean;
}

export type UsdrStreamMessage =
    | { type: 'USDR_STATE'; state: UsdrStateResponse }
    | { type: 'SPECTRUM_FRAME'; frame: UsdrSpectrumWireFrame };
