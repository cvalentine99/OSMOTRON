import { apiFetch } from '@websdr/frontend-core';
import type { WaveletSoapyDevice, WaveletUsdrTelemetry } from '@/services/lte';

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

export interface UsdrStateResponse {
    stateVersion?: number;
    safetyEpoch?: number;
    lastCommandId?: string | null;
    sessionId?: string | null;
    canonicalDeviceId?: string | null;
    status: UsdrRxStatus;
    txCapable: false;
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

export async function fetchUsdrState(): Promise<UsdrStateResponse> {
    return apiFetch('/api/v1/usdr/state', { method: 'GET' }) as Promise<UsdrStateResponse>;
}

export async function discoverUsdrHardware(): Promise<UsdrStateResponse> {
    return apiFetch('/api/v1/usdr/discover', { method: 'POST' }) as Promise<UsdrStateResponse>;
}

export async function updateUsdrConfig(
    payload: Partial<UsdrPassiveConfig> & { expectedVersion?: number; commandId?: string },
): Promise<UsdrStateResponse> {
    return apiFetch('/api/v1/usdr/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    }) as Promise<UsdrStateResponse>;
}

export async function startUsdrPassiveRx(): Promise<UsdrStateResponse> {
    return apiFetch('/api/v1/usdr/rx/start', { method: 'POST' }) as Promise<UsdrStateResponse>;
}

export async function stopUsdrPassiveRx(): Promise<UsdrStateResponse> {
    return apiFetch('/api/v1/usdr/rx/stop', { method: 'POST' }) as Promise<UsdrStateResponse>;
}
