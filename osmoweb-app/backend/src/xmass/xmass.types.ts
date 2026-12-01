export type XmassBifurcationMode = '8x8' | '2x4x4' | '4x2x2';
export type XmassWireFormat = 'ci16' | 'ci16@ci12';
export type XmassSyncMode = 'all' | '1pps' | 'sysref' | 'sysref+gen' | 'rx' | 'tx' | 'any' | 'none' | 'off';
export type XmassRefclkPath = 'internal' | 'external';
export type XmassCalPath = 0 | 1 | 2 | 3 | 4; // 0: Normal, 1: LO, 2: NOISE, 3: LO_LNA3, 4: NOISE_LNA3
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
    bdistrib: boolean;        // Enable OUT_REF_B and OUT_SYSREF_B for 4 sync boards
    blocal: boolean;          // Enable local PPS and REF distribution
    rfCalDstSel: 0 | 1;       // 0: RF_CAL_EXT (general RX port), 1: RF_CAL_INT (LNA3 port)
    rfCalSrcSel: 0 | 1;       // 0: RF_LO_SRC (from LMK), 1: RF_NOISE_SRC (from NOISE GEN)
    gpsPwren: boolean;        // Enable GPS module and DC-bias
    lmkSyncn: boolean;        // LMK05318B SYNC_N port
    sysref1ppsSel: 0 | 1;     // 0: LMK_1PPS, 1: From SDR_A
    enLmx: boolean;           // Enable LMK05318B
}

export interface XmassCtrlP1 {
    rfEn: boolean;            // Physical Power Amplifiers enable
    rfCalSw: 0 | 1;           // 0: RF cal source as FB, 1: xSDR TX as FB
    rfLbSw: 0 | 1;            // 0: Normal operation, 1: TX -> RX internal loopback
    rfNoiseEn: boolean;       // Enable 14V generator for Zener noise source
    sysrefGpsrxSel: 0 | 1;    // 0: TX_SYSREF_MUX -> CLK_SYSREF_OUT, 1: -> GPS_RX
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

export interface XmassSpectrumStreamState {
    active: boolean;
    slot: XmassSlotId;
    channel: 'rx' | 'tx';
    source: 'xmass';
    fps: number;
    sessionId?: string | null;
}

export interface XmassBoardState {
    stateVersion: number;
    safetyEpoch: number;
    lastCommandId: string | null;
    mode: 'hardware' | 'standby';
    hardwareDetectedCount: number;
    detectedNodes: string[];
    tools: {
        usdrDmCreate: boolean;
        usdrRegisters: boolean;
        soapySdrUtil: boolean;
    };
    paHardwareControlImplemented: boolean;
    paHardwareControlNote: string;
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
    spectrumStream: XmassSpectrumStreamState;
    lastCommandPreview: string;
    commandHistory: XmassCommandLogEntry[];
    lastCalAudit: XmassCalAuditResult | null;
}

export interface UpdateXmassBoardInput {
    expectedVersion?: number;
    commandId?: string;
    bifurcation?: XmassBifurcationMode;
    wireFormat?: XmassWireFormat;
    syncMode?: XmassSyncMode;
    refclkPath?: XmassRefclkPath;
    refclkFreqHz?: number;
    calPath?: XmassCalPath;
    calFreqHz?: number;
    rfContainmentConfirmed?: boolean;
    p0?: Partial<XmassCtrlP0>;
    p1?: Partial<XmassCtrlP1>;
}

export interface UpdateXmassSlotInput {
    expectedVersion?: number;
    commandId?: string;
    enabled?: boolean;
    role?: XmassSlotRole;
    rxFreqHz?: number;
    txFreqHz?: number;
    sampleRateHz?: number;
    bandwidthHz?: number;
    rxGainLnaDb?: number;
    rxGainPgaDb?: number;
    rxGainVgaDb?: number;
    txGainDb?: number;
    txEnabled?: boolean;
}
