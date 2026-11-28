import type { BtsState } from '@osmoweb/vue3-components';
import type { HardwareSafetyStatus } from '@/services/safety';
import type { GsmReadinessResult } from '@/types/console';

export interface GsmReadinessInput {
    running: boolean;
    busy: boolean;
    workerInitializing: boolean;
    workerReady: boolean;
    workerError: string | null;
    deviceSelected: boolean;
    deviceName: string;
    btsState: BtsState;
    rfSafetyConfirmed: boolean;
    safetyStatus: HardwareSafetyStatus | null;
}

/**
 * Single authoritative readiness evaluator shared by the GSM pre-flight setup helper
 * and the BtsControlPanel Start Transceiver button so both always agree on blockers.
 */
export function computeGsmReadiness(input: GsmReadinessInput): GsmReadinessResult {
    const blockingReasons: string[] = [];

    if (input.safetyStatus?.estopLatched || input.safetyStatus?.thermalTripped) {
        blockingReasons.push('Hardware safety latch active — recover latch before starting GSM TX');
    }
    if (input.safetyStatus?.safeRxOnly) {
        blockingReasons.push('Backend RX-only lock active (OSMOTRON_SAFE_RX_ONLY=true)');
    }
    if (input.busy) {
        blockingReasons.push('BTS transceiver transition in progress');
    }
    if (input.workerInitializing) {
        blockingReasons.push('Blocked: GSM WASM TRX worker is still initializing');
    } else if (!input.workerReady) {
        blockingReasons.push(
            input.workerError
                ? `Blocked: GSM WASM worker unavailable (${input.workerError})`
                : 'Blocked: GSM WASM worker is not ready',
        );
    }
    if (!input.deviceSelected) {
        blockingReasons.push('Select a Wavelet uSDR WebUSB device');
    }
    if (input.btsState === 'not-configured') {
        blockingReasons.push('Configure a valid GSM band and ARFCN');
    }
    if (!input.rfSafetyConfirmed) {
        blockingReasons.push('Confirm RF shielding or ≥30–60 dB inline attenuation');
    }

    const ready = input.running ? !input.busy : blockingReasons.length === 0;
    const primaryBlocker = input.running
        ? null
        : (blockingReasons[0] ?? null);

    return {
        ready,
        primaryBlocker,
        blockingReasons,
        steps: [
            {
                id: 'device',
                label: 'USB Hardware',
                complete: input.deviceSelected,
                active: !input.deviceSelected,
                blocked: false,
                detail: input.deviceSelected
                    ? `uSDR bound (${input.deviceName || 'USB 3727:1001'})`
                    : 'Select Wavelet uSDR via WebUSB',
            },
            {
                id: 'containment',
                label: 'RF Containment',
                complete: input.rfSafetyConfirmed,
                active: input.deviceSelected && !input.rfSafetyConfirmed,
                blocked: Boolean(input.safetyStatus?.safeRxOnly),
                detail: input.rfSafetyConfirmed
                    ? 'RF containment confirmed for session'
                    : 'Confirm shield / ≥30–60 dB attenuator',
            },
            {
                id: 'worker',
                label: 'WASM TRX & Launch',
                complete: input.running || ready,
                active: input.deviceSelected && input.rfSafetyConfirmed && !ready,
                blocked: !input.workerReady || input.workerInitializing || Boolean(input.safetyStatus?.estopLatched || input.safetyStatus?.thermalTripped || input.safetyStatus?.safeRxOnly),
                detail: input.running
                    ? 'GSM transceiver running'
                    : (primaryBlocker ?? 'Ready — Click Start Transceiver'),
            },
        ],
    };
}
