import { apiFetch, apiUrl } from '@websdr/frontend-core';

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

export async function fetchSignalingStatus(): Promise<SignalingStatusResponse> {
    return apiFetch('/api/v1/signaling/status', { method: 'GET' }) as Promise<SignalingStatusResponse>;
}

export async function fetchSignalingEvents(params?: {
    category?: string;
    search?: string;
    limit?: number;
}): Promise<SignalingEventsResponse> {
    const query = new URLSearchParams();
    if (params?.category && params.category !== 'all') query.set('category', params.category);
    if (params?.search?.trim()) query.set('search', params.search.trim());
    if (params?.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return apiFetch(`/api/v1/signaling/events${qs ? `?${qs}` : ''}`, { method: 'GET' }) as Promise<SignalingEventsResponse>;
}

export async function clearSignalingEvents(): Promise<SignalingStatusResponse> {
    return apiFetch('/api/v1/signaling/clear', { method: 'POST' }) as Promise<SignalingStatusResponse>;
}

export async function downloadSignalingPcap(params?: { category?: string; search?: string }): Promise<string> {
    const query = new URLSearchParams();
    if (params?.category && params.category !== 'all') query.set('category', params.category);
    if (params?.search?.trim()) query.set('search', params.search.trim());
    const qs = query.toString();
    const res = await fetch(apiUrl(`/api/v1/signaling/pcap${qs ? `?${qs}` : ''}`), {
        method: 'GET',
        credentials: 'include',
    });
    if (!res.ok) {
        throw new Error(`PCAP export failed (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    const disp = res.headers.get('content-disposition') || '';
    const nameMatch = /filename="([^"]+)"/.exec(disp);
    const filename = nameMatch?.[1] || `osmoweb-gsmtap-${Date.now()}.pcap`;

    const url = URL.createObjectURL(blob);
    try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
    } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    return filename;
}
