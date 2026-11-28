import { COMPLEX_INT16_SIZE, OSMO_TRX_PKT_SIZE } from '@osmoweb/core/osmo';
import { getOsmoTrxManagerInstance, OsmoTrxWorkerInitialParams } from '@osmoweb/frontend-core/osmo';
import type { BtsStatsGroup, OsmoTrxWorkerParams, OsmoWSUrls, SpectrumFrame } from '@osmoweb/frontend-core/osmo';
import type { BtsConfig } from '@osmoweb/frontend-core/services';
import type { JournalLogItem } from '@websdr/core/utils';
import { isDebugMode } from '@websdr/frontend-core/common';
import type { StreamMeter } from '@websdr/frontend-core/telemetry';

const osmoBtsTrxDebug = false;

export const RX_GAIN_MIN_DB = 0;
export const RX_GAIN_MAX_DB = 73;
export const RX_GAIN_DEFAULT_DB = 2;
export const TX_GAIN_MIN_DB = 0;
export const TX_GAIN_MAX_DB = 60;
export const TX_GAIN_DEFAULT_DB = 0;

export function clampGain(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, Math.round(value)));
}

export type { BtsStatsGroup, SpectrumFrame };

export class OsmoBtsTrx {
    static PACKET_SIZE = COMPLEX_INT16_SIZE * OSMO_TRX_PKT_SIZE;
    protected _onWriteLog: (msg: string) => void;
    protected _onLog: (log: JournalLogItem) => void;
    protected _onChangeParameter: (param: string, value: any) => void;
    protected _onWorkerError: (error: Error) => void;
    protected _onSpectrumFrame: (frame: SpectrumFrame) => void;
    protected _vendorId?: number;
    protected _productId?: number;
    protected _rxGain: number = RX_GAIN_DEFAULT_DB;
    protected _txGain: number = TX_GAIN_DEFAULT_DB;
    protected _workerStarted: boolean = false;
    onLogItem?: (log: JournalLogItem) => void;
    onParameterChange?: (param: string, value: unknown) => void;
    onError?: (error: Error) => void;
    onSpectrumFrame?: (frame: SpectrumFrame) => void;
    bts?: number;
    btsConfig?: BtsConfig;
    urls?: Partial<OsmoWSUrls>;
    streamMeterData?: StreamMeter;

