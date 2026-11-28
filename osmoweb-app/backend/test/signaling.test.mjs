import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import {
    buildUmGsmtapPacket,
    decodeGsmtapPacket,
    decodeMobileIdentity,
    GSMTAP_TYPE_ABIS,
    GSMTAP_VERSION,
} from '../dist/signaling/gsmtap-decoder.js';
import { buildGsmtapPcap, computeIpv4Checksum } from '../dist/signaling/pcap-writer.js';
import { SignalingService } from '../dist/signaling/signaling.service.js';
import { SignalingGateway } from '../dist/signaling/signaling.gateway.js';
import {
    buildAttachGsmtapTestSequence,
    buildRejectGsmtapTestSequence,
} from './helpers/gsmtap-fixtures.mjs';

function makeConfigService(values = {}) {
    return {
        get: (key) => values[key],
    };
}

describe('GSMTAP v2, 3GPP TS 04.08 L3 & IPA Abis Decoder Guards', () => {
    it('rejects truncated or non-v2 packets cleanly', () => {
        assert.equal(decodeGsmtapPacket(Buffer.alloc(10), { seq: 1 }), null);
        const badVer = Buffer.alloc(20);
        badVer[0] = 0x01;
        badVer[1] = 4;
        assert.equal(decodeGsmtapPacket(badVer, { seq: 1 }), null);
    });

    it('decodes full GSM attach + USSD *#100# sequence including BCD IMSI extraction', () => {
        const seq = buildAttachGsmtapTestSequence('901700000000123', 975);
        assert.equal(seq.length, 8);

        const decoded = seq.map((buf, idx) => decodeGsmtapPacket(buf, { seq: idx + 1, source: 'gsmtap-udp' }));
        assert.equal(decoded[0].channel, 'BCCH');
        assert.equal(decoded[0].messageType, 'System Information Type 3');
        assert.equal(decoded[0].direction, 'DL');
        assert.equal(decoded[0].arfcn, 975);

        assert.equal(decoded[1].channel, 'RACH');
        assert.equal(decoded[1].direction, 'UL');
        assert.equal(decoded[1].category, 'rach');

        assert.equal(decoded[2].messageType, 'Immediate Assignment');

        assert.equal(decoded[3].protocol, 'GSM MM');
        assert.equal(decoded[3].messageType, 'Location Updating Request');
        assert.equal(decoded[3].imsi, '901700000000123');

        assert.equal(decoded[5].messageType, 'Location Updating Accept');
        assert.equal(decoded[5].severity, 'success');

        assert.equal(decoded[6].protocol, 'GSM USSD/SS');
        assert.match(decoded[6].summary, /\*#100#/);
        assert.equal(decoded[6].category, 'sms_ussd');

        // Frame 8 unpacks GSM 7-bit ReturnResult "MSISDN: 1001"
        assert.equal(decoded[7].protocol, 'GSM USSD/SS');
        assert.match(decoded[7].summary, /MSISDN: 1001/);
    });

    it('decodes MM Location Updating Reject cause codes accurately', () => {
        // LAPDm + MM Location Updating Reject (pd=0x05, msg=0x04, cause=0x02 IMSI unknown in HLR)
        const l3 = Buffer.from([0x05, 0x04, 0x02]);
        const lapdm = Buffer.concat([Buffer.from([0x03, 0x00, (l3.length << 2) | 0x01]), l3]);
        const pkt = buildUmGsmtapPacket({
            direction: 'DL',
            arfcn: 975,
            timeslot: 1,
            subType: 0x08,
            frameNumber: 2000,
            signalDbm: -50,
            snrDb: 25,
            payload: lapdm,
        });
        const ev = decodeGsmtapPacket(pkt, { seq: 1 });
        assert.equal(ev.messageType, 'Location Updating Reject');
        assert.equal(ev.severity, 'error');
        assert.equal(ev.cause, 'IMSI unknown in HLR');
    });

    it('decodes TMSI mobile identity and unwraps L3 inside IPA Abis RSL EST_IND without false-matching chan_nr=0x0b', () => {
        const tmsi = decodeMobileIdentity(Buffer.from([0xf4, 0x12, 0x34, 0xab, 0xcd]));
        assert.equal(tmsi.tmsi, '0x1234ABCD');

        // Build IPA RSL EST_IND with chan_nr=0x0b (must NOT false-match as TLV 0x0b!)
        // carrying real TLV 0x0b at offset 6 -> MM Identity Response with TMSI
        const innerL3 = Buffer.from([0x05, 0x19, 0x05, 0xf4, 0xde, 0xad, 0xbe, 0xef]);
        const rslBody = Buffer.concat([
            Buffer.from([0x02, 0x06, 0x01, 0x0b, 0x02, 0x00, 0x0b, 0x00, innerL3.length]),
            innerL3,
        ]);
        const ipa = Buffer.alloc(3 + rslBody.length);
        ipa.writeUInt16BE(rslBody.length, 0);
        ipa[2] = 0x00; // IPA proto RSL
        rslBody.copy(ipa, 3);

        const hdr = Buffer.alloc(16);
        hdr[0] = GSMTAP_VERSION;
        hdr[1] = 4;
        hdr[2] = GSMTAP_TYPE_ABIS;
        hdr[3] = 1;
        hdr.writeUInt16BE(0x4000 | 975, 4);
        hdr[12] = 0x02;

        const ev = decodeGsmtapPacket(Buffer.concat([hdr, ipa]), { seq: 42 });
        assert.equal(ev.channel, 'ABIS/RSL');
        assert.equal(ev.messageType, 'Identity Response');
        assert.equal(ev.tmsi, '0xDEADBEEF');
        assert.match(ev.summary, /RSL EST_IND -> Identity Response/);
    });

    it('decodes Manufacturer OML (mdisc=0x40), ip.access RSL IPAC_CRCX, and Q.921 LAPD Abis frames', () => {
        const makeAbisHdr = (subType) => {
            const h = Buffer.alloc(16);
            h[0] = GSMTAP_VERSION;
            h[1] = 4;
            h[2] = GSMTAP_TYPE_ABIS;
            h[12] = subType;
            return h;
        };

        // Manufacturer OML: [0x40, 0x80, 0x00, len, vendorLen, "org.osmocom", 0x74 (OPSTART)]
        const vendor = Buffer.from('org.osmocom', 'ascii');
        const omlBody = Buffer.concat([Buffer.from([0x40, 0x80, 0x00, vendor.length + 2, vendor.length]), vendor, Buffer.from([0x74, 0x01])]);
        const ipaOml = Buffer.alloc(3 + omlBody.length);
        ipaOml.writeUInt16BE(omlBody.length, 0);
        ipaOml[2] = 0xff;
        omlBody.copy(ipaOml, 3);
        const evOml = decodeGsmtapPacket(Buffer.concat([makeAbisHdr(0x01), ipaOml]), { seq: 1 });
        assert.equal(evOml.messageType, 'OML OPSTART');
        assert.match(evOml.summary, /org\.osmocom OML OPSTART/);

        // RSL IPAC_CRCX (0x70)
        const rslCrcx = Buffer.from([0x7e, 0x70, 0x01, 0x08]);
        const ipaRsl = Buffer.alloc(3 + rslCrcx.length);
        ipaRsl.writeUInt16BE(rslCrcx.length, 0);
        ipaRsl[2] = 0x00;
        rslCrcx.copy(ipaRsl, 3);
        const evCrcx = decodeGsmtapPacket(Buffer.concat([makeAbisHdr(0x02), ipaRsl]), { seq: 2 });
        assert.equal(evCrcx.messageType, 'RSL IPAC_CRCX');

        // Q.921 LAPD Abis SAPI=0 (RSL CHAN_RQD)
        const lapdRsl = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x0c, 0x13, 0x01, 0x88]);
        const evLapd = decodeGsmtapPacket(Buffer.concat([makeAbisHdr(0x02), lapdRsl]), { seq: 3 });
        assert.equal(evLapd.messageType, 'RSL CHAN_RQD (RACH)');
        assert.equal(evLapd.category, 'rach');
    });
});

