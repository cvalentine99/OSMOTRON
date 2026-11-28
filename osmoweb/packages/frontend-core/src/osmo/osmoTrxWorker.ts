import { IPAccessProto, Osmo } from '@/osmo/osmo'
import { IqSpectrumAnalyzer, DEFAULT_SPECTRUM_FFT_SIZE } from '@/osmo/iqSpectrum';
import type { SpectrumFrame } from '@/osmo/iqSpectrum';
import { NngWebSocket, Protocol } from '@websdr/frontend-core/transport';
import { assert } from '@websdr/frontend-core/common';
import { WebUsbSourceSink } from '@websdr/frontend-core/webusb';
import type { WebUsbSourceSinkParams } from '@websdr/frontend-core/webusb';
import { StreamMeter } from '@websdr/frontend-core/telemetry';
import { COMPLEX_INT16_SIZE } from '@websdr/core/common'
import { OSMO_TRK_CHUNK_SIZE, OSMO_TRX_PKT_SIZE } from '@osmoweb/core/osmo';
import { CircularBuffer } from '@websdr/core/utils';
import type { JournalLogItem } from '@websdr/core/utils';
import { DataType } from '@websdr/core/common';
import { endpointToOsmoWsUrl } from './osmoWsUrl';
import { WebUsbManagerMode } from '@websdr/frontend-core/webusb';

const OsmoWorkerDebug: boolean = false;

export const DEFAULT_RX_GAIN_DB = 2;
export const MIN_RX_GAIN_DB = 0;
export const MAX_RX_GAIN_DB = 73;
export const DEFAULT_TX_GAIN_DB = 0;
export const MIN_TX_GAIN_DB = 0;
export const MAX_TX_GAIN_DB = 60;

export function clampGain(value: unknown, min: number, max: number): number | undefined {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.min(max, Math.max(min, parsed));
}

enum WSTypes {
    CONTROL = 'control',
    ABIS_OML = 'abis_oml',
    ABIS_RSL = 'abis_rsl',
    ABIS = 'abis',
    MEDIA = 'media',
}
type WSTypesKeys = keyof typeof WSTypes;

interface OsmoWSTemplate<T> {
    control: T,
    abis_rsl: T,
    abis_oml: T,
    abis: T,
    media: T,
}
type OsmoWSKey = keyof OsmoWSTemplate<any>

type OsmoWS = OsmoWSTemplate<NngWebSocket>;
export type OsmoWSUrls = OsmoWSTemplate<string>;
type OsmoWSHandlers = OsmoWSTemplate<(event: Event) => any>;

function assertSharedArrayBuffer(buffer: ArrayBufferLike, context: string): asserts buffer is SharedArrayBuffer {
    if (typeof SharedArrayBuffer === 'undefined' || !(buffer instanceof SharedArrayBuffer)) {
        throw new TypeError(`${context}: expected SharedArrayBuffer`);
    }
}

export class NetCache {
    protected _buffer: ArrayBuffer;
    protected _bufferView: Uint8Array<ArrayBuffer>;
    protected _bufferPos: number = 0;

    constructor(bufferLen = 1 * 1024 * 1024) {
        this._buffer = new ArrayBuffer(bufferLen);
        this._bufferView = new Uint8Array(this._buffer);
        this.clear();
    }

    get buffer(): Uint8Array<ArrayBuffer> {
        return this._bufferView.subarray(0, this._bufferPos);
    }

    get capacity(): number {
        return this._bufferView.byteLength;
    }

    push(data: Uint8Array<ArrayBufferLike>): boolean {
        if (this._bufferPos + data.byteLength > this._bufferView.byteLength) {
            console.error(`NetCache overflow: attempted to push ${data.byteLength} bytes at offset ${this._bufferPos} (capacity ${this._bufferView.byteLength})`);
            return false;
        }
        this._bufferView.set(data, this._bufferPos);
        this._bufferPos += data.byteLength;
        return true;
    }

    clear() {
        this._bufferPos = 0;
    }
}

export class OsmoTrxWorker {
    static oneSendBufferSizeWOHeader = OSMO_TRK_CHUNK_SIZE * COMPLEX_INT16_SIZE;
    static oneSendBufferSize = OsmoTrxWorker.oneSendBufferSizeWOHeader/*  + ControlWebUsb.HEADER_SIZE */;
    static sendBufferSize = 2 * OsmoTrxWorker.oneSendBufferSize;
    protected _sendBuffer: ArrayBuffer | null = null;
    protected _sendBufferOffset = 0;
    protected startWrite = false;
    protected writeBufferOffset = 0;
    protected _lastTimestamp: bigint = BigInt(0);
    protected _wr_ahead_avg: number = 0;
    protected _readDumpCnt = 0;

