import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * Strict FIFO per-resource async mutex so overlapping configuration, start/stop,
 * discovery, and calibration mutations on a hardware service never interleave.
 */
export class AsyncResourceSerializer {
    private tail: Promise<void> = Promise.resolve();

    async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
        const prev = this.tail;
        let release!: () => void;
        this.tail = new Promise<void>((resolve) => {
            release = resolve;
        });

        await prev;
        try {
            return await fn();
        } finally {
            release();
        }
    }
}

/**
 * Monotonic per-service state revision tracker with optional optimistic concurrency
 * (`expectedVersion`) enforcement for authoritative state reconciliation.
 */
export class StateVersionTracker {
    private version = 1;
    private lastCmdId: string | null = null;
    private lastUpdatedMs: number = Date.now();

    get current(): number {
        return this.version;
    }

    get lastCommandId(): string | null {
        return this.lastCmdId;
    }

    get updatedAtMs(): number {
        return this.lastUpdatedMs;
    }

    assertExpectedVersion(expectedVersion: unknown, resourceLabel: string): void {
        if (expectedVersion === undefined || expectedVersion === null) return;
        const parsed = Number(expectedVersion);
        if (!Number.isInteger(parsed) || parsed < 1) {
            throw new ConflictException({
                statusCode: 409,
                code: 'INVALID_EXPECTED_VERSION',
                resource: resourceLabel,
                expectedVersion,
                currentStateVersion: this.version,
                message: `Invalid expectedVersion for ${resourceLabel}; current stateVersion is ${this.version}`,
            });
        }
        if (parsed !== this.version) {
            throw new ConflictException({
                statusCode: 409,
                code: 'STALE_STATE_VERSION',
                resource: resourceLabel,
                expectedVersion: parsed,
                currentStateVersion: this.version,
                message: `Stale ${resourceLabel} command rejected (expected stateVersion ${parsed}, authoritative stateVersion is ${this.version}). Reconcile latest state before retrying.`,
            });
        }
    }

    bump(commandId?: string): number {
        this.version += 1;
        this.lastUpdatedMs = Date.now();
        if (typeof commandId === 'string' && commandId.trim()) {
            this.lastCmdId = commandId.trim().slice(0, 128);
        }
        return this.version;
    }
}

let sessionCounter = 0;

export function generateRuntimeSessionId(prefix: string): string {
    const clean = prefix.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'sess';
    const shortUuid = randomUUID().replace(/-/g, '').slice(0, 8);
    return `${clean}-${++sessionCounter}-${shortUuid}`;
}
