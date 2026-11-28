import { describe, expect, it, vi } from 'vitest';
import { Osmo } from '@/osmo/osmo';
import { OSMO_TRX_PKT_BYTESIZE } from '@osmoweb/core/osmo';

function createMockWasmModule() {
    const buffer = new ArrayBuffer(256 * 1024);
    const heapU8 = new Uint8Array(buffer);
    const heap16 = new Int16Array(buffer);
    const heapU32 = new Uint32Array(buffer);
    let nextPtr = 64;
    const allocated = new Map<number, number>();
    const freed: number[] = [];

    const mod: any = {
        HEAP8: new Int8Array(buffer),
        HEAPU8: heapU8,
        HEAP16: heap16,
        HEAPU16: new Uint16Array(buffer),
        HEAP32: new Int32Array(buffer),
        HEAPU32: heapU32,
        HEAPF32: new Float32Array(buffer),
        _malloc: vi.fn((size: number) => {
            // Align to 8 bytes
            const ptr = (nextPtr + 7) & ~7;
            nextPtr = ptr + Math.max(size, 8);
            allocated.set(ptr, size);
            return ptr;
        }),
        _free: vi.fn((ptr: number) => {
            freed.push(ptr);
        }),
        stringToAscii: vi.fn((str: string, ptr: number) => {
            for (let i = 0; i < str.length; i++) {
                heapU8[ptr + i] = str.charCodeAt(i);
            }
            heapU8[ptr + str.length] = 0;
        }),
        AsciiToString: vi.fn((ptr: number) => {
            let out = '';
            for (let i = ptr; i < heapU8.length && heapU8[i] !== 0; i++) {
                out += String.fromCharCode(heapU8[i]!);
            }
            return out;
        }),
        ccall: vi.fn(),
        __allocated: allocated,
        __freed: freed,
    };
    return mod;
}

