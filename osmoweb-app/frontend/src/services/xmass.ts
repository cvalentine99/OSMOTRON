import { apiFetch } from '@websdr/frontend-core';

export type XmassBifurcationMode = '8x8' | '2x4x4' | '4x2x2';
export type XmassWireFormat = 'ci16' | 'ci16@ci12';
export type XmassSyncMode = 'all' | '1pps' | 'sysref' | 'sysref+gen' | 'rx' | 'tx' | 'any' | 'none' | 'off';
export type XmassRefclkPath = 'internal' | 'external';
export type XmassCalPath = 0 | 1 | 2 | 3 | 4;
export type XmassSlotId = 'A' | 'B' | 'C' | 'D';
export type XmassSlotRole = 'gsm_bts' | 'lte_5g_gnb' | 'spectrum_monitor' | 'doa_array' | 'cal_loopback' | 'idle';

export type XmassProfileId =
    | 'gsm-tri-rat-guard'
    | 'split-dual-4x4-mimo'
    | 'coherent-8x8-doa'
    | 'zero-rf-factory-cal';

export interface XmassProfileSpec {
    id: XmassProfileId;
    name: string;
    badge: string;
    summary: string;
    bifurcation: XmassBifurcationMode;
    wireFormat: XmassWireFormat;
    syncMode: XmassSyncMode;
    estimatedMBps: number;
    zeroRfSafe: true;
}

export interface XmassCommandLogEntry {
    seq: number;
    timestamp: string;
    action: string;
    mode: 'hardware' | 'standby';
    commands: string[];
}

export interface XmassCtrlP0 {
    bdistrib: boolean;
    blocal: boolean;
    rfCalDstSel: 0 | 1;
    rfCalSrcSel: 0 | 1;
    gpsPwren: boolean;
    lmkSyncn: boolean;
    sysref1ppsSel: 0 | 1;
    enLmx: boolean;
}

export interface XmassCtrlP1 {
    rfEn: boolean;
    rfCalSw: 0 | 1;
    rfLbSw: 0 | 1;
    rfNoiseEn: boolean;
    sysrefGpsrxSel: 0 | 1;
}

export interface XmassSlotConfig {
    slot: XmassSlotId;
    devicePath: string;
    isMaster: boolean;
    detected: boolean;
    enabled: boolean;
    role: XmassSlotRole;
    rxFreqHz: number;
    txFreqHz: number;
    sampleRateHz: number;
    bandwidthHz: number;
    rxGainLnaDb: number;
    rxGainPgaDb: number;
    rxGainVgaDb: number;
    txGainDb: number;
    txEnabled: boolean;
}

export interface PcieBandwidthBudget {
    linkSpec: string;
    maxSustainedMBps: number;
    bytesPerComplexSample: number;
    activeRxChannels: number;
    activeTxChannels: number;
    rxMBps: number;
    txMBps: number;
    totalMBps: number;
    utilizationPct: number;
    status: 'nominal' | 'elevated' | 'oversubscribed';
}

export interface XmassChannelCalEntry {
    channel: number;
    slot: XmassSlotId;
    rxPort: string;
    gainDb: number;
    gainDeltaDb: number;
    noiseFloorDbfs: number;
    phaseOffsetDeg: number;
    snrDb: number;
    status: 'pass' | 'warn' | 'fail';
}

export interface XmassCalAuditResult {
    timestamp: string;
    mode: 'hardware';
    calSource: 'LO' | 'NOISE' | 'LOOPBACK';
    calFreqHz: number;
    paLockedOff: boolean;
    lmkLocked: boolean;
    sysrefAligned: boolean;
    maxGainSkewDb: number;
    maxPhaseSkewDeg: number;
    rmsPhaseErrorDeg: number;
    channels: XmassChannelCalEntry[];
    summary: string;
}

export interface XmassBoardState {
    stateVersion?: number;
    safetyEpoch?: number;
    lastCommandId?: string | null;
    mode: 'hardware' | 'standby';
    hardwareDetectedCount: number;
    detectedNodes: string[];
    tools: {
        usdrDmCreate: boolean;
        usdrRegisters: boolean;
        soapySdrUtil: boolean;
    };
    paHardwareControlImplemented?: boolean;
    paHardwareControlNote?: string;
    activeProfileId: XmassProfileId | 'custom';
    profiles: XmassProfileSpec[];
    bifurcation: XmassBifurcationMode;
    wireFormat: XmassWireFormat;
    syncMode: XmassSyncMode;
    refclkPath: XmassRefclkPath;
    refclkFreqHz: number;
    calPath: XmassCalPath;
    calFreqHz: number;
    p0: XmassCtrlP0;
    p1: XmassCtrlP1;
    slots: XmassSlotConfig[];
    pcieBudget: PcieBandwidthBudget;
    spectrumStream: {
        active: boolean;
        slot: XmassSlotId;
        channel: 'rx' | 'tx';
        source: 'xmass';
        fps: number;
        sessionId?: string | null;
    };
    lastCommandPreview: string;
    commandHistory: XmassCommandLogEntry[];
    lastCalAudit: XmassCalAuditResult | null;
}

export async function fetchXmassState(): Promise<XmassBoardState> {
    return apiFetch('/api/v1/xmass/state', { method: 'GET' }) as Promise<XmassBoardState>;
}

export async function applyXmassProfile(profileId: XmassProfileId): Promise<XmassBoardState> {
    return apiFetch(`/api/v1/xmass/profile/${encodeURIComponent(profileId)}`, {
        method: 'POST',
    }) as Promise<XmassBoardState>;
}

export async function discoverXmassHardware(): Promise<XmassBoardState> {
    return apiFetch('/api/v1/xmass/discover', { method: 'POST' }) as Promise<XmassBoardState>;
}

export async function updateXmassBoard(payload: Record<string, unknown>): Promise<XmassBoardState> {
    return apiFetch('/api/v1/xmass/board', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    }) as Promise<XmassBoardState>;
}

export async function updateXmassSlot(slot: XmassSlotId, payload: Record<string, unknown>): Promise<XmassBoardState> {
    return apiFetch(`/api/v1/xmass/slot/${slot}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    }) as Promise<XmassBoardState>;
}

export async function runXmassCalibration(calSource: 'LO' | 'NOISE' | 'LOOPBACK'): Promise<XmassBoardState> {
    return apiFetch('/api/v1/xmass/calibrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ calSource }),
    }) as Promise<XmassBoardState>;
}

export async function startXmassSpectrum(slot: XmassSlotId, channel: 'rx' | 'tx' = 'rx'): Promise<XmassBoardState> {
    return apiFetch('/api/v1/xmass/spectrum/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot, channel }),
    }) as Promise<XmassBoardState>;
}

export async function stopXmassSpectrum(): Promise<XmassBoardState> {
    return apiFetch('/api/v1/xmass/spectrum/stop', { method: 'POST' }) as Promise<XmassBoardState>;
}
