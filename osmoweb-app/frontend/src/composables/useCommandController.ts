import { computed, reactive } from 'vue';
import { formatApiError } from '@/lib/obsidian';
import type { CommandRecord } from '@/types/console';

export interface RunCommandOptions<TReq, TRes> {
    label: string;
    requestedValue: TReq;
    timeoutMs?: number;
    validate?: () => string | null;
    extractAccepted?: (res: TRes) => TReq;
    verifyReadback?: (res: TRes) => { verified: boolean; observedValue?: TReq; mismatchDetail?: string };
    onAccepted?: (res: TRes) => void;
    onRejected?: (message: string) => void;
}

export interface RunCommandOutcome<TReq, TRes> {
    status: CommandRecord<TReq>['status'] | 'superseded';
    requestId: string;
    generation: number;
    result?: TRes;
    acceptedValue?: TReq;
    verifiedValue?: TReq;
    errorMessage?: string;
}

export function createCommandController() {
    const records = reactive<Record<string, CommandRecord>>({});
    const latestGeneration = new Map<string, number>();
    const settledRequestIds = new Set<string>();
    const activeCountByResource = reactive<Record<string, number>>({});

    const hasPendingCommands = computed(() =>
        Object.values(activeCountByResource).some((count) => count > 0),
    );

    function getRecord<T = unknown>(resourceKey: string): CommandRecord<T> | null {
        return (records[resourceKey] as CommandRecord<T> | undefined) ?? null;
    }

    function applyReadback<T, TObs = T>(
        resourceKey: string,
        observedValue: TObs,
        matches: (accepted: T, observed: TObs) => boolean | 'verified' | 'mismatch' | 'unverifiable',
        mismatchDetail?: string,
    ): void {
        const current = records[resourceKey] as CommandRecord<T> | undefined;
        if (!current) return;
        if (current.status !== 'acknowledged' && current.status !== 'verified' && current.status !== 'readback_mismatch') {
            return;
        }
        const expected = current.acceptedValue !== undefined ? current.acceptedValue : current.requestedValue;
        const outcome = matches(expected, observedValue);
        if (outcome === 'unverifiable') {
            records[resourceKey] = {
                ...current,
                status: 'acknowledged',
                mismatchDetail: undefined,
            };
        } else if (outcome === true || outcome === 'verified') {
            records[resourceKey] = {
                ...current,
                status: 'verified',
                verifiedValue: observedValue as unknown as T,
                mismatchDetail: undefined,
                settledAtMs: Date.now(),
            };
        } else {
            records[resourceKey] = {
                ...current,
                status: 'readback_mismatch',
                verifiedValue: observedValue as unknown as T,
                mismatchDetail: mismatchDetail ?? 'Hardware readback differs from accepted value',
                settledAtMs: Date.now(),
            };
        }
    }

    async function runGuardedCommand<TReq, TRes>(
        resourceKey: string,
        opts: RunCommandOptions<TReq, TRes>,
        executeFn: () => Promise<TRes>,
    ): Promise<RunCommandOutcome<TReq, TRes>> {
        const generation = (latestGeneration.get(resourceKey) ?? 0) + 1;
        latestGeneration.set(resourceKey, generation);
        const requestId = `${resourceKey}#${generation}-${Date.now()}`;
        const requestedAtMs = Date.now();

        records[resourceKey] = {
            requestId,
            resourceKey,
            generation,
            label: opts.label,
            status: 'requested',
            requestedValue: opts.requestedValue,
            requestedAtMs,
        };

        if (opts.validate) {
            const validationErr = opts.validate();
            if (validationErr) {
                records[resourceKey] = {
                    ...records[resourceKey]!,
                    status: 'rejected',
                    errorMessage: validationErr,
                    settledAtMs: Date.now(),
                };
                opts.onRejected?.(validationErr);
                return { status: 'rejected', requestId, generation, errorMessage: validationErr };
            }
        }

        records[resourceKey] = {
            ...records[resourceKey]!,
            status: 'pending',
        };
        activeCountByResource[resourceKey] = (activeCountByResource[resourceKey] ?? 0) + 1;

        const timeoutMs = opts.timeoutMs ?? 8000;
        let timerId: ReturnType<typeof setTimeout> | undefined;
        let didTimeout = false;

        try {
            const res = await new Promise<TRes>((resolve, reject) => {
                timerId = setTimeout(() => {
                    didTimeout = true;
                    reject(new Error(`${opts.label} timed out after ${timeoutMs} ms — outcome ambiguous`));
                }, timeoutMs);

                executeFn().then(resolve, reject);
            });

            if (timerId !== undefined) clearTimeout(timerId);

            if (settledRequestIds.has(requestId)) {
                return { status: 'superseded', requestId, generation };
            }
            settledRequestIds.add(requestId);

            // Ignore obsolete/out-of-order replies if a newer generation was issued for this resource
            if (generation < (latestGeneration.get(resourceKey) ?? 0)) {
                return { status: 'superseded', requestId, generation };
            }

            const acceptedValue = opts.extractAccepted ? opts.extractAccepted(res) : opts.requestedValue;
            if (opts.verifyReadback) {
                const rb = opts.verifyReadback(res);
                const nextStatus = rb.verified ? 'verified' : 'readback_mismatch';
                records[resourceKey] = {
                    requestId,
                    resourceKey,
                    generation,
                    label: opts.label,
                    status: nextStatus,
                    requestedValue: opts.requestedValue,
                    acceptedValue,
                    verifiedValue: rb.observedValue,
                    mismatchDetail: rb.mismatchDetail,
                    requestedAtMs,
                    settledAtMs: Date.now(),
                };
                opts.onAccepted?.(res);
                return {
                    status: nextStatus,
                    requestId,
                    generation,
                    result: res,
                    acceptedValue,
                    verifiedValue: rb.observedValue,
                };
            }

            records[resourceKey] = {
                requestId,
                resourceKey,
                generation,
                label: opts.label,
                status: 'acknowledged',
                requestedValue: opts.requestedValue,
                acceptedValue,
                requestedAtMs,
                settledAtMs: Date.now(),
            };
            opts.onAccepted?.(res);
            return { status: 'acknowledged', requestId, generation, result: res, acceptedValue };
        } catch (err) {
            if (timerId !== undefined) clearTimeout(timerId);
            if (settledRequestIds.has(requestId)) {
                return { status: 'superseded', requestId, generation };
            }
            settledRequestIds.add(requestId);

            const msg = formatApiError(err);
            if (generation < (latestGeneration.get(resourceKey) ?? 0)) {
                return { status: 'superseded', requestId, generation, errorMessage: msg };
            }

            const status = didTimeout ? 'timed_out' : 'rejected';
            records[resourceKey] = {
                requestId,
                resourceKey,
                generation,
                label: opts.label,
                status,
                requestedValue: opts.requestedValue,
                errorMessage: msg,
                requestedAtMs,
                settledAtMs: Date.now(),
            };
            opts.onRejected?.(msg);
            return { status, requestId, generation, errorMessage: msg };
        } finally {
            activeCountByResource[resourceKey] = Math.max(0, (activeCountByResource[resourceKey] ?? 1) - 1);
            if (settledRequestIds.size > 200) {
                const oldest = settledRequestIds.values().next().value;
                if (oldest) settledRequestIds.delete(oldest);
            }
        }
    }

    return {
        records,
        hasPendingCommands,
        getRecord,
        applyReadback,
        runGuardedCommand,
    };
}