    protected postWorkerMessage(msg: any) {
        if (this._worker && typeof this._worker.postMessage === 'function') {
            this._worker.postMessage(msg);
        } else if (typeof postMessage === 'function') {
            postMessage(msg);
        }
    }

    streamMeterDataHandler: ProxyHandler<StreamMeter> = {
        set: (obj: StreamMeter, prop: string | symbol, newValue: any): boolean => {
            if (obj && prop in obj) {
                (obj as any)[prop] = newValue;
                if (prop !== 'lastSend') {
                    const immediate = prop === 'is_up'
                        || prop === 'cloud_is_up'
                        || prop === 'errors'
                        || prop === 'overrun'
                        || prop === 'dropped'
                        || prop === 'skipped';
                    const cur = Date.now();
                    if (immediate || cur > obj.lastSend + 200) {
                        obj.lastSend = cur;
                        this.postWorkerMessage({ type: 'METER_DATA', value: JSON.stringify(obj) });
                    }
                }
                return true;
            }
            return false;
        },
    };

    protected _osmo?: Osmo;
    protected _worker?: Worker;
    protected _initPromise?: Promise<boolean>;
    protected _startStreamTimer?: ReturnType<typeof setTimeout>;
    protected _streamMeterData = new StreamMeter();
    protected _streamMeterDataProxy = new Proxy(this._streamMeterData, this.streamMeterDataHandler);
    protected _webUsbSourceSink: WebUsbSourceSink;
    protected _wses: Partial<OsmoWS> = {};
    protected _onWSOpen: EventListenerOrEventListenerObject;
    protected _onWSClose: EventListenerOrEventListenerObject;
    protected _onWSESOpen: OsmoWSHandlers;
    protected _onWSESMessage: OsmoWSHandlers;
    protected _onReceiveData: (buf: SharedArrayBuffer, overrun: number, timestamp: bigint) => void
    protected command_proceed: boolean = false;
    protected start_promise?: (val: boolean) => void;
    protected _rsl_buffer = new CircularBuffer<Uint8Array>(100);
    protected _abisOmlBuffer = new NetCache(1 * 1024 * 1024);
    protected _abisRslBuffer = new NetCache(1 * 1024 * 1024);
    protected _rsl_connected = false;
    protected _mediaSendPool: Uint8Array<ArrayBuffer> | null = null;
    protected _fd: number = -1;
    protected _vendorId?: number;
    protected _productId?: number;
    protected _bts?: number;
    protected _rxGain: number = DEFAULT_RX_GAIN_DB;
    protected _txGain: number = DEFAULT_TX_GAIN_DB;
    protected _rxFrequencyHz: number = 908_400_000;
    protected _txFrequencyHz: number = 953_400_000;
    protected _sampleRateHz: number = 1_083_333;
    protected _spectrumEnabled: boolean = true;
    protected _spectrumIntervalMs: number = 75;
    protected _lastRxSpectrumMs: number = 0;
    protected _lastTxSpectrumMs: number = 0;
    protected _spectrumAnalyzer: IqSpectrumAnalyzer = new IqSpectrumAnalyzer(DEFAULT_SPECTRUM_FFT_SIZE);
    protected inpkt: number = 0;
    protected outpkt: number = 0;
    protected _tm_cnt: number = 0;
    protected _tm_frames: number = 0;
    command_starting: boolean = false;
    urls: Partial<OsmoWSUrls>;

