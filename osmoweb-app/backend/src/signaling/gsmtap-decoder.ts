import type {
    SignalingCategory,
    SignalingDirection,
    SignalingEvent,
    SignalingSeverity,
    SignalingSource,
} from './signaling.types';

export const GSMTAP_VERSION = 0x02;
export const GSMTAP_ARFCN_F_UPLINK = 0x4000;

export const GSMTAP_TYPE_UM = 0x01;
export const GSMTAP_TYPE_ABIS = 0x02;
export const GSMTAP_TYPE_UM_BURST = 0x03;
export const GSMTAP_TYPE_SIM = 0x04;
export const GSMTAP_TYPE_LTE_RRC = 0x0c;
export const GSMTAP_TYPE_LTE_MAC = 0x0d;
export const GSMTAP_TYPE_OSMOCORE_LOG = 0x10;

const UM_CHANNEL_NAMES: Record<number, string> = {
    0x00: 'UNKNOWN',
    0x01: 'BCCH',
    0x02: 'CCCH',
    0x03: 'RACH',
    0x04: 'AGCH',
    0x05: 'PCH',
    0x06: 'SDCCH',
    0x07: 'SDCCH/4',
    0x08: 'SDCCH/8',
    0x09: 'TCH/F',
    0x0a: 'TCH/H',
    0x0b: 'PACCH',
    0x0c: 'CBCH52',
    0x0d: 'PDCH',
    0x0e: 'PTCCH',
    0x0f: 'CBCH51',
};

const RR_MSG_NAMES: Record<number, { name: string; category?: SignalingCategory; severity?: SignalingSeverity }> = {
    0x0d: { name: 'Channel Release', category: 'um', severity: 'info' },
    0x16: { name: 'Classmark Change', category: 'um', severity: 'info' },
    0x19: { name: 'System Information Type 1', category: 'um', severity: 'info' },
    0x1a: { name: 'System Information Type 2', category: 'um', severity: 'info' },
    0x1b: { name: 'System Information Type 3', category: 'um', severity: 'info' },
    0x1c: { name: 'System Information Type 4', category: 'um', severity: 'info' },
    0x1d: { name: 'System Information Type 5', category: 'um', severity: 'info' },
    0x1e: { name: 'System Information Type 6', category: 'um', severity: 'info' },
    0x21: { name: 'Paging Request Type 1', category: 'paging', severity: 'info' },
    0x22: { name: 'Paging Request Type 2', category: 'paging', severity: 'info' },
    0x24: { name: 'Paging Request Type 3', category: 'paging', severity: 'info' },
    0x27: { name: 'Paging Response', category: 'paging', severity: 'success' },
    0x2e: { name: 'Assignment Command', category: 'um', severity: 'info' },
    0x29: { name: 'Assignment Complete', category: 'um', severity: 'success' },
    0x2f: { name: 'Assignment Failure', category: 'um', severity: 'error' },
    0x32: { name: 'Ciphering Mode Complete', category: 'mobility', severity: 'success' },
    0x35: { name: 'Ciphering Mode Command', category: 'mobility', severity: 'info' },
    0x3f: { name: 'Immediate Assignment', category: 'rach', severity: 'success' },
    0x3a: { name: 'Immediate Assignment Reject', category: 'rach', severity: 'error' },
};

const MM_MSG_NAMES: Record<number, { name: string; severity?: SignalingSeverity }> = {
    0x01: { name: 'IMSI Detach Indication', severity: 'info' },
    0x02: { name: 'Location Updating Accept', severity: 'success' },
    0x04: { name: 'Location Updating Reject', severity: 'error' },
    0x08: { name: 'Location Updating Request', severity: 'info' },
    0x11: { name: 'Authentication Reject', severity: 'error' },
    0x12: { name: 'Authentication Request', severity: 'info' },
    0x14: { name: 'Authentication Response', severity: 'success' },
    0x18: { name: 'Identity Request', severity: 'info' },
    0x19: { name: 'Identity Response', severity: 'info' },
    0x1a: { name: 'TMSI Reallocation Command', severity: 'info' },
    0x1b: { name: 'TMSI Reallocation Complete', severity: 'success' },
    0x21: { name: 'CM Service Accept', severity: 'success' },
    0x22: { name: 'CM Service Reject', severity: 'error' },
    0x23: { name: 'CM Service Abort', severity: 'warn' },
    0x24: { name: 'CM Service Request', severity: 'info' },
    0x32: { name: 'MM Information', severity: 'info' },
};

