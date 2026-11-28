export type SignalingDirection = 'UL' | 'DL';

export type SignalingSource = 'gsmtap-udp' | 'abis-tap';

export type SignalingSeverity = 'info' | 'success' | 'warn' | 'error';

export type SignalingCategory =
    | 'um'
    | 'rach'
    | 'paging'
    | 'mobility'
    | 'sms_ussd'
    | 'abis'
    | 'lte'
    | 'log'
    | 'other';

export interface SignalingEvent {
    seq: number;
    timestamp: string;
    timestampMs: number;
    source: SignalingSource;
    direction: SignalingDirection;
    gsmtapType: string;
    channel: string;
    protocol: string;
    messageType: string;
    summary: string;
    category: SignalingCategory;
    severity: SignalingSeverity;
    arfcn: number;
    timeslot: number;
    subSlot: number;
    frameNumber: number;
    signalDbm: number;
    snrDb: number;
    imsi?: string;
    tmsi?: string;
    cause?: string;
    lengthBytes: number;
    payloadHex: string;
}

export interface SignalingStats {
    totalCaptured: number;
    bufferedCount: number;
    maxBufferSize: number;
    rachCount: number;
    pagingCount: number;
    mobilityCount: number;
    smsUssdCount: number;
    abisCount: number;
    rejectErrorCount: number;
    uniqueImsis: string[];
}

export interface SignalingStatusResponse {
    listening: boolean;
    bindHost: string;
    bindPort: number;
    abisTapEnabled: boolean;
    error?: string;
    stats: SignalingStats;
}

export interface SignalingEventsResponse {
    events: SignalingEvent[];
    totalMatched: number;
    stats: SignalingStats;
}