    constructor(params = OsmoTrxWorkerInitialParams) {
        this._worker = params.worker;
        this._osmo = globalThis.osmo;
        assert(this._osmo !== undefined);
        this._osmo.onWriteLog = this.onWriteLog.bind(this);
        this._osmo.onLog = this.onLog.bind(this);
        this._osmo.onStart = this.onStart.bind(this);
        this._osmo.onStop = this.onStop.bind(this);
        this._osmo.onSetRxFrequency = this.onSetRxFrequency.bind(this);
        this._osmo.onSetTxFrequency = this.onSetTxFrequency.bind(this);
        this._osmo.onMediaData = this.onMediaData.bind(this);
        this._osmo.onAbisData = this.onAbisData.bind(this);
        this._osmo.onWriteSamples = this.onWriteSamples.bind(this);
        this._osmo.onRslConnect = this.onRslConnect.bind(this);
        this._initPromise = this._osmo.init();
        this.urls = params.urls !== undefined ? params.urls : OsmoTrxWorkerInitialParams.urls!;
        this._vendorId = params.vendorId;
        this._productId = params.productId;
        this._bts = params.bts;
        this._rxGain = clampGain(params.rx_gain ?? params.rx?.gain, MIN_RX_GAIN_DB, MAX_RX_GAIN_DB) ?? DEFAULT_RX_GAIN_DB;
        this._txGain = clampGain(params.tx_gain ?? params.tx?.gain, MIN_TX_GAIN_DB, MAX_TX_GAIN_DB) ?? DEFAULT_TX_GAIN_DB;

        this._onWSOpen = this.onWSOpen.bind(this);
        this._onWSClose = this.onWSClose.bind(this);
        //The order of handlers is important here
        this._onWSESOpen = {
            control: this.onWSOpen.bind(this),
            abis_rsl: this.onWSOpen.bind(this),
            abis_oml: this.onWSOpen.bind(this),
            abis: this.onWSOpen.bind(this),
            media: this.onWSMediaOpen.bind(this),
        };
        this._onWSESMessage = {
            control: this.onWSControlMessage.bind(this),
            abis_rsl: this.onWSAbisRslMessage.bind(this),
            abis_oml: this.onWSAbisOmlMessage.bind(this),
            abis: this.onWSAbisMessage.bind(this),
            media: this.onWSMediaMessage.bind(this),
        };
        this._onReceiveData = this.onReceiveData.bind(this);

        const usbParams: WebUsbSourceSinkParams = {};
        usbParams.type = DataType.ci16;
        usbParams.mode = WebUsbManagerMode.SINGLE;
        usbParams.rate = 1_083_333;
        usbParams.packet_size = OSMO_TRX_PKT_SIZE;
        usbParams.throttleon = 0;
        usbParams.rx = {
            frequency: 908_400_000,
            bandwidth: 500_000,
            gain: this._rxGain,
        };
        usbParams.tx = {
            frequency: 953_400_000,
            bandwidth: 500_000,
            gain: this._txGain,
        };
        usbParams.streamMeterData = this._streamMeterDataProxy;
        usbParams.onData = this._onReceiveData;
        usbParams.onError = (err: unknown) => {
            this.onChangeParameter('last_error', String((err as Error)?.message || err));
        };

        this._webUsbSourceSink = new WebUsbSourceSink(usbParams);
    }

    get fd() {
        return this._fd;
    }

    get rxGain(): number {
        return this._rxGain;
    }

    get txGain(): number {
        return this._txGain;
    }

    protected cancelStartStreamTimer() {
        if (this._startStreamTimer !== undefined) {
            clearTimeout(this._startStreamTimer);
            this._startStreamTimer = undefined;
        }
    }

    async openWs(ws2open: Array<WSTypes> = []): Promise<boolean> {
        let ret: boolean = true;
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log('openWS(', ws2open, ')')
        for (let wsType in WSTypes) {
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('wsType', wsType);
            if (ws2open.length > 0 && ws2open.indexOf(WSTypes[wsType as WSTypesKeys]) === -1) continue;
            const key: OsmoWSKey = WSTypes[wsType as WSTypesKeys];
            const url_suffix = this.urls[key];
            if (url_suffix !== undefined) {
                const url = endpointToOsmoWsUrl(url_suffix);
                if (globalThis.debug_mode || OsmoWorkerDebug) console.log('Connecting to ws url', url);
                this._wses[key] = new NngWebSocket({
                    url: url,
                    protocol: Protocol.UNKNOWN,
                    binaryType: NngWebSocket.ARRAYBUFFER,
                    reconnectTime: -1,
                });
                const ws = this._wses[key]!;
                ws.addEventListener('open', this._onWSESOpen[key]);
                ws.addEventListener('close', this._onWSClose);
                ws.addEventListener('message', this._onWSESMessage[key]);
                await ws.open();
            }
        }

        return ret;
    }