const CC_MSG_NAMES: Record<number, { name: string; severity?: SignalingSeverity }> = {
    0x01: { name: 'Alerting', severity: 'info' },
    0x02: { name: 'Call Proceeding', severity: 'info' },
    0x05: { name: 'Call Setup', severity: 'info' },
    0x07: { name: 'Call Connect', severity: 'success' },
    0x08: { name: 'Call Confirmed', severity: 'info' },
    0x0f: { name: 'Connect Acknowledge', severity: 'success' },
    0x25: { name: 'Disconnect', severity: 'warn' },
    0x2a: { name: 'Release Complete', severity: 'info' },
    0x2d: { name: 'Release', severity: 'info' },
};

const SMS_MSG_NAMES: Record<number, { name: string; severity?: SignalingSeverity }> = {
    0x01: { name: 'CP-DATA (SMS)', severity: 'info' },
    0x04: { name: 'CP-ACK (SMS)', severity: 'success' },
    0x10: { name: 'CP-ERROR (SMS)', severity: 'error' },
};

const SS_MSG_NAMES: Record<number, { name: string; severity?: SignalingSeverity }> = {
    0x2a: { name: 'SS / USSD Release Complete', severity: 'success' },
    0x3a: { name: 'SS / USSD Facility', severity: 'info' },
    0x3b: { name: 'SS / USSD Register', severity: 'info' },
};

const RSL_MSG_NAMES: Record<number, { name: string; category?: SignalingCategory; severity?: SignalingSeverity }> = {
    0x01: { name: 'RSL DATA_REQ', category: 'abis', severity: 'info' },
    0x02: { name: 'RSL DATA_IND', category: 'abis', severity: 'info' },
    0x03: { name: 'RSL ERROR_IND', category: 'abis', severity: 'error' },
    0x04: { name: 'RSL EST_REQ', category: 'abis', severity: 'info' },
    0x05: { name: 'RSL EST_CONF', category: 'abis', severity: 'success' },
    0x06: { name: 'RSL EST_IND', category: 'abis', severity: 'info' },
    0x07: { name: 'RSL REL_REQ', category: 'abis', severity: 'info' },
    0x08: { name: 'RSL REL_CONF', category: 'abis', severity: 'info' },
    0x09: { name: 'RSL REL_IND', category: 'abis', severity: 'info' },
    0x0a: { name: 'RSL UNIT_DATA_REQ', category: 'abis', severity: 'info' },
    0x0b: { name: 'RSL UNIT_DATA_IND', category: 'abis', severity: 'info' },
    0x11: { name: 'RSL BCCH_INFO', category: 'abis', severity: 'info' },
    0x12: { name: 'RSL CCCH_LOAD_IND', category: 'abis', severity: 'info' },
    0x13: { name: 'RSL CHAN_RQD (RACH)', category: 'rach', severity: 'info' },
    0x15: { name: 'RSL PAGING_CMD', category: 'paging', severity: 'info' },
    0x16: { name: 'RSL IMM_ASS_CMD', category: 'rach', severity: 'success' },
    0x1a: { name: 'RSL SACCH_FILL', category: 'abis', severity: 'info' },
    0x21: { name: 'RSL CHAN_ACTIV', category: 'abis', severity: 'info' },
    0x22: { name: 'RSL CHAN_ACTIV_ACK', category: 'abis', severity: 'success' },
    0x23: { name: 'RSL CHAN_ACTIV_NACK', category: 'abis', severity: 'error' },
    0x24: { name: 'RSL CONN_FAIL', category: 'abis', severity: 'error' },
    0x25: { name: 'RSL DEACT_SACCH', category: 'abis', severity: 'info' },
    0x26: { name: 'RSL ENCR_CMD', category: 'mobility', severity: 'info' },
    0x28: { name: 'RSL MEAS_RES', category: 'abis', severity: 'info' },
    0x2e: { name: 'RSL RF_CHAN_REL', category: 'abis', severity: 'info' },
    0x33: { name: 'RSL RF_CHAN_REL_ACK', category: 'abis', severity: 'info' },
    0x70: { name: 'RSL IPAC_CRCX', category: 'abis', severity: 'info' },
    0x71: { name: 'RSL IPAC_CRCX_ACK', category: 'abis', severity: 'success' },
    0x72: { name: 'RSL IPAC_CRCX_NACK', category: 'abis', severity: 'error' },
    0x73: { name: 'RSL IPAC_MDCX', category: 'abis', severity: 'info' },
    0x74: { name: 'RSL IPAC_MDCX_ACK', category: 'abis', severity: 'success' },
    0x75: { name: 'RSL IPAC_MDCX_NACK', category: 'abis', severity: 'error' },
    0x76: { name: 'RSL IPAC_DLCX_IND', category: 'abis', severity: 'info' },
    0x77: { name: 'RSL IPAC_DLCX', category: 'abis', severity: 'info' },
    0x78: { name: 'RSL IPAC_DLCX_ACK', category: 'abis', severity: 'info' },
    0x79: { name: 'RSL IPAC_DLCX_NACK', category: 'abis', severity: 'error' },
};

