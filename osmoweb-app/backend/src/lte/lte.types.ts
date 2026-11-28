export type LteBackendMode = 'soapy-usdr' | 'zmq-loopback';
export type LteRunStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
export type LteS1Status = 'disconnected' | 'connecting' | 'connected';
export type LtePrbCount = 6 | 15 | 25 | 50 | 75 | 100;
export type LteLinkFormat = 'CS16' | 'CS12';

export interface WaveletSoapyDevice {
    id: string;
    bus: string;
    label: string;
    serial: string;
    transport: 'usb' | 'pcie';
}

export interface WaveletUsdrTelemetry {
    probedAt: string;
    bus: string;
    hwid?: string;
    boardRev?: string;
    firmwareId?: string;
    linkSpeedMbps?: number;
    boardTempC?: number;
    clockLocked?: boolean;
    refLocked?: boolean;
    loLocked?: boolean;
    rxGainRangeDb: [number, number];
    txGainRangeDb: [number, number];
}

export interface LteBandCalculation {
    band: number;
    bandName: string;
    dlEarfcn: number;
    ulEarfcn: number;
    dlFreqMhz: number;
    ulFreqMhz: number;
    duplexSpacingMhz: number;
}

export interface LteBandwidthBudget {
    nPrb: LtePrbCount;
    channelBwMhz: number;
    sampleRateMsps: number;
    linkFormat: LteLinkFormat;
    fullDuplexMBps: number;
    usb2CapMBps: number;
    usb2Safe: boolean;
}

export interface LteEnbConfig {
    backend: LteBackendMode;
    waveletBus: string;
    linkFormat: LteLinkFormat;
    enbId: string;
    cellId: number;
    pci: number;
    tac: number;
    mcc: string;
    mnc: string;
    mmeAddr: string;
    gtpBindAddr: string;
    s1cBindAddr: string;
    nPrb: LtePrbCount;
    dlEarfcn: number;
    rxGainDb: number;
    txGainDb: number;
    txAmplitude: number;
    pcapMacEnable: boolean;
    pcapS1apEnable: boolean;
    zmqTxPort: number;
    zmqRxPort: number;
}

export interface LteUeMetrics {
    rnti: number;
    rntiHex: string;
    dlCqi: number;
    dlMcs: number;
    dlBitrateMbps: number;
    dlBlerPct: number;
    ulSnrDb: number;
    ulMcs: number;
    ulBitrateMbps: number;
    ulBlerPct: number;
    ulPhrDb: number;
    bsrBytes: number;
}

export interface LteCellMetrics {
    timestamp: number;
    carrierId: number;
    pci: number;
    nofRach: number;
    ues: LteUeMetrics[];
}

export interface LteCsvMetricsPoint {
    timeSec: number;
    nofUe: number;
    dlBitrateMbps: number;
    ulBitrateMbps: number;
    procRmemPct: number;
    procRmemMb: number;
    sysLoad: number;
    threadCount: number;
}

export interface LteLogEntry {
    seq: number;
    timestamp: string;
    stream: 'stdout' | 'stderr' | 'system';
    level: 'info' | 'warn' | 'error';
    text: string;
}

export interface LtePcapArtifact {
    available: boolean;
    bytes: number;
    path: string;
}

export interface LteToolchainStatus {
    srsenb: boolean;
    srsepc: boolean;
    srsue: boolean;
    soapySdrUtil: boolean;
    configsReady: boolean;
    srsenbVersion?: string;
    activeRfPlugins: string[];
}

export interface LteEpcStatus {
    mmeAddr: string;
    sctpPort: number;
    listeningLocal: boolean;
    srsepcRunning: boolean;
    sgiTunPresent: boolean;
}

export interface LteStateResponse {
    stateVersion: number;
    safetyEpoch: number;
    lastCommandId: string | null;
    sessionId: string | null;
    canonicalDeviceId: string | null;
    hardwareBacked: boolean;
    status: LteRunStatus;
    s1Status: LteS1Status;
    pid: number | null;
    startedAt: string | null;
    uptimeSec: number;
    lastExitCode: number | null;
    lastError: string | null;
    rfRadiating: boolean;
    rfOverruns: number;
    rfUnderflows: number;
    rfLate: number;
    toolchain: LteToolchainStatus;
    epc: LteEpcStatus;
    waveletDevices: WaveletSoapyDevice[];
    waveletTelemetry: WaveletUsdrTelemetry | null;
    config: LteEnbConfig;
    band: LteBandCalculation;
    bandwidthBudget: LteBandwidthBudget;
    cellMetrics: LteCellMetrics | null;
    metricsHistory: LteCsvMetricsPoint[];
    recentLogs: LteLogEntry[];
    pcaps: {
        mac: LtePcapArtifact;
        s1ap: LtePcapArtifact;
    };
    commandPreview: string;
    epcCommandHint: string;
}

export interface UpdateLteConfigInput {
    expectedVersion?: number;
    commandId?: string;
    backend?: LteBackendMode;
    waveletBus?: string;
    linkFormat?: LteLinkFormat;
    enbId?: string;
    cellId?: number;
    pci?: number;
    tac?: number;
    mcc?: string;
    mnc?: string;
    mmeAddr?: string;
    gtpBindAddr?: string;
    s1cBindAddr?: string;
    nPrb?: LtePrbCount;
    dlEarfcn?: number;
    rxGainDb?: number;
    txGainDb?: number;
    txAmplitude?: number;
    pcapMacEnable?: boolean;
    pcapS1apEnable?: boolean;
    zmqTxPort?: number;
    zmqRxPort?: number;
}

export interface StartLteInput {
    rfContainmentConfirmed?: boolean;
}

export type LteStreamMessage =
    | { type: 'LTE_STATE'; state: LteStateResponse }
    | { type: 'LTE_LOG'; entry: LteLogEntry };