    async openBasicWS(urls: Partial<OsmoWSUrls>) {
        Object.assign(this.urls, urls);
        await this.openWs([WSTypes.ABIS_OML, WSTypes.ABIS_RSL, WSTypes.MEDIA]);
    }

    async openUsbByVidPid(vid: number, pid: number): Promise<number> {
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log('openUsbByVidPid', vid, pid)
        const dev = await globalThis.webUsbDeviceManager?.open(vid, pid);
        if (!dev) return -1;
        await this.openUsb(dev.fd);
        return this._fd;
    }

    openBts(bts: number, band: string, arfcn: number, ip_access_uid: string, osmux_port: number) {
        this._bts = bts;
        return this._osmo?.applyBtsConfig(band, arfcn, ip_access_uid, osmux_port);
    }

    async openUsb(fd: number) {
        if (this._fd !== fd) {
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('openUsb', fd)
            this._fd = fd;
            if (this._fd >= 0) {
                try {
                    await this._webUsbSourceSink.open(this._fd);
                    await this._webUsbSourceSink.start();
                } catch (err) {
                    this._fd = -1;
                    this._streamMeterDataProxy.errors += 1;
                    this.onChangeParameter('last_error', String((err as Error)?.message || err));
                    throw err;
                }
            }
        }
    }

    async closeWs(ws2close: Array<WSTypes> = []) {
        this._rsl_connected = false;
        this._abisOmlBuffer.clear();
        this._abisRslBuffer.clear();
        this._rsl_buffer.clear();
        for (let wsType in WSTypes) {
            const key: OsmoWSKey = WSTypes[wsType as WSTypesKeys];
            if (ws2close.length > 0 && ws2close.indexOf(WSTypes[wsType as WSTypesKeys]) === -1) continue;
            const ws = this._wses[key];
            if (ws !== undefined) {
                try {
                    await ws.close();
                } finally {
                    ws.removeEventListener('open', this._onWSESOpen[key]);
                    ws.removeEventListener('close', this._onWSClose);
                    ws.removeEventListener('message', this._onWSESMessage[key]);
                    this._wses[key] = undefined;
                }
            }
        }
        this.checkCloudConnected();
    }

    async closeUsb() {
        this.cancelStartStreamTimer();
        if (this._fd !== -1) {
            try {
                await this._webUsbSourceSink.stop();
                await Promise.resolve(this._webUsbSourceSink.close());
            } finally {
                this._fd = -1;
            }
        }
    }

    async close() {
        this.cancelStartStreamTimer();
        await this.closeWs();
        await this.closeUsb();
    }

    async start() {
        try {
            if (this._initPromise) {
                await this._initPromise;
            }
            this.onChangeParameter('rx_gain', this._rxGain);
            this.onChangeParameter('tx_gain', this._txGain);
        } catch (err) {
            console.error('OsmoTrxWorker: ', err);
            this.onChangeParameter('last_error', String((err as Error)?.message || err));
            throw err;
        }
    }

    async stop() {
        this.cancelStartStreamTimer();
        await this._webUsbSourceSink.stop();
    }

    async sendOmlBuffer() {
        const abisOmlWs = this._wses[WSTypes.ABIS_OML];
        if (abisOmlWs && this._abisOmlBuffer.buffer.length > 0) {
            abisOmlWs.send(this._abisOmlBuffer.buffer);
            this._abisOmlBuffer.clear();
        }
    }

    async sendRslBuffer() {
        if (!this._rsl_connected) return;
        const abisRslWs = this._wses[WSTypes.ABIS_RSL];
        if (abisRslWs && this._abisRslBuffer.buffer.length > 0) {
            abisRslWs.send(this._abisRslBuffer.buffer);
            this._abisRslBuffer.clear();
        }
    }

