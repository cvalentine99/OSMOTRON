import { downloadFile } from '@websdr/frontend-core/utils';
import { DEFAULT_RX_GAIN_DB, DEFAULT_TX_GAIN_DB } from '@/osmo/osmoTrxWorker';
import type { OsmoTrxWorkerParams, OsmoWSUrls } from '@/osmo/osmoTrxWorker';
import { StreamMeter } from '@websdr/frontend-core/telemetry';
import { PromiseHelper } from '@websdr/core/utils';
import type { JournalLogItem } from '@websdr/core/utils';
import type { SpectrumFrame } from '@/osmo/iqSpectrum';

export type BtsStatsGroup = 'stats' | 'rate-counters' | 'bts' | 'trx' | 'transceiver' | 'websdr';

let osmoTrxManager: OsmoTrxManager | undefined = undefined;

export function getOsmoTrxManagerInstance(params: Partial<OsmoTrxManagerParams> = OsmoTrxManagerInitialParams): OsmoTrxManager {
    if (osmoTrxManager === undefined) {
        osmoTrxManager = new OsmoTrxManagerWorker(params);
    }
    if (osmoTrxManager === undefined) throw new Error("osmoTrxManager can't be undefined")
    return osmoTrxManager;
}

export abstract class OsmoTrxManager {
    protected _streamMeterData: StreamMeter | undefined = undefined;
    protected _rxGain: number = DEFAULT_RX_GAIN_DB;
    protected _txGain: number = DEFAULT_TX_GAIN_DB;
    onWriteLog: (msg: string) => void = (msg: string) => { };
    onLog: (log: JournalLogItem) => void = (log: JournalLogItem) => { };
    onChangeParameter: (param: string, value: any) => void = (param: string, value: any) => { };
    onError: (err: Error) => void = (_err: Error) => { };
    onSpectrumFrame: (frame: SpectrumFrame) => void = (_frame: SpectrumFrame) => { };

    get rxGain(): number {
        return this._rxGain;
    }

    get txGain(): number {
        return this._txGain;
    }

    async setRxGain(gain: number): Promise<void> {
        await this.setParameter('rx_gain', gain);
    }

    async setTxGain(gain: number): Promise<void> {
        await this.setParameter('tx_gain', gain);
    }

    abstract open_bts(bts: number, band: string, arfcn: number, ip_access_uid: string, osmux_port: number): Promise<number>;
    abstract open_usb(vendorId?: number, productId?: number): Promise<number>;
    abstract open_ws(urls: Partial<OsmoWSUrls>): Promise<boolean>;
    abstract close(): Promise<void>;
    abstract getBtsStats(group: BtsStatsGroup): Promise<string>;
    abstract setParameter(param: string, value: any): Promise<void>;
    abstract getParameter(param: string): Promise<any>;
    abstract startWorker(params: Partial<OsmoTrxWorkerParams>): Promise<void>;
    abstract stopWorker(): Promise<void>;
    abstract start(): Promise<void>;
    abstract stop(): Promise<void>;
}

export class OsmoTrxManagerWorker extends OsmoTrxManager {
    protected _worker?: Worker;
    protected _promiseHelper: PromiseHelper = new PromiseHelper();
    protected _pendingIds: Set<number> = new Set();
    protected _onWorkerMessage: (...args: any[]) => void;
    protected _onWorkerError: (...args: any[]) => void;

    constructor(params: Partial<OsmoTrxManagerParams> = OsmoTrxManagerInitialParams) {
        super();
        this._onWorkerMessage = this.onWorkerMessage.bind(this);
        this._onWorkerError = this.onWorkerError.bind(this);
        this._streamMeterData = params.streamMeterData ?? OsmoTrxManagerInitialParams.streamMeterData;
    }

    protected createRequest<T>(): [number, Promise<T>] {
        const [id, ret] = this._promiseHelper.createPromise<T>();
        this._pendingIds.add(id);
        return [id, ret];
    }

