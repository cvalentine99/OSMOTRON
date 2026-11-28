export interface PcapPacketInput {
    timestampMs: number;
    gsmtapPayload: Buffer;
}

const PCAP_GLOBAL_MAGIC = 0xa1b2c3d4;
const PCAP_VERSION_MAJOR = 2;
const PCAP_VERSION_MINOR = 4;
const PCAP_SNAPLEN = 65535;
const DLT_EN10MB = 1; // Ethernet
const GSMTAP_UDP_PORT = 4729;

export function computeIpv4Checksum(hdr: Buffer): number {
    let sum = 0;
    for (let i = 0; i < hdr.length; i += 2) {
        if (i === 10) continue; // skip checksum field itself
        sum += hdr.readUInt16BE(i);
    }
    while (sum > 0xffff) {
        sum = (sum & 0xffff) + (sum >>> 16);
    }
    return (~sum) & 0xffff;
}

function wrapGsmtapInEthernetIpv4Udp(gsmtapPayload: Buffer, ipId: number): Buffer {
    const ethLen = 14;
    const ipLen = 20;
    const udpLen = 8;
    const totalIpLen = ipLen + udpLen + gsmtapPayload.length;
    const frame = Buffer.alloc(ethLen + totalIpLen);

    // Ethernet header (14B): loopback-style local MACs, EtherType 0x0800 (IPv4)
    frame[0] = 0x02;
    frame[5] = 0x01;
    frame[6] = 0x02;
    frame[11] = 0x02;
    frame.writeUInt16BE(0x0800, 12);

    // IPv4 header (20B): 127.0.0.1 -> 127.0.0.1, proto 17 (UDP)
    const ip = frame.subarray(ethLen, ethLen + ipLen);
    ip[0] = 0x45; // version 4, IHL 5 (20 bytes)
    ip[1] = 0x00; // DSCP/ECN
    ip.writeUInt16BE(totalIpLen, 2);
    ip.writeUInt16BE(ipId & 0xffff, 4);
    ip.writeUInt16BE(0x4000, 6); // DF flag
    ip[8] = 64; // TTL
    ip[9] = 17; // UDP
    ip.writeUInt16BE(0, 10); // checksum placeholder
    ip[12] = 127;
    ip[13] = 0;
    ip[14] = 0;
    ip[15] = 1;
    ip[16] = 127;
    ip[17] = 0;
    ip[18] = 0;
    ip[19] = 1;
    ip.writeUInt16BE(computeIpv4Checksum(ip), 10);

    // UDP header (8B): 4729 -> 4729 (standard GSMTAP port so Wireshark auto-dissects)
    const udp = frame.subarray(ethLen + ipLen, ethLen + ipLen + udpLen);
    udp.writeUInt16BE(GSMTAP_UDP_PORT, 0);
    udp.writeUInt16BE(GSMTAP_UDP_PORT, 2);
    udp.writeUInt16BE(udpLen + gsmtapPayload.length, 4);
    udp.writeUInt16BE(0, 6); // UDP checksum optional in IPv4

    gsmtapPayload.copy(frame, ethLen + ipLen + udpLen);
    return frame;
}

/**
 * Encodes captured GSMTAP v2 frames into a standard libpcap v2.4 binary buffer
 * ready for direct inspection in Wireshark (Ethernet/IPv4/UDP:4729/GSMTAP).
 */
export function buildGsmtapPcap(packets: PcapPacketInput[]): Buffer {
    const globalHdr = Buffer.alloc(24);
    globalHdr.writeUInt32LE(PCAP_GLOBAL_MAGIC, 0);
    globalHdr.writeUInt16LE(PCAP_VERSION_MAJOR, 4);
    globalHdr.writeUInt16LE(PCAP_VERSION_MINOR, 6);
    globalHdr.writeInt32LE(0, 8); // thiszone
    globalHdr.writeUInt32LE(0, 12); // sigfigs
    globalHdr.writeUInt32LE(PCAP_SNAPLEN, 16);
    globalHdr.writeUInt32LE(DLT_EN10MB, 20);

    const chunks: Buffer[] = [globalHdr];

    for (let i = 0; i < packets.length; i++) {
        const pkt = packets[i]!;
        if (pkt.gsmtapPayload.length === 0 || pkt.gsmtapPayload.length > 65000) continue;
        const ethFrame = wrapGsmtapInEthernetIpv4Udp(pkt.gsmtapPayload, i + 1);
        const recHdr = Buffer.alloc(16);
        const tsSec = Math.floor(pkt.timestampMs / 1000);
        const tsUsec = Math.floor((pkt.timestampMs % 1000) * 1000);
        recHdr.writeUInt32LE(tsSec >>> 0, 0);
        recHdr.writeUInt32LE(tsUsec >>> 0, 4);
        recHdr.writeUInt32LE(ethFrame.length >>> 0, 8);
        recHdr.writeUInt32LE(ethFrame.length >>> 0, 12);
        chunks.push(recHdr, ethFrame);
    }

    return Buffer.concat(chunks);
}
