export type ThermalState = 'nominal' | 'warn' | 'critical';

export interface BusThermalRecord {
    bus: string;
    tempC: number;
    maxTempC: number;
    state: ThermalState;
    source: string;
    updatedAt: string;
}

export interface SafetyAuditEvent {
    id: number;
    timestamp: string;
    severity: 'info' | 'warn' | 'critical';
    category: 'firewall' | 'interlock' | 'thermal' | 'estop' | 'readback';
    message: string;
}

export interface SafetyHandlerErrorRecord {
    handler: string;
    error: string;
}

export interface HardwareSafetyStatus {
    stateVersion: number;
    safetyEpoch: number;
    estopInProgress: boolean;
    pendingTeardownHandlers: string[];
    lastEstopAt: string | null;
    lastHandlerErrors: SafetyHandlerErrorRecord[];
    safeRxOnly: boolean;
    maxTxGainDb: number;
    thermalWarnC: number;
    thermalCutoffC: number;
    estopLatched: boolean;
    thermalTripped: boolean;
    tripReason: string | null;
    txAllowed: boolean;
    busTemps: BusThermalRecord[];
    activeBusClaims: Array<{ bus: string; owner: string }>;
    firewallAllowedCount: number;
    firewallBlockedCount: number;
    recentEvents: SafetyAuditEvent[];
}
