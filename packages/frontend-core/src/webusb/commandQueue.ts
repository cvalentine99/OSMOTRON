const debug_command_queue = false;

/**
 * Command queue item
 */
export interface CommandRequest<T = Record<string, any>> {
    req: T;
    resolve?: (rep: Record<string, any>) => void;
    reject?: (err: any) => void;
}

interface QueueEntry {
    run: () => Promise<void>;
    cancel: (reason: Error) => void;
}

/**
 * Simple command queue that serially processes JSON commands and custom
 * async tasks via a FIFO queue. Serializing WASM/Asyncify operations
 * prevents Emscripten Asyncify re-entrancy crashes.
 */
export class CommandQueue {
    private _queue: QueueEntry[] = [];
    private _running = false;
    private _maxSize: number;
    private _handler: (req: Record<string, any>) => Promise<Record<string, any>>;

    constructor(handler: (req: Record<string, any>) => Promise<Record<string, any>>, size: number = 100) {
        this._maxSize = size > 0 ? size : 100;
        this._handler = handler;
    }

    push(req: Record<string, any>): Promise<Record<string, any>> {
        if (this._queue.length >= this._maxSize) {
            return Promise.reject(new Error(`CommandQueue: queue full (max ${this._maxSize})`));
        }
        return new Promise<Record<string, any>>((resolve, reject) => {
            this._queue.push({
                run: async () => {
                    try {
                        const rep = await this._handler(req);
                        if (rep && (rep as any)['error'] !== undefined) {
                            const err = (rep as any)['error'];
                            const errmsg = `CommandQueue: Reply to command '${JSON.stringify(req)}' contains error: ${err}`;
                            if (debug_command_queue) console.error(errmsg);
                            reject(errmsg);
                        } else {
                            if (debug_command_queue) console.log('CommandQueue: Command', JSON.stringify(req), '=>', JSON.stringify(rep));
                            resolve(rep);
                        }
                    } catch (err) {
                        const errmsg = `CommandQueue: Reply to command '${JSON.stringify(req)}' exception: ${err}`;
                        if (debug_command_queue) console.error(errmsg);
                        reject(errmsg);
                    }
                },
                cancel: (reason: Error) => reject(reason),
            });
            void this._run();
        });
    }

    /**
     * Enqueue an arbitrary async task (e.g. WASM init_lib, close_device,
     * send_debug_command) to execute strictly serially with queued commands.
     */
    enqueue<T>(task: () => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            this._queue.push({
                run: async () => {
                    try {
                        resolve(await task());
                    } catch (err) {
                        reject(err);
                    }
                },
                cancel: (reason: Error) => reject(reason),
            });
            void this._run();
        });
    }

    clear() {
        const pending = this._queue.splice(0, this._queue.length);
        const reason = new Error('CommandQueue cleared');
        for (const entry of pending) {
            entry.cancel(reason);
        }
    }

    private async _run() {
        if (this._running) return;
        this._running = true;
        try {
            while (this._queue.length > 0) {
                const entry = this._queue.shift();
                if (entry) {
                    await entry.run();
                }
            }
        } finally {
            this._running = false;
            if (this._queue.length > 0) {
                void this._run();
            }
        }
    }
}
