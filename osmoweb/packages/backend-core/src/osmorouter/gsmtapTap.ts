import dgram from 'node:dgram';

const GSMTAP_VERSION = 0x02;
const GSMTAP_HDR_LEN_WORDS = 4; // 16 bytes
const GSMTAP_TYPE_ABIS = 0x02;
const GSMTAP_ARFCN_F_UPLINK = 0x4000;

let sharedSocket: dgram.Socket | null = null;

/**
 * Splits a TCP chunk containing one or more concatenated IPA frames
 * ([len_hi, len_lo, proto, payload...]) into individual IPA frames.
 * Falls back to [payload] if framing does not align cleanly.
 */
export function splitIpaFrames(payload: Buffer): Buffer[] {
    if (payload.length < 3) return payload.length > 0 ? [payload] : [];

    const frames: Buffer[] = [];
    let offset = 0;
    while (offset + 3 <= payload.length) {
        const frameLen = payload.readUInt16BE(offset);
        const total = 3 + frameLen;
        if (frameLen === 0 || offset + total > payload.length) {
            return frames.length > 0 ? [...frames, payload.subarray(offset)] : [payload];
        }
        frames.push(payload.subarray(offset, offset + total));
        offset += total;
    }
    if (offset < payload.length) {
        frames.push(payload.subarray(offset));
    }
    return frames.length > 0 ? frames : [payload];
}

export function buildAbisGsmtapPacket(
    plane: 'OML' | 'RSL',
    direction: 'UL' | 'DL',
    payload: Buffer,
    arfcn = 0,
): Buffer {
    const hdr = Buffer.alloc(16);
    hdr[0] = GSMTAP_VERSION;
    hdr[1] = GSMTAP_HDR_LEN_WORDS;
    hdr[2] = GSMTAP_TYPE_ABIS;
    hdr[3] = plane === 'OML' ? 0 : 1; // timeslot tag: 0=OML, 1=RSL
    const arfcnField = (arfcn & 0x3fff) | (direction === 'UL' ? GSMTAP_ARFCN_F_UPLINK : 0);
    hdr.writeUInt16BE(arfcnField, 4);
    hdr.writeInt8(0, 6); // signal_dbm
    hdr.writeInt8(0, 7); // snr_db
    hdr.writeUInt32BE(0, 8); // frame_number
    hdr[12] = plane === 'OML' ? 0x01 : 0x02; // sub_type tag
    hdr[13] = 0; // antenna_nr
    hdr[14] = 0; // sub_slot
    hdr[15] = 0; // res
    return Buffer.concat([hdr, payload]);
}

function getTapSocket(): dgram.Socket | null {
    if (sharedSocket) return sharedSocket;
    try {
        const sock = dgram.createSocket('udp4');
        sock.on('error', () => {
            // Fire-and-forget tap must never disrupt Abis traffic
        });
        sock.unref();
        sharedSocket = sock;
        return sock;
    } catch {
        return null;
    }
}

/**
 * Emits fire-and-forget GSMTAP v2 (ABIS) UDP datagrams (one per IPA frame)
 * when OSMO_GSMTAP_ABIS_TAP=true. Strictly non-blocking and disabled by default.
 */
export function emitAbisGsmtap(plane: 'OML' | 'RSL', direction: 'UL' | 'DL', payload: Buffer): void {
    if (process.env.OSMO_GSMTAP_ABIS_TAP !== 'true' || payload.length === 0) {
        return;
    }
    const sock = getTapSocket();
    if (!sock) return;

    const host = (process.env.OSMO_GSMTAP_HOST || '127.0.0.1').trim() || '127.0.0.1';
    const rawPort = Number.parseInt(process.env.OSMO_GSMTAP_PORT || '4729', 10);
    const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 4729;

    const frames = splitIpaFrames(payload);
    for (const frame of frames) {
        try {
            const packet = buildAbisGsmtapPacket(plane, direction, frame);
            sock.send(packet, port, host, () => {
                // ignore delivery errors (UDP best-effort)
            });
        } catch {
            // never impact Abis transport
        }
    }
}
