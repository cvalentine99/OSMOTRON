import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_RX_GAIN_DB,
    DEFAULT_TX_GAIN_DB,
    MAX_RX_GAIN_DB,
    MAX_TX_GAIN_DB,
    MIN_RX_GAIN_DB,
    MIN_TX_GAIN_DB,
    NetCache,
    OsmoTrxWorker,
} from '@/osmo/osmoTrxWorker';

vi.mock('@websdr/frontend-core/webusb', () => {
    class MockWebUsbSourceSink {
        packet_size = 5000;
        rxGain: number;
        txGain: number;
        open = vi.fn().mockResolvedValue(undefined);
        start = vi.fn().mockResolvedValue(undefined);
        stop = vi.fn().mockResolvedValue(undefined);
        close = vi.fn();
        startStream = vi.fn().mockResolvedValue(undefined);
        stopStream = vi.fn().mockResolvedValue(undefined);
        setRxFrequency = vi.fn();
        setTxFrequency = vi.fn();
        setRxGain = vi.fn((g: number) => { this.rxGain = g; });
        setTxGain = vi.fn((g: number) => { this.txGain = g; });
        sendData = vi.fn().mockResolvedValue(undefined);
        constructor(params: any) {
            this.rxGain = params?.rx?.gain ?? 2;
            this.txGain = params?.tx?.gain ?? 0;
        }
    }
    return {
        WebUsbSourceSink: MockWebUsbSourceSink,
        WebUsbManagerMode: { SINGLE: 1, WORKER: 2, UNKNOWN: 0 },
    };
});

describe('NetCache', () => {
    it('bounds-checks push() and returns false on overflow without throwing', () => {
        const cache = new NetCache(8);
        expect(cache.push(new Uint8Array([1, 2, 3, 4]))).toBe(true);
        expect(cache.buffer.length).toBe(4);
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(cache.push(new Uint8Array([5, 6, 7, 8, 9]))).toBe(false);
        expect(cache.buffer.length).toBe(4);
        errSpy.mockRestore();
    });
});

describe('OsmoTrxWorker', () => {
    const mockWorkerPort = { postMessage: vi.fn() };
    let mockOsmo: any;

    beforeEach(() => {
        mockWorkerPort.postMessage.mockReset();
        mockOsmo = {
            init: vi.fn().mockResolvedValue(true),
            deinit: vi.fn().mockResolvedValue(undefined),
            applyBtsConfig: vi.fn().mockReturnValue(0),
            sendAbisData: vi.fn().mockResolvedValue(0),
            sendMediaData: vi.fn().mockResolvedValue(0),
            sendRxShortData: vi.fn().mockResolvedValue(0),
            sendSchedulerTimer: vi.fn().mockResolvedValue(undefined),
            getTxShortVector: vi.fn().mockResolvedValue(-116),
            started_scheduler_timer: false,
        };
        (globalThis as any).osmo = mockOsmo;
    });

    afterEach(() => {
        delete (globalThis as any).osmo;
        vi.restoreAllMocks();
    });

    it('defaults rx_gain to 2 dB and tx_gain to 0 dB and clamps live setParameter updates', () => {
        const trx = new OsmoTrxWorker({ worker: mockWorkerPort as any, urls: {} });
        const sink = (trx as any)._webUsbSourceSink;

        expect(trx.rxGain).toBe(DEFAULT_RX_GAIN_DB);
        expect(trx.txGain).toBe(DEFAULT_TX_GAIN_DB);
        expect(trx.getParameter('rx_gain')).toBe(2);
        expect(trx.getParameter('tx_gain')).toBe(0);

        expect(trx.setParameter('rx_gain', 100)).toBe(true);
        expect(trx.rxGain).toBe(MAX_RX_GAIN_DB);
        expect(sink.setRxGain).toHaveBeenCalledWith(MAX_RX_GAIN_DB);
        expect(mockWorkerPort.postMessage).toHaveBeenCalledWith({
            type: 'PARAM_CHANGED',
            param: 'rx_gain',
            value: MAX_RX_GAIN_DB,
        });

        expect(trx.setParameter('rx_gain', -10)).toBe(true);
        expect(trx.rxGain).toBe(MIN_RX_GAIN_DB);

        expect(trx.setParameter('tx_gain', 99)).toBe(true);
        expect(trx.txGain).toBe(MAX_TX_GAIN_DB);
        expect(sink.setTxGain).toHaveBeenCalledWith(MAX_TX_GAIN_DB);

        expect(trx.setParameter('tx_gain', -5)).toBe(true);
        expect(trx.txGain).toBe(MIN_TX_GAIN_DB);

        expect(trx.setParameter('rx_gain', 'not-a-number')).toBe(false);
    });

    it('drains buffered RSL packets sequentially in order on onRslConnect', async () => {
        const order: number[] = [];
        let active = 0;
        let maxActive = 0;
        mockOsmo.sendAbisData.mockImplementation(async (_ts: number, data: Uint8Array) => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 10));
            order.push(data[0]!);
            active--;
            return 0;
        });

        const trx = new OsmoTrxWorker({ worker: mockWorkerPort as any, urls: {} });
        // Queue 3 RSL messages while _rsl_connected is false
        await trx.onWSAbisRslMessage({ data: new Uint8Array([10]).buffer } as MessageEvent);
        await trx.onWSAbisRslMessage({ data: new Uint8Array([20]).buffer } as MessageEvent);
        await trx.onWSAbisRslMessage({ data: new Uint8Array([30]).buffer } as MessageEvent);

        trx.onRslConnect(2);
        await new Promise((r) => setTimeout(r, 80));

        expect(maxActive).toBe(1);
        expect(order).toEqual([10, 20, 30]);
    });

    it('removes message, open, and close listeners in closeWs()', async () => {
        const trx = new OsmoTrxWorker({ worker: mockWorkerPort as any, urls: {} });
        const fakeWs = {
            close: vi.fn().mockResolvedValue(undefined),
            removeEventListener: vi.fn(),
            isConnected: vi.fn().mockReturnValue(false),
        };
        (trx as any)._wses.abis_oml = fakeWs;

        await trx.closeWs();

        expect(fakeWs.close).toHaveBeenCalledOnce();
        expect(fakeWs.removeEventListener).toHaveBeenCalledWith('open', expect.any(Function));
        expect(fakeWs.removeEventListener).toHaveBeenCalledWith('close', expect.any(Function));
        expect(fakeWs.removeEventListener).toHaveBeenCalledWith('message', expect.any(Function));
        expect((trx as any)._wses.abis_oml).toBeUndefined();
    });
});