    protected rejectAllPending(err: Error): void {
        for (const id of Array.from(this._pendingIds)) {
            const pending = this._promiseHelper.getPromise(id);
            this._pendingIds.delete(id);
            this._promiseHelper.deletePromise(id);
            if (pending) {
                this._promiseHelper.promiseReject(pending, err);
            }
        }
    }

    async open_bts(bts: number, band: string, arfcn: number, ip_access_uid: string, osmux_port: number): Promise<number> {
        if (!this._worker) {
            await this.startWorker();
            if (!this._worker) throw new Error('OsmoTrxManager: error creating worker');
        }
        const [id, ret] = this.createRequest<number>();
        this._worker.postMessage({ type: 'OPEN_BTS', id: id, bts: bts, band: band, arfcn: arfcn, ip_access_uid: ip_access_uid, osmux_port: osmux_port });
        return ret;
    }


    async open_usb(vendorId?: number, productId?: number): Promise<number> {
        if (vendorId === undefined || productId === undefined) return -1;
        if (!this._worker) {
            await this.startWorker();
            if (!this._worker) throw new Error('OsmoTrxManager: error creating worker');
        }
        const [id, ret] = this.createRequest<number>();
        this._worker.postMessage({ type: 'OPEN_USB', id: id, vendorId: vendorId, productId: productId });
        return ret;
    }

    async open_ws(urls: Partial<OsmoWSUrls>): Promise<boolean> {
        if (urls === undefined) return false;
        if (!this._worker) {
            await this.startWorker();
            if (!this._worker) throw new Error('OsmoTrxManager: error creating worker');
        }
        const [id, ret] = this.createRequest<boolean>();
        this._worker.postMessage({ type: 'OPEN_WS', id: id, urls: JSON.stringify(urls) });
        return ret;
    }

    async close_usb(): Promise<void> {
        if (!this._worker) return;
        const [id, ret] = this.createRequest<void>();
        this._worker.postMessage({ type: 'CLOSE_USB', id: id });
        return ret;
    }

    async close_ws(): Promise<void> {
        if (!this._worker) return;
        const [id, ret] = this.createRequest<void>();
        this._worker.postMessage({ type: 'CLOSE_WS', id: id });
        return ret;
    }

    async close(): Promise<void> {
        if (!this._worker) return;
        const [id, ret] = this.createRequest<void>();
        this._worker.postMessage({ type: 'CLOSE', id: id });
        return ret;
    }

    async getBtsStats(group: BtsStatsGroup): Promise<string> {
        if (!this._worker) throw new Error('OsmoTrxManager: worker is not running');
        const [id, ret] = this.createRequest<string>();
        this._worker.postMessage({ type: 'GET_BTS_STATS', id: id, group });
        return ret;
    }

    async setParameter(param: string, value: any): Promise<void> {
        if (!this._worker) throw new Error('OsmoTrxManager: worker is not running');
        const [id, ret] = this.createRequest<void>()
        this._worker.postMessage({ type: 'SET_PARAMETER', id: id, param: param, value: JSON.stringify(value) });
        return ret;
    }

    async getParameter(param: string): Promise<any> {
        if (!this._worker) throw new Error('OsmoTrxManager: worker is not running');
        const [id, ret] = this.createRequest<any>();
        this._worker.postMessage({ type: 'GET_PARAMETER', id: id, param: param });
        return ret;
    }

    async start(params: Partial<OsmoTrxWorkerParams> = {}): Promise<void> {
        if (!this._worker) throw new Error('OsmoTrxManager: worker is not running');
        const [id, ret] = this.createRequest<void>()
        this._worker.postMessage({ type: 'START', id: id, config: JSON.stringify(params) });
        return ret;
    }

    async stop(): Promise<void> {
        if (!this._worker) throw new Error('OsmoTrxManager: worker is not running');
        const [id, ret] = this.createRequest<void>()
        this._worker.postMessage({ type: 'STOP', id: id });
        return ret;
    }

