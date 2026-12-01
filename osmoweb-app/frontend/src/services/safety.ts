import { apiFetch } from '@websdr/frontend-core';

export interface BusThermalRecord {
    bus: string;
    tempC: number;
    maxTempC: number;
    state: 'nominal' | 'warn' | 'critical';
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
    stateVersion?: number;
    safetyEpoch?: number;
    estopInProgress?: boolean;
    pendingTeardownHandlers?: string[];
    lastEstopAt?: string | null;
    lastHandlerErrors?: SafetyHandlerErrorRecord[];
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

export async function fetchSafetyStatus(): Promise<HardwareSafetyStatus> {
    return apiFetch('/api/v1/safety/status', { method: 'GET' }) as Promise<HardwareSafetyStatus>;
}

export async function triggerHardwareEstop(reason?: string): Promise<HardwareSafetyStatus> {
    return apiFetch('/api/v1/safety/estop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reason ? { reason } : {}),
    }) as Promise<HardwareSafetyStatus>;
}

export async function clearHardwareSafetyLatch(): Promise<HardwareSafetyStatus> {
    return apiFetch('/api/v1/safety/clear', { method: 'POST' }) as Promise<HardwareSafetyStatus>;
}