    async onReceiveData(buf: SharedArrayBuffer, overrun: number, timestamp: bigint) {
        try {
            this._lastTimestamp = timestamp + BigInt(this._webUsbSourceSink.packet_size);

            if (this._osmo) {
                const chunk_size = OSMO_TRK_CHUNK_SIZE
                const iq_chunk_size = 2 * chunk_size
                const view1 = new Int16Array(buf, 0, iq_chunk_size);
                const view2 = new Int16Array(buf, COMPLEX_INT16_SIZE * chunk_size, iq_chunk_size);
                this.maybeEmitSpectrum('rx', view1);
                await this._osmo.sendRxShortData(view1, overrun, timestamp, overrun * this._webUsbSourceSink.packet_size);
                await this._osmo.sendRxShortData(view2, 0, timestamp + BigInt(chunk_size), 0);

                if (this._osmo.started_scheduler_timer) {
                    await this._osmo.sendSchedulerTimer(1 + overrun);
                }

                const params = {
                    data: new Int16Array(),
                    timestamp: BigInt(0),
                    skippackets: 0,
                }
                let res: number;
                let cnt = 0;
                while ((res = await this._osmo.getTxShortVector(params)) !== Osmo.ENODATA) {
                    await this.onWriteSamples(params.data, params.timestamp);
                    ++cnt;
                }

                await this.sendOmlBuffer();
                await this.sendRslBuffer();
            }
            ++this.inpkt;
        } catch (err) {
            console.error(err);
            this._streamMeterDataProxy.errors += 1;
            this.onChangeParameter('last_error', String((err as Error)?.message || err));
        }
    }

    onStart(): boolean {
        this.cancelStartStreamTimer();
        this._startStreamTimer = setTimeout(() => {
            this._startStreamTimer = undefined;
            void this._webUsbSourceSink.startStream().catch((err) => {
                console.error('OsmoTrxWorker.startStream error:', err);
                this._streamMeterDataProxy.errors += 1;
                this.onChangeParameter('last_error', String((err as Error)?.message || err));
            });
        }, 1000);
        return true;
    }

    onStop(): boolean {
        this.cancelStartStreamTimer();
        void this._webUsbSourceSink.stopStream();
        return true;
    }

    onWriteLog(msg: string) {
        this.postWorkerMessage({ type: 'WRITE_LOG', msg: msg })
    }

    onLog(log: JournalLogItem) {
        this.postWorkerMessage({ type: 'LOG', log: log })
    }

    onChangeParameter(param: string, value: any) {
        this.postWorkerMessage({ type: 'PARAM_CHANGED', param: param, value: value });
    }

    protected maybeEmitSpectrum(channel: 'rx' | 'tx', iq: Int16Array<ArrayBufferLike>) {
        if (!this._spectrumEnabled) return;
        const now = Date.now();
        const last = channel === 'rx' ? this._lastRxSpectrumMs : this._lastTxSpectrumMs;
        if (now - last < this._spectrumIntervalMs) return;
        if (channel === 'rx') {
            this._lastRxSpectrumMs = now;
        } else {
            this._lastTxSpectrumMs = now;
        }
        try {
            const frame: SpectrumFrame | null = this._spectrumAnalyzer.compute(iq, {
                channel,
                source: 'usdr',
                centerFreqHz: channel === 'rx' ? this._rxFrequencyHz : this._txFrequencyHz,
                sampleRateHz: this._sampleRateHz,
                timestampMs: now,
            });
            if (frame) {
                this.postWorkerMessage({ type: 'SPECTRUM_FRAME', frame });
            }
        } catch {
            // Never disrupt real-time TRX flow on optional spectrum telemetry
        }
    }

    onSetRxFrequency(frequency: number): boolean {
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log(`onSetRxFrequency(${frequency})`);
        this._rxFrequencyHz = frequency;
        this._webUsbSourceSink.setRxFrequency(frequency);
        this.onChangeParameter('rx_frequency', frequency);
        return true;
    }

    onSetTxFrequency(frequency: number): boolean {
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log(`onSetTxFrequency(${frequency})`);
        this._txFrequencyHz = frequency;
        this._webUsbSourceSink.setTxFrequency(frequency);
        this.onChangeParameter('tx_frequency', frequency);
        return true;
    }

    async onWriteSamples(data: Int16Array<ArrayBufferLike>, timestamp: bigint): Promise<number> {
        const len = (data.length - 16) >> 1;
        this._wr_ahead_avg = (this._wr_ahead_avg + Number(timestamp - this._lastTimestamp)) >> 1;
        this._streamMeterDataProxy.wr_ahead_avg = this._wr_ahead_avg;
        if (this._lastTimestamp + BigInt(2500) + BigInt(500) > timestamp) {
            ++this._streamMeterDataProxy.skipped;
            return len;
        }
        if (data.byteLength > 0 && timestamp >= BigInt(2_000_000)) {
            ++this.outpkt;
            if (this.outpkt === 1) {
                console.log(`FIRST PACKET AT ${Date.now()}`)
            }
            this.maybeEmitSpectrum('tx', data);
            const txBuffer = data.buffer;
            assertSharedArrayBuffer(txBuffer, 'onWriteSamples');
            await this._webUsbSourceSink.sendData(txBuffer, data.byteOffset, OsmoTrxWorker.sendBufferSize, DataType.ci16, BigInt(timestamp)/*  - BigInt(80) */, OSMO_TRK_CHUNK_SIZE);
        }
        return len;
    }

