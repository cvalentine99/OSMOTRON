import { computed, ref } from 'vue';
import { formatApiError } from '@/lib/obsidian';
import {
    clearHardwareSafetyLatch,
    fetchSafetyStatus,
    triggerHardwareEstop,
} from '@/services/safety';
import type { HardwareSafetyStatus } from '@/services/safety';

export type SafetyFreshness = 'unknown' | 'current' | 'stale';
export type EstopOutcomeState = 'idle' | 'pending' | 'acknowledged' | 'failed';
export type LocalStopState = 'idle' | 'pending' | 'stopped' | 'failed' | 'timed_out';

export function extractLatchTimestampMs(status: HardwareSafetyStatus | null, fallbackMs: number | null): number | null {
    if (!status || (!status.estopLatched && !status.thermalTripped)) return null;
    const match = status.recentEvents.find(
        (ev) => ev.category === 'estop' || ev.category === 'thermal',
    );
    if (match) {
        const parsed = Date.parse(match.timestamp);
        if (Number.isFinite(parsed)) return parsed;
    }
    return fallbackMs;
}

export function createSafetyController() {
    const status = ref<HardwareSafetyStatus | null>(null);
    const lastKnownStatus = ref<HardwareSafetyStatus | null>(null);
    const safetyFreshness = ref<SafetyFreshness>('unknown');
    const lastSuccessMs = ref<number | null>(null);
    const lastPollError = ref<string | null>(null);
    const latchTimestampMs = ref<number | null>(null);
    const localSafetyEpoch = ref(0);
    let lastAppliedStateVersion = 0;

    const safetyBusy = ref(false);
    const estopInFlight = ref(false);
    const estopOutcome = ref<EstopOutcomeState>('idle');
    const estopOutcomeMessage = ref<string | null>(null);
    const estopOutcomeAtMs = ref<number | null>(null);
    const localStopState = ref<LocalStopState>('idle');
    const localStopError = ref<string | null>(null);
    const clearError = ref<string | null>(null);

    let pollTimer: ReturnType<typeof setInterval> | undefined;

    const effectiveStatus = computed<HardwareSafetyStatus | null>(
        () => status.value ?? lastKnownStatus.value,
    );

    const isLatched = computed(() =>
        Boolean(effectiveStatus.value && (effectiveStatus.value.estopLatched || effectiveStatus.value.thermalTripped)),
    );

    function applyFreshStatus(next: HardwareSafetyStatus, forceAccept = false) {
        if (!forceAccept && typeof next.stateVersion === 'number' && next.stateVersion < lastAppliedStateVersion) {
            return;
        }
        if (typeof next.stateVersion === 'number') {
            lastAppliedStateVersion = Math.max(lastAppliedStateVersion, next.stateVersion);
        }
        if (typeof next.safetyEpoch === 'number' && next.safetyEpoch > localSafetyEpoch.value) {
            localSafetyEpoch.value = next.safetyEpoch;
        }
        const now = Date.now();
        status.value = next;
        lastKnownStatus.value = next;
        safetyFreshness.value = 'current';
        lastSuccessMs.value = now;
        lastPollError.value = null;
        if (next.estopLatched || next.thermalTripped) {
            latchTimestampMs.value = extractLatchTimestampMs(next, latchTimestampMs.value ?? now);
        } else {
            latchTimestampMs.value = null;
        }
    }

    async function refreshSafetyStatus(): Promise<void> {
        const pollStartEpoch = localSafetyEpoch.value;
        try {
            const next = await fetchSafetyStatus();
            // Do not let a pre-E-STOP in-flight poll overwrite a newer E-STOP epoch
            if (localSafetyEpoch.value !== pollStartEpoch && !next.estopLatched && !next.thermalTripped) {
                return;
            }
            applyFreshStatus(next);
        } catch (err) {
            lastPollError.value = formatApiError(err);
            safetyFreshness.value = lastKnownStatus.value ? 'stale' : 'unknown';
        }
    }

    async function dispatchEmergencyStop(
        reason: string,
        localCleanupFn?: () => Promise<void>,
    ): Promise<boolean> {
        if (estopInFlight.value) return false;
        localSafetyEpoch.value += 1;
        estopInFlight.value = true;
        safetyBusy.value = true;
        clearError.value = null;
        estopOutcome.value = 'pending';
        estopOutcomeMessage.value = 'Dispatching backend Hardware E-STOP...';
        estopOutcomeAtMs.value = Date.now();

        // Fire local worker cleanup strictly in parallel with a 3s settle guard so a rejecting
        // or never-settling local stop can NEVER block or suppress backend E-STOP dispatch.
        if (localCleanupFn) {
            localStopState.value = 'pending';
            localStopError.value = null;
            const localTimeoutMs = 3000;
            const timeoutPromise = new Promise<'timed_out'>((resolve) =>
                setTimeout(() => resolve('timed_out'), localTimeoutMs),
            );
            void Promise.race([
                localCleanupFn().then(() => 'stopped' as const),
                timeoutPromise,
            ])
                .then((res) => {
                    if (res === 'timed_out') {
                        localStopState.value = 'timed_out';
                        localStopError.value = `Local worker stop did not settle within ${localTimeoutMs}ms`;
                    } else {
                        localStopState.value = 'stopped';
                    }
                })
                .catch((err) => {
                    localStopState.value = 'failed';
                    localStopError.value = formatApiError(err);
                });
        } else {
            localStopState.value = 'idle';
            localStopError.value = null;
        }

        // Dispatch backend E-STOP immediately and independently
        try {
            const next = await triggerHardwareEstop(reason);
            applyFreshStatus(next);
            estopOutcome.value = 'acknowledged';
            estopOutcomeMessage.value = 'Backend Hardware E-STOP acknowledged and latched.';
            estopOutcomeAtMs.value = Date.now();
            return true;
        } catch (err) {
            const msg = formatApiError(err);
            estopOutcome.value = 'failed';
            estopOutcomeMessage.value = `Backend E-STOP failed: ${msg}`;
            estopOutcomeAtMs.value = Date.now();
            safetyFreshness.value = lastKnownStatus.value ? 'stale' : 'unknown';
            lastPollError.value = msg;
            return false;
        } finally {
            estopInFlight.value = false;
            safetyBusy.value = false;
        }
    }

    async function requestLatchClear(confirmedByOperator: boolean): Promise<{ ok: boolean; error?: string }> {
        if (!confirmedByOperator) {
            const msg = 'Explicit operator verification is required before clearing a safety latch.';
            clearError.value = msg;
            return { ok: false, error: msg };
        }
        if (safetyBusy.value) {
            return { ok: false, error: 'Safety action already in progress.' };
        }
        safetyBusy.value = true;
        clearError.value = null;
        try {
            const next = await clearHardwareSafetyLatch();
            applyFreshStatus(next);
            estopOutcome.value = 'idle';
            estopOutcomeMessage.value = null;
            return { ok: true };
        } catch (err) {
            const msg = formatApiError(err);
            clearError.value = msg;
            return { ok: false, error: msg };
        } finally {
            safetyBusy.value = false;
        }
    }

    function startPolling(intervalMs = 5000) {
        stopPolling();
        void refreshSafetyStatus();
        pollTimer = setInterval(() => void refreshSafetyStatus(), intervalMs);
    }

    function stopPolling() {
        if (pollTimer !== undefined) {
            clearInterval(pollTimer);
            pollTimer = undefined;
        }
    }

    return {
        status,
        lastKnownStatus,
        effectiveStatus,
        safetyFreshness,
        lastSuccessMs,
        lastPollError,
        latchTimestampMs,
        localSafetyEpoch,
        isLatched,
        safetyBusy,
        estopInFlight,
        estopOutcome,
        estopOutcomeMessage,
        estopOutcomeAtMs,
        localStopState,
        localStopError,
        clearError,
        refreshSafetyStatus,
        dispatchEmergencyStop,
        requestLatchClear,
        startPolling,
        stopPolling,
    };
}