    async startWorker(params: Partial<OsmoTrxWorkerParams> = {}): Promise<void> {
        if (this._worker !== undefined) {
            const prevWorker = this._worker;
            this._worker = undefined;
            prevWorker.removeEventListener?.('message', this._onWorkerMessage);
            prevWorker.removeEventListener?.('error', this._onWorkerError);
            prevWorker.terminate();
            this.rejectAllPending(new Error('OsmoTrxManager: worker restarted'));
        }
        this._worker = new Worker(new URL('./osmoTrx.worker.js', import.meta.url), { type: 'module' });
        this._worker.addEventListener('message', this._onWorkerMessage);
        this._worker.addEventListener('error', this._onWorkerError);
        return this.start(params);
    }

    async stopWorker(): Promise<void> {
        if (this._worker !== undefined) {
            const worker = this._worker;
            const [id, ret] = this.createRequest<void>()
            worker.postMessage({ type: 'STOP', id: id });
            try {
                await ret;
            } finally {
                worker.removeEventListener?.('message', this._onWorkerMessage);
                worker.removeEventListener?.('error', this._onWorkerError);
                worker.terminate();
                this._worker = undefined;
                this.rejectAllPending(new Error('OsmoTrxManager: worker stopped'));
            }
        }
    }

    protected onWorkerMessage(event: Event) {
        const msg = (event as MessageEvent).data;
        if (globalThis.debug_mode) console.log('Message from OsmoTrxWorker', msg)
        let promise = undefined;
        if (typeof msg.id === 'number') promise = this._promiseHelper.getPromise(msg.id);
        switch (msg.type) {
            case 'WRITE_LOG':
                this.onWriteLog(msg.msg);
                break;
            case 'LOG':
                this.onLog(msg.log);
                break;
            case 'WRITE':
                downloadFile(msg.buffer, 'write2usb.bin');
                break;
            case 'METER_DATA':
                if (this._streamMeterData !== undefined) {
                    const meter = JSON.parse(msg.value);
                    if (meter._state !== undefined) {
                        this._streamMeterData.update(meter._state);
                    } else {
                        delete meter['config'];
                        Object.assign(this._streamMeterData, meter);
                        this._streamMeterData.flush();
                    }
                }
                break;
            case 'PARAM_CHANGED':
                if (msg.param === 'rx_gain' && typeof msg.value === 'number') this._rxGain = msg.value;
                if (msg.param === 'tx_gain' && typeof msg.value === 'number') this._txGain = msg.value;
                this.onChangeParameter(msg.param, msg.value);
                break;
            case 'SPECTRUM_FRAME':
                if (msg.frame) {
                    this.onSpectrumFrame(msg.frame as SpectrumFrame);
                }
                break;
            case 'START':
            case 'STOP':
                this.onChangeParameter('worker_started', msg.type === 'START' ? true : false);
                // Fall through to complete the request promise.
            case 'OPEN_USB':
            case 'OPEN_BTS':
            case 'OPEN_WS':
            case 'CLOSE':
            case 'CLOSE_USB':
            case 'CLOSE_WS':
            case 'GET_BTS_STATS':
            case 'SET_PARAMETER':
            case 'GET_PARAMETER':
                if (promise) {
                    if (msg.res === 'ok') {
                        this._promiseHelper.promiseResolve(promise, msg.ret);
                    } else {
                        this._promiseHelper.promiseReject(promise, msg.err);
                    }
                }
                break;
            default:
                console.error('OsmoTrxManager: Unknown message', msg, 'was received')
        }
        if (promise !== undefined) {
            this._pendingIds.delete(msg.id);
            this._promiseHelper.deletePromise(msg.id);
        }
    }

    protected onWorkerError(evt: Event) {
        const event: ErrorEvent = evt as ErrorEvent;
        console.error('OsmoTrx: Worker error: ', event);
        const error = new Error(event?.message ? `OsmoTrx: Worker error: ${event.message}` : 'OsmoTrx: Worker error');
        this.rejectAllPending(error);
        this.onError(error);
    }

}

export interface OsmoTrxManagerParams {
    streamMeterData?: StreamMeter;
}

export const OsmoTrxManagerInitialParams: OsmoTrxManagerParams = {
    streamMeterData: undefined,
}