describe('Libpcap v2.4 GSMTAP Binary Exporter Guards', () => {
    it('writes a valid Wireshark-compatible libpcap v2.4 file with valid IPv4 header checksum & UDP:4729', () => {
        const packets = buildAttachGsmtapTestSequence('901700000000001', 975).slice(0, 2);
        const pcap = buildGsmtapPcap(
            packets.map((p, i) => ({ timestampMs: 1700000000000 + i * 25, gsmtapPayload: p })),
        );

        // Global header (24 bytes)
        assert.equal(pcap.readUInt32LE(0), 0xa1b2c3d4);
        assert.equal(pcap.readUInt16LE(4), 2);
        assert.equal(pcap.readUInt16LE(6), 4);
        assert.equal(pcap.readUInt32LE(20), 1); // DLT_EN10MB

        // First packet record header (16 bytes starting at offset 24)
        const inclLen = pcap.readUInt32LE(24 + 8);
        assert.equal(inclLen, 14 + 20 + 8 + packets[0].length);

        const frameStart = 24 + 16;
        // EtherType 0x0800 IPv4
        assert.equal(pcap.readUInt16BE(frameStart + 12), 0x0800);

        // Verify IPv4 header checksum sums to 0xffff (RFC 1071)
        const ipHdr = pcap.subarray(frameStart + 14, frameStart + 34);
        let sum = 0;
        for (let i = 0; i < ipHdr.length; i += 2) sum += ipHdr.readUInt16BE(i);
        while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
        assert.equal(sum, 0xffff, 'IPv4 header checksum must verify to 0xffff');
        assert.equal(computeIpv4Checksum(ipHdr), ipHdr.readUInt16BE(10));

        // UDP src/dst ports = 4729 (GSMTAP)
        const udpStart = frameStart + 34;
        assert.equal(pcap.readUInt16BE(udpStart), 4729);
        assert.equal(pcap.readUInt16BE(udpStart + 2), 4729);

        // Inner GSMTAP payload matches byte-for-byte
        const inner = pcap.subarray(udpStart + 8, udpStart + 8 + packets[0].length);
        assert.ok(inner.equals(packets[0]));
    });

    it('passes real Wireshark tshark -V dissection with zero Malformed or Protocol Error warnings', (t) => {
        if (!existsSync('/usr/bin/tshark')) {
            t.skip('tshark not installed on host');
            return;
        }
        const all = [
            ...buildAttachGsmtapTestSequence('901700000000001', 975),
            ...buildRejectGsmtapTestSequence('901700000000999', 975),
        ];
        const pcap = buildGsmtapPcap(
            all.map((p, i) => ({ timestampMs: 1700000000000 + i * 20, gsmtapPayload: p })),
        );
        const tmpPath = join(tmpdir(), `osmoweb-tshark-verify-${process.pid}-${Date.now()}.pcap`);
        writeFileSync(tmpPath, pcap);
        try {
            const verbose = execFileSync('/usr/bin/tshark', ['-V', '-r', tmpPath], { encoding: 'utf8' });
            assert.ok(!/Malformed Packet/i.test(verbose), 'Wireshark tshark reported Malformed Packet');
            assert.ok(!/Expert Info \(Error\//i.test(verbose), 'Wireshark tshark reported Expert Info (Error)');
            assert.match(verbose, /USSD String: \*#100#/);
            assert.match(verbose, /USSD String: MSISDN: 1001/);
        } finally {
            try {
                unlinkSync(tmpPath);
            } catch {
                // ignore
            }
        }
    });
});

describe('SignalingService & SignalingGateway Regression Guards', () => {
    it('ingests live GSMTAP packets into bounded ring buffer, filters, exports PCAP, clears, and exposes no demo injector', () => {
        const svc = new SignalingService(makeConfigService({ GSMTAP_DISABLE_SOCKET: 'true' }));
        svc.onModuleInit();
        try {
            assert.equal('injectDemoAttachFlow' in svc, false, 'Production SignalingService must not expose demo injector');

            const attachSeq = buildAttachGsmtapTestSequence('901700000000777', 975);
            for (const pkt of attachSeq) {
                const ev = svc.ingestRawGsmtap(pkt, 'gsmtap-udp');
                assert.ok(ev);
                assert.equal(ev.source, 'gsmtap-udp');
            }
            assert.equal(svc.getStats().totalCaptured, 8);
            assert.ok(svc.getStats().uniqueImsis.includes('901700000000777'));

            const rachOnly = svc.queryEvents({ category: 'rach' });
            assert.equal(rachOnly.events.length, 2); // RACH + Immediate Assignment

            const byImsi = svc.queryEvents({ search: '901700000000777' });
            assert.equal(byImsi.events.length, 1);

            const pcap = svc.exportPcap();
            assert.equal(pcap.readUInt32LE(0), 0xa1b2c3d4);
            assert.ok(pcap.length > 24 + 8 * 50);

            // Reject packets populate errors filter and Cause 0x02
            const rejectSeq = buildRejectGsmtapTestSequence('901700000000999', 975);
            for (const pkt of rejectSeq) {
                assert.ok(svc.ingestRawGsmtap(pkt, 'gsmtap-udp'));
            }
            assert.equal(svc.getStats().rejectErrorCount, 1);
            const errs = svc.queryEvents({ category: 'errors' });
            assert.equal(errs.events.length, 1);
            assert.equal(errs.events[0].cause, 'IMSI unknown in HLR');

            // clear() broadcasts SIGNALING_CLEARED to subscribers
            const broadcastMsgs = [];
            const unsub = svc.subscribe((m) => broadcastMsgs.push(m));
            svc.clear();
            unsub();
            assert.equal(svc.getStats().totalCaptured, 0);
            assert.equal(svc.getStats().bufferedCount, 0);
            assert.deepEqual(broadcastMsgs, [{ type: 'SIGNALING_CLEARED' }]);
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('gates /wsdr/signaling WebSocket with Origin + JWT (1008) and cleans up on disconnect', async () => {
        const makeClient = () => ({
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            closed: [],
            sent: [],
            close(code, reason) {
                this.closed.push({ code, reason });
            },
            send(data) {
                this.sent.push(data);
            },
        });

        let listener = null;
        let unsubs = 0;
        const gw = new SignalingGateway(
            { verifyToken: async (tok) => (tok === 'good' ? { sub: 'u1' } : null) },
            {
                subscribe: (fn) => {
                    listener = fn;
                    return () => {
                        unsubs++;
                        listener = null;
                    };
                },
            },
        );

        const badOrigin = makeClient();
        await gw.handleConnection(badOrigin, { headers: { origin: 'https://evil.example', host: 'localhost:4000' } });
        assert.deepEqual(badOrigin.closed, [{ code: 1008, reason: 'Origin not allowed' }]);

        const noAuth = makeClient();
        await gw.handleConnection(noAuth, { headers: { origin: 'http://localhost:4000', host: 'localhost:4000' } });
        assert.deepEqual(noAuth.closed, [{ code: 1008, reason: 'Unauthorized' }]);

        const good = makeClient();
        await gw.handleConnection(good, {
            headers: { origin: 'http://localhost:4000', host: 'localhost:4000', cookie: 'jwt=good' },
        });
        assert.equal(good.closed.length, 0);
        assert.ok(listener);
        listener({ type: 'SIGNALING_EVENT', event: { seq: 1, messageType: 'RACH Channel Request' } });
        assert.equal(good.sent.length, 1);
        assert.equal(JSON.parse(good.sent[0]).type, 'SIGNALING_EVENT');
        listener({ type: 'SIGNALING_CLEARED' });
        assert.equal(good.sent.length, 2);
        assert.equal(JSON.parse(good.sent[1]).type, 'SIGNALING_CLEARED');

        gw.handleDisconnect(good);
        assert.equal(unsubs, 1);
    });
});
