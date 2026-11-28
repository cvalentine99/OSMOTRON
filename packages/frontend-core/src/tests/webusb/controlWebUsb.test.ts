import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    buildWebUsbStreamingParam,
    ControlWebUsb,
    WebUsbStreamingParamFlag,
    WebUsbStreamingParamSpecial,
    WebUsbStreamingSync,
} from '@/webusb/controlWebUsb';
import { WebUsbManagerMode } from '@/webusb/webUsbManager';
import { WebUsbDirection } from '@/webusb/deviceParameters';
import { DataType } from '@websdr/core/common';

describe('ControlWebUsb', () => {
    let control: ControlWebUsb;
    let mockWebUsbManager: any;

    beforeEach(() => {
        (globalThis as any).Worker = class {
            constructor() { }
            addEventListener(_: string, __: any) { }
            removeEventListener(_: string, __: any) { }
            postMessage(_: any, __?: any) { }
            terminate() { }
        };

        mockWebUsbManager = {
            sendCommand: vi.fn().mockResolvedValue({ result: 0 }),
            getStreamStatus: vi.fn().mockResolvedValue('STOPPED'),
            setStreamStatus: vi.fn().mockResolvedValue(undefined),
            sendDebugCommand: vi.fn().mockResolvedValue('{}'),
        };

        control = new ControlWebUsb();
        control.setCustomWebUsbManager(mockWebUsbManager);
    });

    afterEach(async () => {
        if (control.isOpen()) {
            await control.close();
        }
        delete (globalThis as any).Worker;
    });

    describe('buildWebUsbStreamingParam', () => {
        it('should build the default start param', () => {
            expect(buildWebUsbStreamingParam()).toBe(WebUsbStreamingSync.DONT_CHANGE);
        });

        it('should encode sync, stop and restart bits', () => {
            expect(buildWebUsbStreamingParam({
                sync: WebUsbStreamingSync.NONE,
                start: false,
                restart: true,
            })).toBe(WebUsbStreamingSync.NONE | WebUsbStreamingParamFlag.DO_NOT_START | WebUsbStreamingParamFlag.RESTART);
        });

        it('should return the special timestamp value as is', () => {
            expect(buildWebUsbStreamingParam({
                special: WebUsbStreamingParamSpecial.DONT_TOUCH_TIMESTAMP,
                sync: WebUsbStreamingSync.RX,
                restart: true,
            })).toBe(42);
        });
    });

    describe('constructor', () => {
        it('should create instance with default parameters', () => {
            const ctrl = new ControlWebUsb();
            expect(ctrl).toBeInstanceOf(ControlWebUsb);
        });

        it('should create instance with custom parameters', () => {
            const ctrl = new ControlWebUsb({
                type: DataType.ci16,
                mode: WebUsbManagerMode.WORKER,
            });
            expect(ctrl).toBeInstanceOf(ControlWebUsb);
        });
    });

    describe('getRequest immutability', () => {
        it('deep-clones static ControlWebUsb.Requests templates without mutating them', async () => {
            const origStart = structuredClone(ControlWebUsb.Requests.START_STREAMING);
            const origFlashWrite = structuredClone(ControlWebUsb.Requests.FLASH_WRITE);

            const req1 = control.getRequest(
                ControlWebUsb.Requests.START_STREAMING,
                { samplerate: 5e6, throttleon: 0, mode: WebUsbDirection.RX, param: WebUsbStreamingSync.NONE },
            );
            const req2 = control.getRequest(ControlWebUsb.Requests.START_STREAMING, { samplerate: 2e6 });
            const reqFlash = control.getRequest(
                ControlWebUsb.Requests.FLASH_WRITE,
                { offset: 256, checksum: 99 },
                { req_data: 'AAAA' },
            );

            expect(req1.req_params.mode).toBe(WebUsbDirection.RX);
            expect(req1.req_params.throttleon).toBe(0);
            expect(req2.req_params.mode).toBe(origStart.req_params.mode);
            expect(req2.req_params.throttleon).toBe(origStart.req_params.throttleon);
            expect(reqFlash.req_data).toBe('AAAA');

            // Static singletons remain untouched
            expect(ControlWebUsb.Requests.START_STREAMING).toEqual(origStart);
            expect(ControlWebUsb.Requests.FLASH_WRITE).toEqual(origFlashWrite);
        });
    });

    describe('open and close', () => {
        it('should open connection', async () => {
            await control.open(1);
            expect(control.isOpen()).toBe(true);
        });

        it('should close connection', async () => {
            await control.open(1);
            await control.close();
            expect(control.isOpen()).toBe(false);
        });

        it('should dispatch open event', async () => {
            const openHandler = vi.fn();
            control.addEventListener('open', openHandler);
            await control.open(1);
            expect(openHandler).toHaveBeenCalled();
        });

        it('should dispatch close event', async () => {
            const closeHandler = vi.fn();
            control.addEventListener('close', closeHandler);
            await control.open(1);
            await control.close();
            expect(closeHandler).toHaveBeenCalled();
        });
    });

    describe('sendCommand', () => {
        beforeEach(async () => {
            await control.open(1);
        });

        it('should throw error when fd is invalid', async () => {
            await control.close();
            await expect(control.sendCommand('CONNECT')).rejects.toThrow();
        });

        it('should send CONNECT command', async () => {
            await control.sendCommand('CONNECT');
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalled();
        });

        it('should send command with arguments', async () => {
            await control.sendCommand('SET_RX_FREQUENCY', { frequency: 915e6 });
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalledWith(
                1,
                expect.objectContaining({
                    req_method: 'sdr_set_rx_frequency',
                    req_params: expect.objectContaining({ frequency: 915e6 }),
                })
            );
        });

        it('handles START_STREAMING prepare-only (DO_NOT_START) vs immediate start sync params', async () => {
            mockWebUsbManager.getStreamStatus.mockResolvedValue('STOPPED');

            await control.sendCommand('START_STREAMING', {
                param: buildWebUsbStreamingParam({ sync: WebUsbStreamingSync.NONE, start: false, restart: true }),
            });
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenCalledWith(1, 'PREPARED');

            mockWebUsbManager.setStreamStatus.mockClear();
            await control.sendCommand('START_STREAMING', {
                param: buildWebUsbStreamingParam({ sync: WebUsbStreamingSync.PPS1, start: true }),
            });
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenCalledWith(1, 'STARTED');

            mockWebUsbManager.setStreamStatus.mockClear();
            await control.sendCommand('START_STREAMING');
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenCalledWith(1, 'STARTED');
        });

        it('handles CONTROL_STREAMING with sync params (PPS1, NONE, RESTART) and ignores DONT_TOUCH_TIMESTAMP', async () => {
            mockWebUsbManager.getStreamStatus.mockResolvedValue('PREPARED');

            await control.sendCommand('CONTROL_STREAMING', {
                param: WebUsbStreamingParamSpecial.DONT_TOUCH_TIMESTAMP,
            });
            expect(mockWebUsbManager.setStreamStatus).not.toHaveBeenCalled();

            await control.sendCommand('CONTROL_STREAMING', {
                param: WebUsbStreamingSync.PPS1,
            });
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenCalledWith(1, 'STARTED');

            mockWebUsbManager.setStreamStatus.mockClear();
            mockWebUsbManager.getStreamStatus.mockResolvedValue('STARTED');
            await control.sendCommand('CONTROL_STREAMING', {
                param: buildWebUsbStreamingParam({ sync: WebUsbStreamingSync.NONE, restart: true }),
            });
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenCalledWith(1, 'STARTED');
        });

        it('sets INVALID when streaming command returns non-zero result', async () => {
            mockWebUsbManager.getStreamStatus.mockResolvedValue('STOPPED');
            mockWebUsbManager.sendCommand.mockResolvedValueOnce({ result: -5 });

            await control.sendCommand('START_STREAMING');
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenLastCalledWith(1, 'INVALID');
        });

        it('resets PENDING status to INVALID in finally on thrown error (no deadlock)', async () => {
            let currentStatus: any = 'STOPPED';
            mockWebUsbManager.getStreamStatus.mockImplementation(async () => currentStatus);
            mockWebUsbManager.setStreamStatus.mockImplementation(async (_fd: number, s: any) => {
                currentStatus = s;
            });
            mockWebUsbManager.sendCommand.mockRejectedValueOnce(new Error('USB transfer error'));

            await expect(control.sendCommand('START_STREAMING')).rejects.toThrow('USB transfer error');
            expect(currentStatus).toBe('INVALID');

            // Subsequent streaming command must NOT deadlock on PENDING
            mockWebUsbManager.sendCommand.mockResolvedValueOnce({ result: 0 });
            await control.sendCommand('START_STREAMING', {
                param: buildWebUsbStreamingParam({ sync: WebUsbStreamingSync.NONE, start: true }),
            });
            expect(currentStatus).toBe('STARTED');
        });

        it('should handle STOP_STREAMING command', async () => {
            mockWebUsbManager.getStreamStatus.mockResolvedValue('STARTED');
            await control.sendCommand('STOP_STREAMING');
            expect(mockWebUsbManager.setStreamStatus).toHaveBeenCalledWith(1, 'STOPPED');
        });
    });

    describe('setParameter', () => {
        beforeEach(async () => {
            await control.open(1);
        });

        it('should set parameter immediately when now=true', async () => {
            await control.setParameter('SET_RX_GAIN', { gain: 20 }, true);
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalled();
        });

        it('should defer parameter setting when now=false', async () => {
            await control.setParameter('SET_RX_GAIN', { gain: 20 }, false);
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalled();
        });

        it('should handle function arguments', async () => {
            await control.setParameter('SET_RX_GAIN', () => ({ gain: 25 }), true);
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalled();
        });
    });

    describe('setSdrParameter and getSdrParameter', () => {
        beforeEach(async () => {
            await control.open(1);
        });

        it('should set SDR parameter', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({ result: 0 });
            await control.setSdrParameter('test.path', 42);
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalledWith(
                1,
                expect.objectContaining({
                    req_method: 'sdr_set_parameter',
                    req_params: expect.objectContaining({ path: 'test.path', value: 42 }),
                })
            );
        });

        it('should throw error when set parameter fails', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({ result: -1 });
            await expect(control.setSdrParameter('test.path', 42)).rejects.toThrow();
        });

        it('should get SDR parameter', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({
                result: 0,
                details: { path: 'test.path', value: 100 },
            });
            const value = await control.getSdrParameter('test.path');
            expect(value).toBe(100);
        });

        it('should throw error when get parameter fails', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({ result: -1 });
            await expect(control.getSdrParameter('test.path')).rejects.toThrow();
        });
    });

    describe('getDeviceInfo', () => {
        beforeEach(async () => {
            await control.open(1);
        });

        it('should return device info', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({
                result: 0,
                details: {
                    device: 'TestDevice',
                    devid: '12345',
                    devrev: 'v1',
                    revision: '1.0.0',
                },
            });
            const info = await control.getDeviceInfo();
            expect(info.device).toBe('TestDevice');
            expect(info.deviceId).toBe('12345');
        });

        it('should return empty info when non-strict and error occurs', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({ result: -1 });
            const info = await control.getDeviceInfo(false);
            expect(info.device).toBe('');
        });

        it('should throw when strict and error occurs', async () => {
            mockWebUsbManager.sendCommand.mockResolvedValue({ result: -1 });
            await expect(control.getDeviceInfo(true)).rejects.toThrow();
        });
    });

    describe('calibrate', () => {
        beforeEach(async () => {
            await control.open(1);
        });

        it('should calibrate TX only', async () => {
            await control.calibrate('tx');
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalledWith(
                1,
                expect.objectContaining({
                    req_method: 'sdr_calibrate',
                    req_params: expect.objectContaining({ param: 10 }),
                })
            );
        });

        it('should calibrate RX only', async () => {
            await control.calibrate('rx');
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalledWith(
                1,
                expect.objectContaining({
                    req_method: 'sdr_calibrate',
                    req_params: expect.objectContaining({ param: 5 }),
                })
            );
        });

        it('should calibrate both TX and RX', async () => {
            await control.calibrate('trx');
            expect(mockWebUsbManager.sendCommand).toHaveBeenCalledWith(
                1,
                expect.objectContaining({
                    req_method: 'sdr_calibrate',
                    req_params: expect.objectContaining({ param: 15 }),
                })
            );
        });
    });

    describe('getStreamStatus', () => {
        it('should return INVALID when not open', async () => {
            const status = await control.getStreamStatus();
            expect(status).toBe('INVALID');
        });

        it('should return stream status when open', async () => {
            await control.open(1);
            mockWebUsbManager.getStreamStatus.mockResolvedValue('STARTED');
            const status = await control.getStreamStatus();
            expect(status).toBe('STARTED');
        });
    });
});
