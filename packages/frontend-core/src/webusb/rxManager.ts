import type { RxHandler } from "./webUsbBase";

export function isFatalUsbError(err: unknown): boolean {
    if (!err) return false;
    const name = typeof err === 'object' && 'name' in err ? String((err as any).name) : '';
    if (name === 'NotFoundError' || name === 'InvalidStateError' || name === 'SecurityError') {
        return true;
    }
    const msg = typeof err === 'object' && 'message' in err
        ? String((err as any).message)
        : String(err);
    return /disconnect|not\s+found|device\s+(is\s+)?(closed|disconnected|not\s+defined|not\s+open|unavailable)|no\s+such\s+device|enodev|LIBUSB_ERROR_NO_DEVICE/i.test(msg);
}

export interface RxManagerErrorOptions {
    onError?: (err: unknown) => void;
    maxConsecutiveErrors?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
}

/**
 * RxManager runs a continuous receive loop. It supports limiting the number
 * of outstanding concurrent `receiveFn` calls to avoid creating an unbounded
 * number of pending promises (which can exhaust memory/stack when receiveFn
 * resolves synchronously), and applies bounded backoff + fatal-disconnect stop
 * so USB errors never spin the CPU.
 */
export class RxManager {
    static MAX_RECV_DATA_REQUEST = 256; // Maximum number of concurrent RX requests queued to the device.
    static DEFAULT_MAX_CONSECUTIVE_ERRORS = 10;
    static DEFAULT_BASE_BACKOFF_MS = 10;
    static DEFAULT_MAX_BACKOFF_MS = 250;

    private _receiveFn: (len: number) => Promise<USBInTransferResult | undefined>;
    private _decodeFn: (data: DataView, samples: number, opts?: any) => Promise<any>;
    private _getPacketSize: (samples: number) => number;
    private _warmupPackets: number;
    private _running = false;
    private _handler?: RxHandler;
    private _onError?: (err: unknown) => void;
    private _maxConsecutiveErrors: number;
    private _baseBackoffMs: number;
    private _maxBackoffMs: number;
    private _currentWarmup = 0;
    private _samplesPerRequest = 0;

    // concurrency control
    private _maxOutstanding: number;
    private _outstanding = 0;
    private _gate: Promise<void> | null = null;
    private _gateResolve: (() => void) | null = null;

    // error backoff timer control
    private _backoffTimer: ReturnType<typeof setTimeout> | null = null;
    private _backoffResolve: (() => void) | null = null;

    constructor(
        receiveFn: (len: number) => Promise<USBInTransferResult | undefined>,
        decodeFn: (data: DataView, samples: number, opts?: any) => Promise<any>,
        getPacketSize: (samples: number) => number,
        warmupPackets?: number,
        maxOutstandingRequests?: number,
        errorOptions?: RxManagerErrorOptions,
    ) {
        this._receiveFn = receiveFn;
        this._decodeFn = decodeFn;
        this._getPacketSize = getPacketSize;
        this._warmupPackets = warmupPackets ?? 0;
        this._currentWarmup = this._warmupPackets;
        this._maxOutstanding = maxOutstandingRequests && maxOutstandingRequests > 0 ? maxOutstandingRequests : RxManager.MAX_RECV_DATA_REQUEST;
        this._onError = errorOptions?.onError;
        this._maxConsecutiveErrors = errorOptions?.maxConsecutiveErrors && errorOptions.maxConsecutiveErrors > 0
            ? errorOptions.maxConsecutiveErrors
            : RxManager.DEFAULT_MAX_CONSECUTIVE_ERRORS;
        this._baseBackoffMs = errorOptions?.baseBackoffMs !== undefined && errorOptions.baseBackoffMs >= 0
            ? errorOptions.baseBackoffMs
            : RxManager.DEFAULT_BASE_BACKOFF_MS;
        this._maxBackoffMs = errorOptions?.maxBackoffMs !== undefined && errorOptions.maxBackoffMs >= 0
            ? errorOptions.maxBackoffMs
            : RxManager.DEFAULT_MAX_BACKOFF_MS;
    }

    /** Set an optional callback invoked when RX transfer/decode errors occur. */
    setErrorHandler(onError?: (err: unknown) => void) {
        this._onError = onError;
    }