    onMediaData(data: Uint8Array<ArrayBufferLike>): number {
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log('onMediaData(', data, ')')
        // WebSocket.send disallows ArrayBufferView backed by SharedArrayBuffer.
        // Use a reusable non-shared pool to minimize allocations and GC pressure.
        if (!this._mediaSendPool || this._mediaSendPool.byteLength < data.length) {
            this._mediaSendPool = new Uint8Array(data.length);
        }
        this._mediaSendPool.set(data, 0);
        const viewToSend = this._mediaSendPool.subarray(0, data.length);
        this._wses[WSTypes.MEDIA]?.send(viewToSend);
        return data.length;
    }

    onAbisData(ts_nr: number, data: Uint8Array<ArrayBufferLike>): number {
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log('onAbisData(', ts_nr, data, ')')
        let ret = 0;
        if (ts_nr === 1) {
            ret = this._abisOmlBuffer.push(data) ? data.length : 0;
        } else if (ts_nr === 2) {
            ret = this._abisRslBuffer.push(data) ? data.length : 0;
        } else {
            console.error('Unexpected ts_nr =', ts_nr)
        }
        return ret;
    }

    onRslConnect(ts_nr: number): number {
        if (globalThis.debug_mode || OsmoWorkerDebug) console.log('onRslConnect(', ts_nr, ')')
        const queued: Uint8Array[] = [];
        while (!this._rsl_buffer.isEmpty()) {
            const buf = this._rsl_buffer.front();
            this._rsl_buffer.pop_front();
            if (buf !== undefined) {
                queued.push(new Uint8Array(buf));
            }
        }

        this._rsl_connected = true;
        if (queued.length > 0) {
            void (async () => {
                try {
                    for (const view of queued) {
                        if (!this._rsl_connected) break;
                        await this._osmo?.sendAbisData(2, view);
                    }
                    await this.sendRslBuffer();
                } catch (err) {
                    console.error('OsmoTrxWorker.onRslConnect drain error:', err);
                    this._streamMeterDataProxy.errors += 1;
                    this.onChangeParameter('last_error', String((err as Error)?.message || err));
                }
            })();
        } else {
            void this.sendRslBuffer();
        }

        return 0;
    }

    async onWSControlMessage(event: Event) {
        const msg = event as MessageEvent
        if (msg.data instanceof ArrayBuffer) {
            const view = new Uint8Array(msg.data);
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('Received control message', view)
        }
    }

    async onWSAbisOmlMessage(event: Event) {
        const msg = event as MessageEvent
        if (msg.data instanceof ArrayBuffer) {
            const view = new Uint8Array(msg.data);
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('Received Abis OML message', view)
            await this._osmo?.sendAbisData(1, view);

            await this.sendOmlBuffer();
        }
    }

    async onWSAbisRslMessage(event: Event) {
        const msg = event as MessageEvent
        if (msg.data instanceof ArrayBuffer) {
            const view = new Uint8Array(msg.data);
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('Received Abis RSL message', view)
            if (!this._rsl_connected) {
                this._rsl_buffer.push_back(view);
            } else {
                await this._osmo?.sendAbisData(2, view);

                await this.sendRslBuffer();
            }
        }
    }