const OML_FOM_NAMES: Record<number, { name: string; severity?: SignalingSeverity }> = {
    0x05: { name: 'OML SW_ACT_REQ', severity: 'info' },
    0x41: { name: 'OML SET_BTS_ATTR', severity: 'info' },
    0x42: { name: 'OML SET_BTS_ATTR_ACK', severity: 'success' },
    0x43: { name: 'OML SET_BTS_ATTR_NACK', severity: 'error' },
    0x44: { name: 'OML SET_RADIO_ATTR', severity: 'info' },
    0x45: { name: 'OML SET_RADIO_ATTR_ACK', severity: 'success' },
    0x46: { name: 'OML SET_RADIO_ATTR_NACK', severity: 'error' },
    0x47: { name: 'OML SET_CHAN_ATTR', severity: 'info' },
    0x48: { name: 'OML SET_CHAN_ATTR_ACK', severity: 'success' },
    0x49: { name: 'OML SET_CHAN_ATTR_NACK', severity: 'error' },
    0x61: { name: 'OML STATECHG_EVENT_REP', severity: 'info' },
    0x62: { name: 'OML FAIL_EVENT_REP', severity: 'error' },
    0x74: { name: 'OML OPSTART', severity: 'info' },
    0x75: { name: 'OML OPSTART_ACK', severity: 'success' },
    0x76: { name: 'OML OPSTART_NACK', severity: 'error' },
    0x88: { name: 'OML CHG_ADM_STATE', severity: 'info' },
    0x89: { name: 'OML CHG_ADM_STATE_ACK', severity: 'success' },
};

const IPA_CCM_NAMES: Record<number, string> = {
    0x00: 'IPA PING',
    0x01: 'IPA PONG',
    0x04: 'IPA ID_GET',
    0x05: 'IPA ID_RESP',
    0x06: 'IPA ID_ACK',
};

const MM_REJECT_CAUSES: Record<number, string> = {
    0x02: 'IMSI unknown in HLR',
    0x03: 'Illegal MS',
    0x04: 'IMSI unknown in VLR',
    0x05: 'IMEI not accepted',
    0x06: 'Illegal ME',
    0x0b: 'PLMN not allowed',
    0x0c: 'Location Area not allowed',
    0x0d: 'Roaming not allowed in this LA',
    0x11: 'Network failure',
    0x16: 'Congestion',
};

/**
 * Decodes a 3GPP TS 24.008 Mobile Identity IE (LV payload, without the length byte).
 */
export function decodeMobileIdentity(miBytes: Buffer): { imsi?: string; tmsi?: string } {
    if (miBytes.length === 0) return {};
    const first = miBytes[0]!;
    const miType = first & 0x07;
    const oddEven = (first >> 3) & 0x01;

    if (miType === 0x01) {
        // IMSI in BCD nibbles
        const digits: string[] = [];
        const d0 = (first >> 4) & 0x0f;
        if (d0 <= 9) digits.push(String(d0));
        for (let i = 1; i < miBytes.length; i++) {
            const b = miBytes[i]!;
            const lo = b & 0x0f;
            const hi = (b >> 4) & 0x0f;
            if (lo <= 9) digits.push(String(lo));
            if (hi <= 9 && (i < miBytes.length - 1 || oddEven === 1)) {
                digits.push(String(hi));
            }
        }
        const imsi = digits.join('');
        return imsi.length >= 5 && imsi.length <= 15 ? { imsi } : {};
    }

    if (miType === 0x04 && miBytes.length >= 5) {
        // 4-byte TMSI
        const tmsi = '0x' + miBytes.subarray(1, 5).toString('hex').toUpperCase();
        return { tmsi };
    }

    return {};
}

interface DecodedL3 {
    protocol: string;
    messageType: string;
    summary: string;
    category: SignalingCategory;
    severity: SignalingSeverity;
    imsi?: string;
    tmsi?: string;
    cause?: string;
}

