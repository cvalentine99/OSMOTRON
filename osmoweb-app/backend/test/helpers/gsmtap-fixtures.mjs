import { buildUmGsmtapPacket, packGsm7Bit } from '../../dist/signaling/gsmtap-decoder.js';

function encodeBcdImsi(imsi) {
    const digits = imsi.replace(/\D/g, '').split('').map(Number);
    const odd = digits.length % 2 === 1 ? 1 : 0;
    const out = [];
    out.push(((digits[0] ?? 0) << 4) | (odd << 3) | 0x01);
    for (let i = 1; i < digits.length; i += 2) {
        const lo = digits[i] ?? 0x0f;
        const hi = i + 1 < digits.length ? (digits[i + 1] ?? 0x0f) : 0x0f;
        out.push((hi << 4) | lo);
    }
    return Buffer.from(out);
}

function asn1Tlv(tag, body) {
    return Buffer.concat([Buffer.from([tag, body.length]), body]);
}

function buildSi3UmBlock() {
    // 3GPP TS 44.018 §9.1.35: 18B L3 + 1B L2 pseudo-len + 4B 0x2b SI3 Rest Octets = 23B Um block
    const si3Body = Buffer.from([
        0x06, 0x1b,
        0x12, 0x00,
        0x09, 0xf1, 0x07, 0x00, 0x01,
        0x01, 0x02, 0x00,
        0x28,
        0x62, 0x00,
        0xd5, 0x00, 0x00,
    ]);
    return Buffer.concat([Buffer.from([(si3Body.length << 2) | 0x01]), si3Body, Buffer.alloc(4, 0x2b)]);
}

function buildImmAssUmBlock(arfcn) {
    // 3GPP TS 44.018 §9.1.18: 11B L3 + 1B L2 pseudo-len + 11B 0x2b IA Rest Octets = 23B Um block
    const safeArfcn = arfcn & 0x03ff;
    const iaBody = Buffer.from([
        0x06, 0x3f,
        0x00,
        0x41, (safeArfcn >> 8) & 0x03, safeArfcn & 0xff,
        0x09, 0x2a, 0x0e,
        0x00,
        0x00,
    ]);
    return Buffer.concat([Buffer.from([(iaBody.length << 2) | 0x01]), iaBody, Buffer.alloc(11, 0x2b)]);
}

/**
 * Test-only 3GPP TS 44.018 / TS 24.080 GSM attach + USSD *#100# GSMTAP v2 vector sequence.
 */