    async onWSAbisMessage(event: Event) {
        const msg = event as MessageEvent
        if (msg.data instanceof ArrayBuffer) {
            let offs = 0;
            while (msg.data.byteLength - offs >= 3) {
                const view = new Uint8Array(msg.data, offs);
                const len = (view[0]! << 8) + view[1]!;
                const proto = view[2]!;
                if (view.length < len + 3) break;
                const data = view.subarray(0, len + 3);
                let protoStr = '';
                switch (proto) {
                    case IPAccessProto.IPAC_PROTO_OML:
                        await this._osmo?.sendAbisData(1, data);
                        protoStr = protoStr !== '' ? protoStr : 'OML';
                        break;
                    case IPAccessProto.IPAC_PROTO_IPACCESS:
                        await this._osmo?.sendAbisData(1, data);
                        protoStr = protoStr !== '' ? protoStr : 'IPACCESS';
                        break;
                    case IPAccessProto.IPAC_PROTO_RSL:
                        if (!this._rsl_connected) {
                            this._rsl_buffer.push_back(data);
                        } else {
                            await this._osmo?.sendAbisData(2, data);
                        }
                        protoStr = protoStr !== '' ? protoStr : 'RSL';
                        break;
                }
                if (globalThis.debug_mode || OsmoWorkerDebug) console.log(`len=${len}, proto=${proto} (${protoStr}), data.len=${data.length}}`, data);
                offs += len + 3;
            }
            await this.sendOmlBuffer();
            await this.sendRslBuffer();
        }
    }

    async onWSMediaMessage(event: Event) {
        const msg = event as MessageEvent
        if (typeof msg.data === 'string') {
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('Received string media message', msg.data);
        } else if (msg.data instanceof ArrayBuffer) {
            const view = new Uint8Array(msg.data);
            if (globalThis.debug_mode || OsmoWorkerDebug) console.log('Received media message', view)
            await this._osmo?.sendMediaData(view);
        }
    }

    protected checkCloudConnected() {
        if (this._wses[WSTypes.ABIS_OML]?.isConnected() && this._wses[WSTypes.ABIS_RSL]?.isConnected() && this._wses[WSTypes.MEDIA]?.isConnected())
            this._streamMeterDataProxy.cloud_up();
        else
            this._streamMeterDataProxy.cloud_down();
    }

    onWSOpen(event: Event) {
        console.log('OsmoTrxWorker: connected to url', (event.target as NngWebSocket).url);
        this.checkCloudConnected();
    }

    onWSMediaOpen(event: Event) {
        console.log('OsmoTrxWorker(MEDIA): connected to url', (event.target as NngWebSocket).url);
        this._wses[WSTypes.MEDIA]?.send(JSON.stringify({ bts: this._bts }));
        this.checkCloudConnected();
    }

    onWSClose(event: Event) {
        console.log('OsmoTrxWorker: disconnected from url', (event.target as NngWebSocket).url);
        this.checkCloudConnected();
    }

    setParameter(parameter: string, value: any): boolean {
        let ret = false;
        if (parameter === 'urls') {
            this.urls = value;
            ret = true;
        } else if (parameter === 'bts') {
            this._bts = value;
            ret = true;
        } else if (parameter === 'rx_gain') {
            const clamped = clampGain(value, MIN_RX_GAIN_DB, MAX_RX_GAIN_DB);
            if (clamped !== undefined) {
                this._rxGain = clamped;
                this._webUsbSourceSink.setRxGain(clamped);
                this.onChangeParameter('rx_gain', clamped);
                ret = true;
            }
        } else if (parameter === 'tx_gain') {
            const clamped = clampGain(value, MIN_TX_GAIN_DB, MAX_TX_GAIN_DB);
            if (clamped !== undefined) {
                this._txGain = clamped;
                this._webUsbSourceSink.setTxGain(clamped);
                this.onChangeParameter('tx_gain', clamped);
                ret = true;
            }
        }
        return ret;
    }

    getParameter(parameter: string): any {
        switch (parameter) {
            case 'urls':
                return this.urls;
            case 'bts':
                return this._bts;
            case 'rx_gain':
                return this._rxGain;
            case 'tx_gain':
                return this._txGain;
            default:
                return undefined;
        }
    }

    async destroy() {
        await this.stop();
        await this.close();
        await this._osmo?.deinit();
    }
}

export interface OsmoTrxWorkerParams extends Partial<WebUsbSourceSinkParams> {
    worker?: Worker;
    urls: Partial<OsmoWSUrls>,
    vendorId?: number,
    productId?: number,
    bts?: number,
    rx_gain?: number,
    tx_gain?: number,
};

export const OsmoTrxWorkerInitialParams: OsmoTrxWorkerParams = {
    urls: {
        control: '/wsdr/osmo/control',
        abis_oml: '/wsdr/osmo/abis_oml',
        abis_rsl: '/wsdr/osmo/abis_rsl',
        media: '/wsdr/osmo/media',
    },
    rx_gain: DEFAULT_RX_GAIN_DB,
    tx_gain: DEFAULT_TX_GAIN_DB,
};
