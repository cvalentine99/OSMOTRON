import { describe, expect, test } from 'vitest';
import { DataSlicer } from '@/utils/dataSlicer';
import type { DataSlicerParams } from '@/utils/dataSlicer';
import { DataType } from '@/common/types';

describe('DataSlicer', () => {
    test('reinitialize and basic pushBack behavior', () => {
        const params: DataSlicerParams = { datatype: DataType.i16, bufferSamplesSize: 8, buffersCount: 2 };
        const slicer = new DataSlicer(params);
        expect(slicer.capacity()).toBe(2);
        expect(slicer.size()).toBe(0);

        const input = new Int16Array([10, 20, 30]);
        slicer.pushBack(input.buffer, 0, input.length * Int16Array.BYTES_PER_ELEMENT, 0, 0n);

        const front = slicer.front();
        expect(front).toBeDefined();
        expect(front!.bufferFilled).toBe(input.length);

        const view = new Int16Array(front!.buffer);
        expect(Array.from(view.slice(0, input.length))).toEqual(Array.from(input));
    });

    test('overrun zero-fills [bufferFilled, bufferFilled + fillLen) even when fillLen <= bufferFilled', () => {
        // ci16: 2 Int16 elements per sample; 8 samples = 16 elements per buffer
        const slicer = new DataSlicer({ datatype: DataType.ci16, bufferSamplesSize: 8, buffersCount: 2 });

        // Pollute backing SharedArrayBuffer with non-zero sentinel values (simulating ring buffer reuse)
        const frontItem = slicer.front()!;
        new Int16Array(frontItem.buffer).fill(0x5555);

        // Push 4 complex samples (8 elements) at timestamp 0n
        const first = new Int16Array([1, 2, 3, 4, 5, 6, 7, 8]);
        slicer.pushBack(first.buffer, 0, first.byteLength, 0, 0n);
        expect(frontItem.bufferFilled).toBe(8);

        // Simulate 2-sample overrun gap (expected ts=4n, received ts=6n -> fillLen=4 elements <= bufferFilled=8)
        const second = new Int16Array([9, 10, 11, 12]);
        slicer.pushBack(second.buffer, 0, second.byteLength, 2, 6n);

        expect(slicer.size()).toBe(1);
        const view = new Int16Array(frontItem.buffer);
        // First 4 samples intact, next 2 samples (indices 8..11) MUST be zeroed, last 2 samples [9,10,11,12]
        expect(Array.from(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0, 9, 10, 11, 12]);
    });

    test('clear resets bufferFilled and _firstTimeStamp', () => {
        const slicer = new DataSlicer({ datatype: DataType.ci16, bufferSamplesSize: 4, buffersCount: 2 });
        const input = new Int16Array([1, 2, 3, 4]);
        slicer.pushBack(input.buffer, 0, input.byteLength, 0, 100n);
        expect(slicer.front()!.bufferFilled).toBe(4);

        slicer.clear();
        expect(slicer.size()).toBe(0);
        expect(slicer.front()!.bufferFilled).toBe(0);
        expect((slicer as any)._firstTimeStamp).toBeUndefined();

        // Pushing new data starts cleanly at offset 0 with new timestamp
        const fresh = new Int16Array([7, 8]);
        slicer.pushBack(fresh.buffer, 0, fresh.byteLength, 0, 500n);
        expect(slicer.front()!.bufferFilled).toBe(2);
        expect(slicer.front()!.timestamp).toBe(500n);
        expect((slicer as any)._firstTimeStamp).toBe(500n);
    });

    test('splits non-complex i16 input across buffers with accurate sample timestamp advancement', () => {
        const slicer = new DataSlicer({ datatype: DataType.i16, bufferSamplesSize: 4, buffersCount: 4 });
        const input = new Int16Array([1, 2, 3, 4, 5, 6, 7, 8]);
        slicer.pushBack(input.buffer, 0, input.byteLength, 0, 10n);

        expect(slicer.size()).toBe(2);
        const first = slicer.front()!;
        expect(first.timestamp).toBe(10n);
        expect(Array.from(new Int16Array(first.buffer))).toEqual([1, 2, 3, 4]);

        slicer.pop_front();
        const second = slicer.front()!;
        expect(second.timestamp).toBe(14n);
        expect(Array.from(new Int16Array(second.buffer))).toEqual([5, 6, 7, 8]);
    });
});