    constructor(params: Partial<OsmoBtsTrxParams> = OsmoBtsTrxInitialParams) {
        this.bts = params.bts;
        this.btsConfig = params.btsConfig;
        this.urls = params.urls ?? OsmoTrxWorkerInitialParams.urls;
        this.streamMeterData = params.streamMeterData;
        if (params.rxGain !== undefined) {
            this._rxGain = clampGain(params.rxGain, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
        }
        if (params.txGain !== undefined) {
            this._txGain = clampGain(params.txGain, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
        }
        if (this.streamMeterData !== undefined) {
            getOsmoTrxManagerInstance({ streamMeterData: this.streamMeterData });
        }
        this._onWriteLog = this.onWriteLog.bind(this);
        this._onLog = this.onLog.bind(this);
        this._onChangeParameter = this.onChangeParameter.bind(this);
        this._onWorkerError = this.onWorkerError.bind(this);
        this._onSpectrumFrame = this.handleSpectrumFrame.bind(this);
    }

    get workerReady(): boolean {
        return this._workerStarted;
    }

    get rxGain(): number {
        return this._rxGain;
    }

    get txGain(): number {
        return this._txGain;
    }

    async setRxGain(gain: number): Promise<void> {
        const clamped = clampGain(gain, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
        this._rxGain = clamped;
        if (this._workerStarted) {
            await getOsmoTrxManagerInstance().setParameter('rx_gain', clamped);
        }
    }

    async setTxGain(gain: number): Promise<void> {
        const clamped = clampGain(gain, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
        this._txGain = clamped;
        if (this._workerStarted) {
            await getOsmoTrxManagerInstance().setParameter('tx_gain', clamped);
        }
    }

    async open_bts(bts: BtsConfig | undefined): Promise<number | undefined> {
        this.btsConfig = bts;
        this.bts = bts?.id;
        if (bts !== undefined) {
            return await getOsmoTrxManagerInstance().open_bts(
                bts.id,
                bts.band,
                bts.arfcn,
                bts.ipa,
                bts.osmux_port,
            );
        }
        return undefined;
    }

    async configure(params: Partial<OsmoBtsTrxParams>): Promise<void> {
        if (params.vendorId !== undefined) {
            this._vendorId = params.vendorId;
        }
        if (params.productId !== undefined) {
            this._productId = params.productId;
        }
        if (params.rxGain !== undefined) {
            await this.setRxGain(params.rxGain);
        }
        if (params.txGain !== undefined) {
            await this.setTxGain(params.txGain);
        }
        if (params.btsConfig !== undefined) {
            await this.open_bts(params.btsConfig);
        }
        if (params.urls !== undefined) {
            this.urls = params.urls;
            if (this._workerStarted) {
                await getOsmoTrxManagerInstance().setParameter('urls', this.urls);
            }
        }
    }

    async start(): Promise<void> {
        try {
            const osmoTrxManager = getOsmoTrxManagerInstance();
            if (isDebugMode() || osmoBtsTrxDebug) {
                console.log('OsmoTrx.start: startWorker', {
                    bts: this.bts,
                    urls: this.urls,
                    rxGain: this._rxGain,
                    txGain: this._txGain,
                });
            }
            if (!this.urls) {
                throw new Error('OsmoTrx: WebSocket URLs are not configured');
            }
            await osmoTrxManager.setParameter('rx_gain', this._rxGain);
            await osmoTrxManager.setParameter('tx_gain', this._txGain);
            await osmoTrxManager.open_ws(this.urls);
            const usbFd = await osmoTrxManager.open_usb(this._vendorId, this._productId);
            if (typeof usbFd === 'number' && usbFd < 0) {
                throw new Error(`Failed to open WebUSB SDR device (fd=${usbFd})`);
            }
        } catch (err) {
            console.error('OsmoTrx:', err);
            throw err;
        }
    }

    async stop(): Promise<void> {
        const osmoTrxManager = getOsmoTrxManagerInstance();
        await osmoTrxManager.close();
    }

    async getBtsStats(group: BtsStatsGroup): Promise<unknown> {
        const stats = await getOsmoTrxManagerInstance().getBtsStats(group);
        if (!stats) return null;
        try {
            return JSON.parse(stats);
        } catch {
            return stats;
        }
    }

    onWriteLog(msg: string) {
        if (isDebugMode() || osmoBtsTrxDebug) console.log(`OsmoTrx.onWriteLog(${msg})`);
    }

    onLog(log: JournalLogItem) {
        if (isDebugMode() || osmoBtsTrxDebug) console.log('OsmoTrx.onLog(', log, ')');
        this.onLogItem?.(log);
    }

    onChangeParameter(param: string, value: any) {
        if (isDebugMode() || osmoBtsTrxDebug) console.log('OsmoTrx.onChangeParameter(', param, ',', value, ')');
        if (param === 'worker_started') {
            this._workerStarted = Boolean(value);
        } else if (param === 'rx_gain' && typeof value === 'number') {
            this._rxGain = clampGain(value, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
        } else if (param === 'tx_gain' && typeof value === 'number') {
            this._txGain = clampGain(value, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
        }
        this.onParameterChange?.(param, value);
    }

    onWorkerError(error: Error) {
        console.error('OsmoTrx.onWorkerError:', error);
        this._workerStarted = false;
        this.onError?.(error);
    }

    protected handleSpectrumFrame(frame: SpectrumFrame) {
        this.onSpectrumFrame?.(frame);
    }

    async reinitialize(): Promise<void> {
        this._workerStarted = false;
        const osmoTrxManager = getOsmoTrxManagerInstance();
        osmoTrxManager.onWriteLog = this._onWriteLog;
        osmoTrxManager.onLog = this._onLog;
        osmoTrxManager.onChangeParameter = this._onChangeParameter;
        osmoTrxManager.onError = this._onWorkerError;
        osmoTrxManager.onSpectrumFrame = this._onSpectrumFrame;
        await osmoTrxManager.startWorker({
            bts: this.bts,
            urls: this.urls,
            rx_gain: this._rxGain,
            tx_gain: this._txGain,
        });
        this._workerStarted = true;
        await osmoTrxManager.setParameter('rx_gain', this._rxGain);
        await osmoTrxManager.setParameter('tx_gain', this._txGain);
        if (this.btsConfig !== undefined) {
            await this.configure({ btsConfig: this.btsConfig });
        }
    }

    async destroy(): Promise<void> {
        const osmoTrxManager = getOsmoTrxManagerInstance();
        try {
            await this.stop();
        } catch (err) {
            console.warn('OsmoTrx.destroy: stop failed:', err);
        } finally {
            this._workerStarted = false;
            await osmoTrxManager.stopWorker();
        }
    }
}

export interface OsmoBtsTrxParams extends Partial<OsmoTrxWorkerParams> {
    btsConfig?: BtsConfig;
    streamMeterData?: StreamMeter;
    rxGain?: number;
    txGain?: number;
}

const OsmoBtsTrxInitialParams: OsmoBtsTrxParams = {
    ...OsmoTrxWorkerInitialParams,
    rxGain: RX_GAIN_DEFAULT_DB,
    txGain: TX_GAIN_DEFAULT_DB,
};
