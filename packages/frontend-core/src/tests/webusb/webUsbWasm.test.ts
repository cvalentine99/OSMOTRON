import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebUsbWasm } from '@/webusb/webUsbWasm';
import { DefaultDeviceConfiguration } from '@/webusb/deviceParameters';
import { DataType } from '@websdr/core/common';

class TestWasmUsb extends WebUsbWasm {
    getConfiguration() { return DefaultDeviceConfiguration; }
    getRXSamplesCount(samples: number) { return samples; }
    getRXPacketSize(samples: number) { return samples * 4; }
    getTXPacketSize(samples: number) { return samples * 4; }
    async decodeRxData(): Promise<any> { return { datatype: DataType.ci16 }; }
    async encodeTxData(): Promise<ArrayBufferLike> { return new ArrayBuffer(0); }
}

describe('WebUsbWasm', () => {
    let nextPtr = 100;
    let mockModule: any;
    let inst: TestWasmUsb;

    beforeEach(() => {
        nextPtr = 100;
        vi.stubGlobal('navigator', { usb: { addEventListener: () => { }, removeEventListener: () => { }, getDevices: async () => [] } } as any);
        mockModule = {
            _malloc: vi.fn(() => {
                const p = nextPtr;
                nextPtr += 4096;
                return p;
            }),
            _free: vi.fn(),
            stringToAscii: vi.fn(),
            AsciiToString: vi.fn(() => '{"result":0}'),
            ccall: vi.fn().mockResolvedValue(0),
        };
        inst = new TestWasmUsb({ fd: 0, vid: 0x3727, pid: 0x1001, module: mockModule });
        inst.device = { opened: true } as any;
    });

    it('frees WASM buffers in finally even when ccall throws', async () => {
        mockModule.ccall.mockRejectedValueOnce(new Error('WASM abort'));
        const res = await inst.sendCommandToDevice({ req_method: 'test' });
        expect(res).toEqual({ error: 'WASM abort' });
        expect(mockModule._malloc).toHaveBeenCalledTimes(2);
        expect(mockModule._free).toHaveBeenCalledTimes(2);
    });

    it('frees WASM buffers in finally even when JSON.parse throws', async () => {
        mockModule.AsciiToString.mockReturnValueOnce('not-valid-json{');
        const res = await inst.sendCommandToDevice({ req_method: 'test' });
        expect(res.error).toBeDefined();
        expect(mockModule._free).toHaveBeenCalledTimes(2);
    });

    it('rejects oversized command payloads before allocating WASM memory', async () => {
        const huge = { req_method: 'flash_write', req_data: 'A'.repeat(WebUsbWasm.COMMAND_MAX_BUFFER_SIZE) };
        const res = await inst.sendCommandToDevice(huge);
        expect(String(res.error)).toMatch(/too large/i);
        expect(mockModule._malloc).not.toHaveBeenCalled();
    });

    it('rejects oversized debug payloads and frees buffers on debug errors', async () => {
        const hugeRes = await inst.sendDebugCommandToDevice('X'.repeat(WebUsbWasm.DEBUG_COMMAND_BUFFER_SIZE));
        expect(hugeRes).toMatch(/too large/i);
        expect(mockModule._malloc).not.toHaveBeenCalled();

        mockModule.ccall.mockRejectedValueOnce(new Error('debug failure'));
        const errRes = await inst.sendDebugCommandToDevice('status');
        expect(errRes).toContain('debug failure');
        expect(mockModule._free).toHaveBeenCalledTimes(2);
    });
});