export function packGsm7Bit(text: string): Buffer {
    const bytes: number[] = [];
    let bitBuf = 0;
    let bitCount = 0;
    for (let i = 0; i < text.length; i++) {
        const septet = text.charCodeAt(i) & 0x7f;
        bitBuf |= septet << bitCount;
        bitCount += 7;
        while (bitCount >= 8) {
            bytes.push(bitBuf & 0xff);
            bitBuf >>>= 8;
            bitCount -= 8;
        }
    }
    if (bitCount > 0) {
        if (bitCount === 1) {
            // 3GPP TS 23.038: pad 7 spare bits with CR (0x0d) to avoid trailing '@'
            bitBuf |= 0x0d << 1;
        }
        bytes.push(bitBuf & 0xff);
    }
    return Buffer.from(bytes);
}

export function unpackGsm7Bit(packed: Buffer): string {
    const chars: string[] = [];
    let bitBuf = 0;
    let bitCount = 0;
    for (let i = 0; i < packed.length; i++) {
        bitBuf |= packed[i]! << bitCount;
        bitCount += 8;
        while (bitCount >= 7) {
            const septet = bitBuf & 0x7f;
            bitBuf >>>= 7;
            bitCount -= 7;
            if (septet === 0x0d && i === packed.length - 1 && bitCount === 0) {
                break; // strip TS 23.038 trailing CR filler
            }
            if (septet >= 0x20 && septet <= 0x7e) {
                chars.push(String.fromCharCode(septet));
            }
        }
    }
    return chars.join('').trim();
}

