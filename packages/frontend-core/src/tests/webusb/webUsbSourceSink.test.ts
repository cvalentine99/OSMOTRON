import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebUsbSourceSink } from '@/webusb/streaming/webUsbSourceSink';
import { DefaultDeviceConfiguration, DeviceStreamType, WebUsbDirection } from '@/webusb/deviceParameters';
import { DataType } from '@websdr/core/common';

describe('WebUsbSourceSink', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => { });
        vi.spyOn(console, 'warn').mockImplementation(() => { });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('stops RX polling on fatal disconnect error and surfaces error callback', async () => {
        const onError = vi.fn();
        const stopStreamSpy = vi.fn().mockResolvedValue(undefined);
        const submitRx = vi.fn().mockRejectedValue(
            Object.assign(new Error('Device was disconnected'), { name: 'NotFoundError' }),
        );

        class TestSink extends WebUsbSourceSink {
            setFakeOpen(fd: number) {
                this._fd = fd;
                this._streamingPacketSize = 128;
            }
            protected override submitDeviceRxPacket() {
                return submitRx();
            }
            protected override async stopDeviceStreaming() {
                await stopStreamSpy();
            }
        }

        const sink = new TestSink({ onError });
        sink.setFakeOpen(0);
        // Set small max_in_stream window for deterministic test
        (sink as any)._stream_started = true;
        (sink as any)._max_in_stream = 1;
        await sink.startDataPoll();

        // Let rejection microtask settle
        await new Promise(r => setTimeout(r, 10));

        expect(onError).toHaveBeenCalled();
        expect(stopStreamSpy).toHaveBeenCalledTimes(1);
        expect((sink as any)._stream_started).toBe(false);
        expect(submitRx).toHaveBeenCalledTimes(1); // Did NOT infinitely re-poll!
    });

    it('stops RX polling after maxConsecutiveReceiveErrors transient errors', async () => {
        vi.useFakeTimers();
        const onError = vi.fn();
        const stopStreamSpy = vi.fn().mockResolvedValue(undefined);
        const submitRx = vi.fn().mockRejectedValue(new Error('transient USB stall'));

        class TestSink extends WebUsbSourceSink {
            setFakeOpen(fd: number) {
                this._fd = fd;
                this._streamingPacketSize = 128;
            }
            protected override submitDeviceRxPacket() {
                return submitRx();
            }
            protected override async stopDeviceStreaming() {
                await stopStreamSpy();
            }
        }

        const sink = new TestSink({ onError, maxConsecutiveReceiveErrors: 3 });
        sink.setFakeOpen(0);
        (sink as any)._stream_started = true;
        (sink as any)._max_in_stream = 1;

        await sink.startDataPoll();
        // Flush 3 consecutive failures with backoff timers
        for (let i = 0; i < 5; i++) {
            await vi.advanceTimersByTimeAsync(250);
        }

        expect(submitRx).toHaveBeenCalledTimes(3);
        expect(onError).toHaveBeenCalledTimes(3);
        expect(stopStreamSpy).toHaveBeenCalledTimes(1);
        expect((sink as any)._stream_started).toBe(false);
    });

    it('cancels the 1000ms prepared streaming start timer on close()', async () => {
        vi.useFakeTimers();
        const startPreparedSpy = vi.fn().mockResolvedValue(undefined);

        class TestSink extends WebUsbSourceSink {
            setFakeOpen(fd: number) {
                this._fd = fd;
                this._streamingPacketSize = 128;
            }
            protected override async startPreparedDeviceStreaming() {
                await startPreparedSpy();
            }
            protected override submitDeviceRxPacket() {
                return new Promise<any>(() => { /* stay pending */ });
            }
            protected override async stopDeviceStreaming() { }
            protected override async closeDevice() {
                this.cancelPreparedDeviceStreamingStart();
                this._fd = -1;
            }
        }

        const sink = new TestSink();
        sink.setFakeOpen(0);
        await sink.startStream();
        await sink.close();

        await vi.advanceTimersByTimeAsync(2000);
        expect(startPreparedSpy).not.toHaveBeenCalled();
    });

    it('guards TX timestamp against BigInt underflow when timestamp < txRxDelay', async () => {
        const sentBuffers: any[] = [];

        class TestSink extends WebUsbSourceSink {
            protected override async sendDeviceTxPacket(data: any) {
                sentBuffers.push(data);
                return { usbOutTransferResult: { status: 'ok', bytesWritten: data.byteLength } as any };
            }
        }

        const sink = new TestSink();
        sink.setConfiguration({
            ...DefaultDeviceConfiguration,
            operationModes: WebUsbDirection.RX_TX,
            streamTypes: { [DeviceStreamType.raw]: { dataTypes: [DataType.ci16] } },
            txRxDelay: 16,
        });

        const sab = new SharedArrayBuffer(64);
        await sink.sendData(sab, 0, 64, DataType.ci16, 0n);
        expect(sentBuffers[0].timestamp).toBe(0n);

        await sink.sendData(sab, 0, 64, DataType.ci16, 10n);
        expect(sentBuffers[1].timestamp).toBe(0n);

        await sink.sendData(sab, 0, 64, DataType.ci16, 100n);
        expect(sentBuffers[2].timestamp).toBe(84n);
    });
});