export function buildAttachGsmtapTestSequence(imsi = '901700000000001', arfcn = 975) {
    const baseFn = 104200;
    const mi = encodeBcdImsi(imsi);

    const si3 = buildSi3UmBlock();
    const rach = Buffer.from([0x09]);
    const immAss = buildImmAssUmBlock(arfcn);

    const luReqL3 = Buffer.concat([
        Buffer.from([0x05, 0x08, 0x70, 0x09, 0xf1, 0x07, 0x00, 0x01, 0x33, mi.length]),
        mi,
    ]);
    const luReq = Buffer.concat([Buffer.from([0x01, 0x3f, (luReqL3.length << 2) | 0x01]), luReqL3]);

    const idReqL3 = Buffer.from([0x05, 0x18, 0x02]);
    const idReq = Buffer.concat([Buffer.from([0x03, 0x00, (idReqL3.length << 2) | 0x01]), idReqL3]);

    const luAccL3 = Buffer.from([0x05, 0x02, 0x09, 0xf1, 0x07, 0x00, 0x01]);
    const luAcc = Buffer.concat([Buffer.from([0x03, 0x02, (luAccL3.length << 2) | 0x01]), luAccL3]);

    const ussdArg = asn1Tlv(
        0x30,
        Buffer.concat([Buffer.from([0x04, 0x01, 0x0f]), asn1Tlv(0x04, packGsm7Bit('*#100#'))]),
    );
    const invoke = asn1Tlv(
        0xa1,
        Buffer.concat([Buffer.from([0x02, 0x01, 0x01, 0x02, 0x01, 0x3b]), ussdArg]),
    );
    const ussdReqL3 = Buffer.concat([Buffer.from([0x0b, 0x3b]), asn1Tlv(0x1c, invoke)]);
    const ussdReq = Buffer.concat([Buffer.from([0x01, 0x02, (ussdReqL3.length << 2) | 0x01]), ussdReqL3]);

    const ussdRes = asn1Tlv(
        0x30,
        Buffer.concat([Buffer.from([0x04, 0x01, 0x0f]), asn1Tlv(0x04, packGsm7Bit('MSISDN: 1001'))]),
    );
    const resSeq = asn1Tlv(0x30, Buffer.concat([Buffer.from([0x02, 0x01, 0x3b]), ussdRes]));
    const retRes = asn1Tlv(0xa2, Buffer.concat([Buffer.from([0x02, 0x01, 0x01]), resSeq]));
    const ussdRelL3 = Buffer.concat([Buffer.from([0x8b, 0x2a]), asn1Tlv(0x1c, retRes)]);
    const ussdRel = Buffer.concat([Buffer.from([0x03, 0x04, (ussdRelL3.length << 2) | 0x01]), ussdRelL3]);

    return [
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 0, subType: 0x01, frameNumber: baseFn + 0, signalDbm: -48, snrDb: 28, payload: si3 }),
        buildUmGsmtapPacket({ direction: 'UL', arfcn, timeslot: 0, subType: 0x03, frameNumber: baseFn + 14, signalDbm: -62, snrDb: 21, payload: rach }),
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 0, subType: 0x04, frameNumber: baseFn + 18, signalDbm: -48, snrDb: 28, payload: immAss }),
        buildUmGsmtapPacket({ direction: 'UL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 35, signalDbm: -60, snrDb: 23, payload: luReq }),
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 52, signalDbm: -48, snrDb: 27, payload: idReq }),
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 79, signalDbm: -48, snrDb: 28, payload: luAcc }),
        buildUmGsmtapPacket({ direction: 'UL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 120, signalDbm: -59, snrDb: 24, payload: ussdReq }),
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 144, signalDbm: -48, snrDb: 28, payload: ussdRel }),
    ];
}

/**
 * Test-only 3GPP MM Location Updating Reject (Cause 0x02: IMSI unknown in HLR) vector sequence.
 */
export function buildRejectGsmtapTestSequence(imsi = '901700000000999', arfcn = 975) {
    const baseFn = 109400;
    const mi = encodeBcdImsi(imsi);

    const si3 = buildSi3UmBlock();
    const rach = Buffer.from([0x09]);
    const immAss = buildImmAssUmBlock(arfcn);

    const luReqL3 = Buffer.concat([
        Buffer.from([0x05, 0x08, 0x70, 0x09, 0xf1, 0x07, 0x00, 0x01, 0x33, mi.length]),
        mi,
    ]);
    const luReq = Buffer.concat([Buffer.from([0x01, 0x3f, (luReqL3.length << 2) | 0x01]), luReqL3]);

    const luRejL3 = Buffer.from([0x05, 0x04, 0x02]);
    const luRej = Buffer.concat([Buffer.from([0x03, 0x00, (luRejL3.length << 2) | 0x01]), luRejL3]);

    return [
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 0, subType: 0x01, frameNumber: baseFn + 0, signalDbm: -49, snrDb: 27, payload: si3 }),
        buildUmGsmtapPacket({ direction: 'UL', arfcn, timeslot: 0, subType: 0x03, frameNumber: baseFn + 11, signalDbm: -66, snrDb: 18, payload: rach }),
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 0, subType: 0x04, frameNumber: baseFn + 15, signalDbm: -49, snrDb: 27, payload: immAss }),
        buildUmGsmtapPacket({ direction: 'UL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 32, signalDbm: -64, snrDb: 19, payload: luReq }),
        buildUmGsmtapPacket({ direction: 'DL', arfcn, timeslot: 1, subType: 0x08, frameNumber: baseFn + 56, signalDbm: -49, snrDb: 27, payload: luRej }),
    ];
}