function extractUssdText(payload: Buffer): string | undefined {
    // 1. Check 3GPP TS 24.080 ASN.1 USSD-Arg / USSD-Res:
    //    ussd-DataCodingScheme (0x04, 0x01, dcs) followed by ussd-String (0x04, len, ...septets)
    for (let i = 0; i + 5 <= payload.length; i++) {
        if (payload[i] === 0x04 && payload[i + 1] === 0x01 && payload[i + 3] === 0x04) {
            const dcs = payload[i + 2]!;
            const strLen = payload[i + 4]!;
            if (strLen > 0 && i + 5 + strLen <= payload.length) {
                const rawBytes = payload.subarray(i + 5, i + 5 + strLen);
                // DCS 0x0f (or low nibble 0x0f / group 00xx) uses GSM 7-bit default alphabet
                if (dcs === 0x0f || (dcs & 0xf0) === 0x00) {
                    const unpacked = unpackGsm7Bit(rawBytes);
                    if (unpacked) return unpacked.slice(0, 64);
                }
            }
        }
    }

    // 2. Plain ASCII fallback
    const text = payload.toString('latin1');
    const m = /(\*[#*0-9]{1,12}#)/.exec(text);
    return m?.[1];
}

export function decodeGsmL3(l3: Buffer): DecodedL3 | null {
    if (l3.length < 2) return null;
    const pd = l3[0]! & 0x0f;
    const rawMsgType = l3[1]!;
    // Strip N(SD) send sequence bit (bit 6 = 0x40) for MM/CC/SS
    const msgType = pd === 0x05 || pd === 0x03 || pd === 0x0b ? rawMsgType & 0x3f : rawMsgType;

    if (pd === 0x06) {
        // Radio Resources (RR)
        const info = RR_MSG_NAMES[rawMsgType];
        const name = info?.name ?? `RR Msg 0x${rawMsgType.toString(16).padStart(2, '0')}`;
        let imsi: string | undefined;
        let tmsi: string | undefined;

        // Paging Response (0x27): [pd, 0x27, cksn, cm2_len, ...cm2, mi_len, ...mi]
        if (rawMsgType === 0x27 && l3.length >= 6) {
            const cm2Len = l3[3]!;
            const miPos = 4 + cm2Len;
            if (miPos < l3.length) {
                const miLen = l3[miPos]!;
                if (miPos + 1 + miLen <= l3.length) {
                    const mi = decodeMobileIdentity(l3.subarray(miPos + 1, miPos + 1 + miLen));
                    imsi = mi.imsi;
                    tmsi = mi.tmsi;
                }
            }
        }
        // Paging Request Type 1 (0x21): [pd, 0x21, page_mode_chan, mi_len, ...mi]
        if (rawMsgType === 0x21 && l3.length >= 5) {
            const miLen = l3[3]!;
            if (4 + miLen <= l3.length) {
                const mi = decodeMobileIdentity(l3.subarray(4, 4 + miLen));
                imsi = mi.imsi;
                tmsi = mi.tmsi;
            }
        }

        const idTag = imsi ? ` · IMSI ${imsi}` : tmsi ? ` · TMSI ${tmsi}` : '';
        return {
            protocol: 'GSM RR',
            messageType: name,
            summary: `${name}${idTag}`,
            category: info?.category ?? 'um',
            severity: info?.severity ?? 'info',
            ...(imsi ? { imsi } : {}),
            ...(tmsi ? { tmsi } : {}),
        };
    }

    if (pd === 0x05) {
        // Mobility Management (MM)
        const info = MM_MSG_NAMES[msgType];
        const name = info?.name ?? `MM Msg 0x${msgType.toString(16).padStart(2, '0')}`;
        let imsi: string | undefined;
        let tmsi: string | undefined;
        let cause: string | undefined;

        // Location Updating Request (0x08): [pd, 0x08, type+cksn, lai(5), cm1(1), mi_len, ...mi]
        if (msgType === 0x08 && l3.length >= 11) {
            const miLen = l3[9]!;
            if (10 + miLen <= l3.length) {
                const mi = decodeMobileIdentity(l3.subarray(10, 10 + miLen));
                imsi = mi.imsi;
                tmsi = mi.tmsi;
            }
        }
        // Identity Response (0x19): [pd, 0x19, mi_len, ...mi]
        if (msgType === 0x19 && l3.length >= 4) {
            const miLen = l3[2]!;
            if (3 + miLen <= l3.length) {
                const mi = decodeMobileIdentity(l3.subarray(3, 3 + miLen));
                imsi = mi.imsi;
                tmsi = mi.tmsi;
            }
        }
        // CM Service Request (0x24): [pd, 0x24, type+cksn, cm2_len, ...cm2, mi_len, ...mi]
        if (msgType === 0x24 && l3.length >= 6) {
            const cm2Len = l3[3]!;
            const miPos = 4 + cm2Len;
            if (miPos < l3.length) {
                const miLen = l3[miPos]!;
                if (miPos + 1 + miLen <= l3.length) {
                    const mi = decodeMobileIdentity(l3.subarray(miPos + 1, miPos + 1 + miLen));
                    imsi = mi.imsi;
                    tmsi = mi.tmsi;
                }
            }
        }
        // Location Updating Reject (0x04) / CM Service Reject (0x22): [pd, msg, cause]
        if ((msgType === 0x04 || msgType === 0x22) && l3.length >= 3) {
            const c = l3[2]!;
            cause = MM_REJECT_CAUSES[c] ?? `Reject cause 0x${c.toString(16).padStart(2, '0')}`;
        }

        const detailParts = [name];
        if (imsi) detailParts.push(`IMSI ${imsi}`);
        else if (tmsi) detailParts.push(`TMSI ${tmsi}`);
        if (cause) detailParts.push(`Cause: ${cause}`);

        return {
            protocol: 'GSM MM',
            messageType: name,
            summary: detailParts.join(' · '),
            category: 'mobility',
            severity: info?.severity ?? 'info',
            ...(imsi ? { imsi } : {}),
            ...(tmsi ? { tmsi } : {}),
            ...(cause ? { cause } : {}),
        };
    }

    if (pd === 0x03) {
        const info = CC_MSG_NAMES[msgType];
        const name = info?.name ?? `CC Msg 0x${msgType.toString(16).padStart(2, '0')}`;
        return {
            protocol: 'GSM CC',
            messageType: name,
            summary: name,
            category: 'um',
            severity: info?.severity ?? 'info',
        };
    }

    if (pd === 0x09) {
        const info = SMS_MSG_NAMES[rawMsgType];
        const name = info?.name ?? `SMS Msg 0x${rawMsgType.toString(16).padStart(2, '0')}`;
        return {
            protocol: 'GSM SMS',
            messageType: name,
            summary: `${name} (${l3.length}B)`,
            category: 'sms_ussd',
            severity: info?.severity ?? 'info',
        };
    }

    if (pd === 0x0b) {
        const info = SS_MSG_NAMES[msgType];
        const name = info?.name ?? `SS/USSD Msg 0x${msgType.toString(16).padStart(2, '0')}`;
        const ussdText = extractUssdText(l3);
        return {
            protocol: 'GSM USSD/SS',
            messageType: name,
            summary: ussdText ? `${name} · ${ussdText}` : name,
            category: 'sms_ussd',
            severity: info?.severity ?? 'info',
        };
    }

    return null;
}

/**
 * Unwraps GSM Um LAPDm / pseudo-length header to locate L3 message payload.
 */
function extractUmL3(subType: number, payload: Buffer): Buffer | null {
    const baseChan = subType & 0x7f;
    // BCCH / CCCH / AGCH / PCH use L2 pseudo-length (1 byte: bits 7..2 = length, bits 1..0 = 01)
    if (baseChan === 0x01 || baseChan === 0x02 || baseChan === 0x04 || baseChan === 0x05) {
        if (payload.length >= 3 && (payload[0]! & 0x03) === 0x01) {
            const len = payload[0]! >> 2;
            if (len >= 2 && 1 + len <= payload.length) {
                return payload.subarray(1, 1 + len);
            }
        }
        return payload;
    }

    // SDCCH / TCH / SACCH use 3-byte LAPDm header: [Address, Control, Length(len<<2 | 1)]
    if (payload.length >= 5) {
        const lenOctet = payload[2]!;
        if ((lenOctet & 0x01) === 0x01) {
            const len = lenOctet >> 2;
            if (len >= 2 && 3 + len <= payload.length) {
                return payload.subarray(3, 3 + len);
            }
        }
    }

    return payload;
}

/**
 * Extracts L3 Information IE (TLV tag 0x0b, 2-byte length BE) from a 3GPP TS 08.58 RSL RLL message.
 * Mandatory fixed prefix is 6 bytes: [msg_disc, msg_type, 0x01, chan_nr, 0x02, link_id].
 */
function extractRslL3Payload(rsl: Buffer): Buffer | null {
    const startOffset = rsl.length >= 6 && rsl[2] === 0x01 && rsl[4] === 0x02 ? 6 : 4;
    for (let i = startOffset; i + 4 < rsl.length; i++) {
        if (rsl[i] === 0x0b) {
            const l3Len = rsl.readUInt16BE(i + 1);
            if (l3Len >= 2 && i + 3 + l3Len <= rsl.length) {
                return rsl.subarray(i + 3, i + 3 + l3Len);
            }
        }
    }
    return null;
}

function decodeOmlBody(body: Buffer): {
    channel: string;
    protocol: string;
    messageType: string;
    summary: string;
    category: SignalingCategory;
    severity: SignalingSeverity;
} {
    if (body.length < 5) {
        return {
            channel: 'ABIS/OML',
            protocol: 'Abis OML',
            messageType: 'OML Frame',
            summary: `OML payload (${body.length}B)`,
            category: 'abis',
            severity: 'info',
        };
    }

    const mdisc = body[0]!;
    let fomOffset = 4;
    let vendorPrefix = '';

    // Manufacturer-specific OML (mdisc === 0x40) carries length-prefixed vendor ID string before FOM
    if (mdisc === 0x40 && body.length > 6) {
        const vendorLen = body[4]!;
        if (5 + vendorLen < body.length) {
            vendorPrefix = body.subarray(5, 5 + vendorLen).toString('latin1').replace(/[^\x20-\x7e]/g, '') + ' ';
            fomOffset = 5 + vendorLen;
        }
    }

    const fomMsg = body[fomOffset] ?? 0;
    const fom = OML_FOM_NAMES[fomMsg];
    const name = fom?.name ?? `OML ${mdisc === 0x40 ? 'MANUF ' : 'FOM '}0x${fomMsg.toString(16).padStart(2, '0')}`;
    return {
        channel: 'ABIS/OML',
        protocol: 'Abis OML',
        messageType: name,
        summary: `${vendorPrefix}${name} (${body.length}B)`.trim(),
        category: 'abis',
        severity: fom?.severity ?? 'info',
    };
}

function decodeRslBody(body: Buffer): {
    channel: string;
    protocol: string;
    messageType: string;
    summary: string;
    category: SignalingCategory;
    severity: SignalingSeverity;
    imsi?: string;
    tmsi?: string;
    cause?: string;
} {
    const rslMsgType = body[1]!;
    const rslInfo = RSL_MSG_NAMES[rslMsgType];
    const rslName = rslInfo?.name ?? `RSL Msg 0x${rslMsgType.toString(16).padStart(2, '0')}`;

    // Check for embedded L3 inside EST_IND / DATA_IND / DATA_REQ / UNIT_DATA_*
    if (rslMsgType === 0x01 || rslMsgType === 0x02 || rslMsgType === 0x06 || rslMsgType === 0x0a || rslMsgType === 0x0b) {
        const innerL3 = extractRslL3Payload(body);
        if (innerL3) {
            const decodedL3 = decodeGsmL3(innerL3);
            if (decodedL3) {
                return {
                    channel: 'ABIS/RSL',
                    protocol: `${decodedL3.protocol} (RSL)`,
                    messageType: decodedL3.messageType,
                    summary: `${rslName} -> ${decodedL3.summary}`,
                    category: decodedL3.category,
                    severity: decodedL3.severity,
                    ...(decodedL3.imsi ? { imsi: decodedL3.imsi } : {}),
                    ...(decodedL3.tmsi ? { tmsi: decodedL3.tmsi } : {}),
                    ...(decodedL3.cause ? { cause: decodedL3.cause } : {}),
                };
            }
        }
    }
    return {
        channel: 'ABIS/RSL',
        protocol: 'Abis RSL',
        messageType: rslName,
        summary: `${rslName} (${body.length}B)`,
        category: rslInfo?.category ?? 'abis',
        severity: rslInfo?.severity ?? 'info',
    };
}

function decodeAbisPayload(payload: Buffer, subType: number): {
    channel: string;
    protocol: string;
    messageType: string;
    summary: string;
    category: SignalingCategory;
    severity: SignalingSeverity;
    imsi?: string;
    tmsi?: string;
    cause?: string;
} {
    // 1. Check IPA framing: [len_hi, len_lo, proto, ...body]
    if (payload.length >= 3) {
        const ipaLen = payload.readUInt16BE(0);
        const ipaProto = payload[2]!;
        if (ipaLen > 0 && 3 + ipaLen <= payload.length) {
            const body = payload.subarray(3, 3 + ipaLen);
            if (ipaProto === 0xfe && body.length >= 1) {
                const ccmName = IPA_CCM_NAMES[body[0]!] ?? `IPA CCM 0x${body[0]!.toString(16)}`;
                return {
                    channel: subType === 0x01 ? 'ABIS/OML' : 'ABIS/RSL',
                    protocol: 'IPA CCM',
                    messageType: ccmName,
                    summary: `${ccmName} (${ipaLen}B)`,
                    category: 'abis',
                    severity: 'info',
                };
            }
            if (ipaProto === 0xff && body.length >= 5) {
                return decodeOmlBody(body);
            }
            if (ipaProto <= 0x03 && body.length >= 2) {
                return decodeRslBody(body);
            }
        }
    }

    // 2. Fallback: standard Q.921 LAPD Abis frame ([addr0(SAPI<<2), addr1(TEI<<1|1), ctrl(1-2B), ...body])
    if (payload.length >= 5 && (payload[1]! & 0x01) === 0x01) {
        const sapi = (payload[0]! >> 2) & 0x3f;
        const isIFrame = (payload[2]! & 0x01) === 0;
        const hdrLen = isIFrame ? 4 : 3;
        if (hdrLen + 2 <= payload.length) {
            const body = payload.subarray(hdrLen);
            if (sapi === 0) return decodeRslBody(body);
            if (sapi === 62) return decodeOmlBody(body);
        }
    }

    return {
        channel: subType === 0x01 ? 'ABIS/OML' : 'ABIS/RSL',
        protocol: 'Abis IPA',
        messageType: 'Abis Frame',
        summary: `Abis payload (${payload.length}B)`,
        category: 'abis',
        severity: 'info',
    };
}

export function decodeGsmtapPacket(
    raw: Buffer,
    meta: { seq: number; timestampMs?: number; source?: SignalingSource },
): SignalingEvent | null {
    if (raw.length < 16) return null;
    const version = raw[0]!;
    if (version !== GSMTAP_VERSION) return null;

    const hdrLenBytes = raw[1]! * 4;
    if (hdrLenBytes < 16 || hdrLenBytes > raw.length) return null;

    const typeCode = raw[2]!;
    const timeslot = raw[3]!;
    const arfcnRaw = raw.readUInt16BE(4);
    const direction: SignalingDirection = (arfcnRaw & GSMTAP_ARFCN_F_UPLINK) !== 0 ? 'UL' : 'DL';
    const arfcn = arfcnRaw & 0x3fff;
    const signalDbm = raw.readInt8(6);
    const snrDb = raw.readInt8(7);
    const frameNumber = raw.readUInt32BE(8);
    const subType = raw[12]!;
    const subSlot = raw[14]!;
    const payload = raw.subarray(hdrLenBytes);

    const timestampMs = meta.timestampMs ?? Date.now();
    const timestamp = new Date(timestampMs).toISOString();
    const source: SignalingSource = meta.source ?? (typeCode === GSMTAP_TYPE_ABIS ? 'abis-tap' : 'gsmtap-udp');
    const payloadHex = raw.subarray(0, Math.min(raw.length, 512)).toString('hex').toUpperCase();

    let gsmtapType = `TYPE_0x${typeCode.toString(16)}`;
    let channel = 'UNKNOWN';
    let protocol = 'GSMTAP';
    let messageType = 'Raw Frame';
    let summary = `GSMTAP type=0x${typeCode.toString(16)} (${payload.length}B)`;
    let category: SignalingCategory = 'other';
    let severity: SignalingSeverity = 'info';
    let imsi: string | undefined;
    let tmsi: string | undefined;
    let cause: string | undefined;

    if (typeCode === GSMTAP_TYPE_UM) {
        gsmtapType = 'UM';
        const isAcch = (subType & 0x80) !== 0;
        const baseName = UM_CHANNEL_NAMES[subType & 0x7f] ?? `CH_0x${subType.toString(16)}`;
        channel = isAcch ? `S/F-ACCH(${baseName})` : baseName;

        if ((subType & 0x7f) === 0x03) {
            // 1-byte RACH Channel Request
            const ra = payload[0] ?? 0;
            protocol = 'GSM RR';
            messageType = 'RACH Channel Request';
            summary = `Channel Request RA=0x${ra.toString(16).padStart(2, '0').toUpperCase()} · FN ${frameNumber}`;
            category = 'rach';
            severity = 'info';
        } else {
            const l3 = extractUmL3(subType, payload);
            const decoded = l3 ? decodeGsmL3(l3) : null;
            if (decoded) {
                protocol = decoded.protocol;
                messageType = decoded.messageType;
                summary = decoded.summary;
                category = decoded.category;
                severity = decoded.severity;
                imsi = decoded.imsi;
                tmsi = decoded.tmsi;
                cause = decoded.cause;
            } else {
                protocol = 'GSM Um';
                messageType = `${channel} Frame`;
                summary = `${channel} payload (${payload.length}B)`;
                category = 'um';
            }
        }
    } else if (typeCode === GSMTAP_TYPE_ABIS) {
        gsmtapType = 'ABIS';
        const abis = decodeAbisPayload(payload, subType);
        channel = abis.channel;
        protocol = abis.protocol;
        messageType = abis.messageType;
        summary = abis.summary;
        category = abis.category;
        severity = abis.severity;
        imsi = abis.imsi;
        tmsi = abis.tmsi;
        cause = abis.cause;
    } else if (typeCode === GSMTAP_TYPE_LTE_RRC || typeCode === GSMTAP_TYPE_LTE_MAC) {
        gsmtapType = typeCode === GSMTAP_TYPE_LTE_RRC ? 'LTE_RRC' : 'LTE_MAC';
        channel = gsmtapType;
        protocol = gsmtapType;
        messageType = `${gsmtapType} PDU`;
        summary = `${gsmtapType} (${payload.length}B)`;
        category = 'lte';
    } else if (typeCode === GSMTAP_TYPE_OSMOCORE_LOG) {
        gsmtapType = 'OSMO_LOG';
        channel = 'LOG';
        protocol = 'Osmocore';
        messageType = 'Log Event';
        const text = payload.toString('utf8').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
        summary = text.slice(0, 140) || `Osmocore log (${payload.length}B)`;
        category = 'log';
    }

    return {
        seq: meta.seq,
        timestamp,
        timestampMs,
        source,
        direction,
        gsmtapType,
        channel,
        protocol,
        messageType,
        summary,
        category,
        severity,
        arfcn,
        timeslot,
        subSlot,
        frameNumber,
        signalDbm,
        snrDb,
        ...(imsi ? { imsi } : {}),
        ...(tmsi ? { tmsi } : {}),
        ...(cause ? { cause } : {}),
        lengthBytes: raw.length,
        payloadHex,
    };
}

/**
 * Helper to encode a standard 16-byte GSMTAP v2 Um packet.
 */
export function buildUmGsmtapPacket(opts: {
    direction: SignalingDirection;
    arfcn: number;
    timeslot: number;
    subType: number;
    frameNumber: number;
    signalDbm: number;
    snrDb: number;
    payload: Buffer;
}): Buffer {
    const hdr = Buffer.alloc(16);
    hdr[0] = GSMTAP_VERSION;
    hdr[1] = 4; // 16 bytes
    hdr[2] = GSMTAP_TYPE_UM;
    hdr[3] = opts.timeslot & 0x07;
    const arfcnField = (opts.arfcn & 0x3fff) | (opts.direction === 'UL' ? GSMTAP_ARFCN_F_UPLINK : 0);
    hdr.writeUInt16BE(arfcnField, 4);
    hdr.writeInt8(Math.max(-128, Math.min(127, Math.round(opts.signalDbm))), 6);
    hdr.writeInt8(Math.max(-128, Math.min(127, Math.round(opts.snrDb))), 7);
    hdr.writeUInt32BE(opts.frameNumber >>> 0, 8);
    hdr[12] = opts.subType & 0xff;
    hdr[13] = 0;
    hdr[14] = 0;
    hdr[15] = 0;
    return Buffer.concat([hdr, opts.payload]);
}
