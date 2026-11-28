import { describe, expect, it } from 'vitest';
import { buildAbisGsmtapPacket, splitIpaFrames } from '@/osmorouter/gsmtapTap';

describe('gsmtapTap', () => {
    it('frames OML uplink and RSL downlink payloads with standard 16-byte GSMTAP v2 headers', () => {
        const payload = Buffer.from([0x00, 0x01, 0xfe, 0x00]);
        const ul = buildAbisGsmtapPacket('OML', 'UL', payload, 975);
        expect(ul.length).toBe(20);
        expect(ul[0]).toBe(0x02);
        expect(ul[1]).toBe(0x04);
        expect(ul[2]).toBe(0x02);
        expect(ul[3]).toBe(0x00);
        expect(ul.readUInt16BE(4)).toBe(0x4000 | 975);
        expect(ul[12]).toBe(0x01);
        expect(ul.subarray(16).equals(payload)).toBe(true);

        const dl = buildAbisGsmtapPacket('RSL', 'DL', payload, 975);
        expect(dl[2]).toBe(0x02);
        expect(dl[3]).toBe(0x01);
        expect(dl.readUInt16BE(4)).toBe(975);
        expect(dl[12]).toBe(0x02);
    });

    it('splits concatenated TCP IPA frames cleanly into individual frames', () => {
        const f1 = Buffer.from([0x00, 0x01, 0xfe, 0x00]); // IPA PING
        const f2 = Buffer.from([0x00, 0x01, 0xfe, 0x01]); // IPA PONG
        const combined = Buffer.concat([f1, f2]);
        const split = splitIpaFrames(combined);
        expect(split.length).toBe(2);
        expect(split[0]!.equals(f1)).toBe(true);
        expect(split[1]!.equals(f2)).toBe(true);
    });
});
