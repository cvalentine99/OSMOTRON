import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    write_ep1, write_ep2, read_ep1, read_ep2, write_log_js
} from '@/webusb/webUsbControlApi';
import { WASMErrno } from '@/common/wasmErrno';

function mkHeap(size = 256) {
    const ab = new ArrayBuffer(size);
    const u8 = new Uint8Array(ab);
    for (let i = 0; i < u8.length; i++) u8[i] = i & 0xff;
    return { ab, u8 };
}

describe('webUsbControlApi', () => {
    let origMgr: any;
    let consoleLogSpy: any;
    let consoleErrSpy: any;

    beforeEach(() => {
        vi.resetModules();
        origMgr = (globalThis as any).webUsbDeviceManager;
        consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => { });
        consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
    });

    afterEach(() => {
        (globalThis as any).webUsbDeviceManager = origMgr;
        delete (globalThis as any).debug_mode;
        vi.restoreAllMocks();
    });

    it('WASMErrno matches control.js WASI errno values for ETIMEDOUT (-73) and EUNATCH (-110)', () => {
        expect(WASMErrno.ETIMEDOUT).toBe(-73);
        expect(WASMErrno.EUNATCH).toBe(-110);
    });

    it('write_ep1 awaits dev.write, copies slice, and returns bytesWritten', async () => {
        const { u8 } = mkHeap(64);
        const writes: any[] = [];
        let resolveWrite!: (v: any) => void;
        const dev = {
            module: { HEAPU8: u8 },
            write: (_ep: number, data: BufferSource) => {
                writes.push({ ep: _ep, data: new Uint8Array(data as ArrayBuffer) });
                return new Promise(res => { resolveWrite = res; });
            },
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => dev };

        let settled = false;
        const p = write_ep1(1, 8, 10).then(v => { settled = true; return v; });

        // Must NOT resolve before dev.write resolves (proving await is in place)
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        resolveWrite({ status: 'ok', bytesWritten: 10 });
        const res = await p;
        expect(res).toBe(10);
        expect(writes.length).toBe(1);
        const sent = writes[0].data;
        for (let i = 0; i < 10; i++) expect(sent[i]).toBe((8 + i) & 0xff);
    });

    it('write_ep2 awaits dev.write and returns bytesWritten', async () => {
        const { u8 } = mkHeap(64);
        const writes: any[] = [];
        const dev = {
            module: { HEAPU8: u8 },
            write: (_ep: number, data: BufferSource) => {
                writes.push({ ep: _ep, data: new Uint8Array(data as ArrayBuffer) });
                return Promise.resolve({ status: 'ok', bytesWritten: 8 });
            },
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => dev };

        const res = await write_ep2(2, 16, 8);
        expect(res).toBe(8);
        expect(writes.length).toBe(1);
        const sent = writes[0].data;
        for (let i = 0; i < 8; i++) expect(sent[i]).toBe((16 + i) & 0xff);
    });

    it('write_ep1 / write_ep2 catch USB errors and return negative WASI errno without throwing', async () => {
        const { u8 } = mkHeap(64);
        const devStall = {
            module: { HEAPU8: u8 },
            write: () => Promise.resolve({ status: 'stall', bytesWritten: 0 }),
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => devStall };
        expect(await write_ep1(1, 0, 4)).toBe(WASMErrno.EPIPE);

        const devReject = {
            module: { HEAPU8: u8 },
            write: () => Promise.reject(Object.assign(new Error('Device disconnected'), { name: 'NotFoundError' })),
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => devReject };
        expect(await write_ep2(1, 0, 4)).toBe(WASMErrno.ENODEV);

        // Bounds overflow returns EINVAL
        expect(await write_ep1(1, 60, 10)).toBe(WASMErrno.EINVAL);
    });

    it('read_ep1 passes requested len, respects DataView byteOffset/byteLength, and copies into HEAP', async () => {
        const { u8 } = mkHeap(128);
        // Create larger backing buffer with sliced DataView starting at offset 4, length 6
        const backing = new Uint8Array([99, 99, 99, 99, 1, 2, 3, 4, 5, 6, 88, 88]);
        const slicedView = new DataView(backing.buffer, 4, 6);
        let requestedLen = -1;
        const dev = {
            module: { HEAPU8: u8 },
            read: (_ep: number, len: number) => {
                requestedLen = len;
                return Promise.resolve({ status: 'ok', data: slicedView });
            },
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => dev };

        const bytes = await read_ep1(1, 10, 6);
        expect(requestedLen).toBe(6);
        expect(bytes).toBe(6);
        for (let i = 0; i < 6; i++) expect(u8[10 + i]).toBe([1, 2, 3, 4, 5, 6][i]);
    });

    it('read_ep1 returns EMSGSIZE when device returns more bytes than caller len (no RangeError)', async () => {
        const { u8 } = mkHeap(64);
        const oversized = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
        const dev = {
            module: { HEAPU8: u8 },
            read: () => Promise.resolve({ status: 'ok', data: new DataView(oversized) }),
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => dev };

        const r = await read_ep1(1, 0, 4);
        expect(r).toBe(WASMErrno.EMSGSIZE);
    });

    it('read_ep1 returns negative WASI errno on stall, rejection, or invalid bounds', async () => {
        const { u8 } = mkHeap(64);
        (globalThis as any).webUsbDeviceManager = {
            getDevice: () => ({
                module: { HEAPU8: u8 },
                read: () => Promise.resolve({ status: 'stall' }),
            }),
        };
        expect(await read_ep1(1, 0, 8)).toBe(WASMErrno.EPIPE);

        (globalThis as any).webUsbDeviceManager = {
            getDevice: () => ({
                module: { HEAPU8: u8 },
                read: () => Promise.reject(Object.assign(new Error('Transfer timeout'), { name: 'TimeoutError' })),
            }),
        };
        expect(await read_ep1(1, 0, 8)).toBe(WASMErrno.ETIMEDOUT);

        expect(await read_ep1(1, 60, 10)).toBe(WASMErrno.EINVAL);
    });

    it('read_ep2 copies data into HEAP and returns bytes read', async () => {
        const { u8 } = mkHeap(64);
        const payload = new Uint8Array([9, 8, 7, 6]).buffer;
        let requestedLen = -1;
        const dev = {
            module: { HEAPU8: u8 },
            read: (_ep: number, len: number) => {
                requestedLen = len;
                return Promise.resolve({ status: 'ok', data: new DataView(payload) });
            },
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => dev };

        const bytes = await read_ep2(2, 4, 4);
        expect(requestedLen).toBe(4);
        expect(bytes).toBe(4);
        for (let i = 0; i < 4; i++) expect(u8[4 + i]).toBe([9, 8, 7, 6][i]);
    });

    it('read_ep2 returns ENODEV when device is missing', async () => {
        (globalThis as any).webUsbDeviceManager = { getDevice: () => undefined };
        const r = await read_ep2(1, 0, 4);
        expect(r).toBe(WASMErrno.ENODEV);
    });

    it('write_log_js calls AsciiToString and logs when debug_mode=true', async () => {
        const dev = {
            module: { AsciiToString: (ptr: number) => `STR@${ptr}` },
        };
        (globalThis as any).webUsbDeviceManager = { getDevice: () => dev };
        (globalThis as any).debug_mode = true;
        const res = await write_log_js(1, 2, 123);
        expect(res).toBe(0);
        expect(consoleLogSpy).toHaveBeenCalled();
    });
});