describe('Osmo WASM bridge safety & Asyncify serialization', () => {
    it('serializes all concurrent Asyncify ccalls and preserves abis_buf contents without overlap', async () => {
        const mod = createMockWasmModule();
        let inFlight = 0;
        let maxInFlight = 0;
        const observedAbisPayloads: number[][] = [];
        const callOrder: string[] = [];

        mod.ccall.mockImplementation(async (func: string, _ret: string, _types: string[], args: any[]) => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            callOrder.push(`start:${func}`);

            // Yield to allow concurrent callers to attempt re-entry
            await new Promise((r) => setTimeout(r, 10));

            if (func === 'ws_ipa_push_raw_data') {
                const ptr = args[1] as number;
                const len = args[2] as number;
                observedAbisPayloads.push(Array.from(mod.HEAPU8.subarray(ptr, ptr + len)));
            }
            if (func === 'osmobts_get_stats') {
                const outPtr = args[1] as number;
                mod.stringToAscii('{"ok":true}', outPtr);
                callOrder.push(`end:${func}`);
                inFlight--;
                return 11;
            }

            callOrder.push(`end:${func}`);
            inFlight--;
            return 0;
        });

        const osmo = new Osmo({ module: mod });
        osmo.startSchedulerTimer(1000n);

        const abis1 = new Uint8Array([0x01, 0x02, 0x03]);
        const abis2 = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
        const rxSamples = new Int16Array([1, 2, 3, 4]);

        const results = await Promise.all([
            osmo.sendRxShortData(rxSamples, 0, 100n, 0),
            osmo.sendSchedulerTimer(1),
            osmo.sendAbisData(1, abis1),
            osmo.sendAbisData(2, abis2),
            osmo.getBtsStats('stats'),
            osmo.getBtsStats('bts'),
        ]);

        expect(maxInFlight).toBe(1);
        expect(observedAbisPayloads).toEqual([
            [0x01, 0x02, 0x03],
            [0xaa, 0xbb, 0xcc, 0xdd],
        ]);
        expect(results[4]).toBe('{"ok":true}');
        expect(results[5]).toBe('{"ok":true}');
        // Every start must be immediately followed by its matching end (zero interleaving)
        for (let i = 0; i < callOrder.length; i += 2) {
            expect(callOrder[i]).toMatch(/^start:/);
            expect(callOrder[i + 1]).toBe(callOrder[i]!.replace('start:', 'end:'));
        }
    });

    it('getTxShortVector creates Int16Array with element count OSMO_TRX_PKT_BYTESIZE >> 1 (not byte count)', async () => {
        const mod = createMockWasmModule();
        const txDataPtr = mod._malloc(OSMO_TRX_PKT_BYTESIZE);

        mod.ccall.mockImplementation((func: string, _ret: string, _types: string[], args: any[]) => {
            if (func === 'osmobts_get_tx_short_vector') {
                const tsPtr = args[0] as number;
                const dataPtrOut = args[1] as number;
                const skipPtr = args[2] as number;
                const view = new DataView(mod.HEAPU8.buffer);
                view.setUint32(tsPtr, 0x00001234, true);
                view.setUint32(tsPtr + 4, 0x00000001, true);
                view.setUint32(dataPtrOut, txDataPtr, true);
                view.setUint32(skipPtr, 3, true);
                return OSMO_TRX_PKT_BYTESIZE;
            }
            return 0;
        });

        const osmo = new Osmo({ module: mod });
        const params = { data: new Int16Array(), timestamp: 0n, skippackets: 0 };
        const res = await osmo.getTxShortVector(params);

        expect(res).toBe(OSMO_TRX_PKT_BYTESIZE);
        expect(params.data).toBeInstanceOf(Int16Array);
        expect(params.data.length).toBe(OSMO_TRX_PKT_BYTESIZE >> 1);
        expect(params.data.byteLength).toBe(OSMO_TRX_PKT_BYTESIZE);
        expect(params.timestamp).toBe((1n << 32n) + 0x1234n);
        expect(params.skippackets).toBe(3);
    });

    it('init allocates cfg_file.length + 1 for NUL terminator and frees the buffer', async () => {
        const mod = createMockWasmModule();
        mod.ccall.mockReturnValue(1);
        const osmo = new Osmo({ module: mod });
        mod._malloc.mockClear();
        mod._free.mockClear();

        const cfg = 'osmo-bts-trx.cfg';
        await osmo.init({ cfg_file: cfg });

        expect(mod._malloc).toHaveBeenCalledWith(cfg.length + 1);
        const ptr = mod._malloc.mock.results[0]!.value;
        expect(mod._free).toHaveBeenCalledWith(ptr);
    });

    it('frees temporary buffers in finally even when getBtsStats fails', async () => {
        const mod = createMockWasmModule();
        mod.ccall.mockRejectedValue(new Error('wasm trap'));
        const osmo = new Osmo({ module: mod });
        mod._malloc.mockClear();
        mod._free.mockClear();

        await expect(osmo.getBtsStats('stats')).rejects.toThrow('wasm trap');
        expect(mod._malloc).toHaveBeenCalledTimes(2);
        expect(mod._free).toHaveBeenCalledTimes(2);
    });

    it('throws RangeError when payloads exceed preallocated WASM buffer sizes', async () => {
        const mod = createMockWasmModule();
        mod.ccall.mockResolvedValue(0);
        const osmo = new Osmo({ module: mod });

        await expect(osmo.sendAbisData(1, new Uint8Array(2049))).rejects.toThrow(RangeError);
        await expect(osmo.sendMediaData(new Uint8Array(2049))).rejects.toThrow(RangeError);
        await expect(osmo.sendRxShortData(new Int16Array((OSMO_TRX_PKT_BYTESIZE >> 1) + 1), 0, 0n, 0)).rejects.toThrow(RangeError);
        expect(mod.ccall).not.toHaveBeenCalled();
    });
});