    /** Set the number of initial packets to discard (e.g. to allow AGC to settle). This also resets the current warmup counter to this value. */
    setWarmup(n: number) {
        this._warmupPackets = n;
        this._currentWarmup = n;
    }

    /** Wait until there is a free slot to send the next receive request, if the number of outstanding requests has reached the maximum. */
    private _waitForSlot(): Promise<void> | void {
        if (this._outstanding < this._maxOutstanding) return;
        if (!this._gate) {
            this._gate = new Promise<void>(r => { this._gateResolve = r; });
        }
        return this._gate;
    }

    /** Release a slot when a receive request completes, allowing the next one to be sent. */
    private _releaseSlot() {
        this._outstanding = Math.max(0, this._outstanding - 1);
        if (this._gateResolve) {
            const resolve = this._gateResolve;
            this._gate = null;
            this._gateResolve = null;
            resolve();
        }
    }

    private _sleepBackoff(ms: number): Promise<void> {
        if (ms <= 0) return Promise.resolve();
        return new Promise<void>(resolve => {
            this._backoffResolve = resolve;
            this._backoffTimer = setTimeout(() => {
                this._backoffTimer = null;
                this._backoffResolve = null;
                resolve();
            }, ms);
        });
    }

    private _cancelBackoff() {
        if (this._backoffTimer !== null) {
            clearTimeout(this._backoffTimer);
            this._backoffTimer = null;
        }
        if (this._backoffResolve) {
            const resolve = this._backoffResolve;
            this._backoffResolve = null;
            resolve();
        }
    }

    /** Start the receive loop with the given handler and number of samples per request. The handler will be called with decoded data for each received packet (except for warmup packets). */
    async start(samples: number, handler: RxHandler) {
        if (this._running) return;
        this._running = true;
        this._handler = handler;
        this._samplesPerRequest = samples;
        const bsz = this._getPacketSize(this._samplesPerRequest);
        let consecutiveErrors = 0;

        while (this._running) {
            try {
                while (this._outstanding >= this._maxOutstanding) {
                    await this._waitForSlot();
                    if (!this._running) return;
                }
                this._outstanding++;
                try {
                    const res = await this._receiveFn(bsz);
                    if (!this._running) break;
                    if (!res || res.status !== 'ok' || !res.data) {
                        throw new Error(`RxManager.submitRxPacket: Error: ${res?.status}`);
                    }
                    const decoded = await this._decodeFn(res.data, this._samplesPerRequest, {});
                    consecutiveErrors = 0;
                    if (this._currentWarmup > 0) {
                        this._currentWarmup--;
                        continue;
                    }
                    this._handler?.(decoded);
                } finally {
                    this._releaseSlot();
                }
            } catch (err) {
                if (!this._running) break;
                consecutiveErrors++;
                this._onError?.(err);
                if (isFatalUsbError(err) || consecutiveErrors >= this._maxConsecutiveErrors) {
                    this._running = false;
                    break;
                }
                const delayMs = Math.min(
                    this._maxBackoffMs,
                    this._baseBackoffMs * Math.pow(2, Math.min(consecutiveErrors - 1, 6)),
                );
                await this._sleepBackoff(delayMs);
            }
        }
    }

    /** Stop the receive loop. Outstanding receive requests will continue to resolve, but no new ones will be sent and the handler will not be called. */
    stop() {
        this._running = false;
        this._cancelBackoff();
    }

    /** Clear the handler and reset warmup counter, but keep manager open and usable. This also wakes any blocked waitForSlot so the loop can exit if it was waiting for a slot. */
    clear() {
        this.stop();
        this._handler = undefined;
        this._currentWarmup = this._warmupPackets;
        this._outstanding = 0;
        // wake any blocked waitForSlot so the loop can exit
        if (this._gateResolve) {
            const resolve = this._gateResolve;
            this._gate = null;
            this._gateResolve = null;
            resolve();
        }
    }

    /** Permanently close the manager and reject/wake all waiters. This also clears the handler and resets warmup counter. */
    close() {
        this.clear();
    }

    /** Reopen/reset the manager so it can be reused. */
    reopen() {
        this._currentWarmup = this._warmupPackets;
        this._running = false;
    }

    /** Check if the manager is currently running. */
    isRunning(): boolean { return this._running; }
}
