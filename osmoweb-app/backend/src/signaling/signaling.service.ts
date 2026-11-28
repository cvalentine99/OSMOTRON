import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import dgram from 'node:dgram';
import { decodeGsmtapPacket } from './gsmtap-decoder';
import { buildGsmtapPcap } from './pcap-writer';
import type {
    SignalingCategory,
    SignalingEvent,
    SignalingEventsResponse,
    SignalingSource,
    SignalingStats,
    SignalingStatusResponse,
} from './signaling.types';

const MAX_BUFFER_SIZE = 1000;
const MAX_PACKET_BYTES = 4096;

interface StoredSignalingEntry {
    event: SignalingEvent;
    raw: Buffer;
}

export interface QuerySignalingFilter {
    category?: string;
    search?: string;
    limit?: number;
}

export type SignalingStreamMessage =
    | { type: 'SIGNALING_EVENT'; event: SignalingEvent }
    | { type: 'SIGNALING_CLEARED' };

@Injectable()
export class SignalingService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(SignalingService.name);
    private socket: dgram.Socket | null = null;
    private listening = false;
    private bindError: string | undefined;
    private bindHost = '127.0.0.1';
    private bindPort = 4729;

    private seqCounter = 0;
    private totalCaptured = 0;
    private rachCount = 0;
    private pagingCount = 0;
    private mobilityCount = 0;
    private smsUssdCount = 0;
    private abisCount = 0;
    private rejectErrorCount = 0;
    private readonly uniqueImsis = new Set<string>();

    private readonly ring: StoredSignalingEntry[] = [];
    private readonly listeners = new Set<(msg: SignalingStreamMessage) => void>();

    constructor(private readonly configService: ConfigService) {}

    onModuleInit(): void {
        this.bindHost =
            (this.configService.get<string>('GSMTAP_BIND_HOST') || process.env.GSMTAP_BIND_HOST || '127.0.0.1').trim() ||
            '127.0.0.1';
        const rawPort = this.configService.get<string>('GSMTAP_PORT') || process.env.GSMTAP_PORT || '4729';
        const parsedPort = Number.parseInt(rawPort, 10);
        this.bindPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4729;

        const disabled =
            (this.configService.get<string>('GSMTAP_DISABLE_SOCKET') ?? process.env.GSMTAP_DISABLE_SOCKET) === 'true';
        if (disabled) {
            this.listening = false;
            return;
        }

        this.startUdpListener();
    }

    onModuleDestroy(): void {
        if (this.socket) {
            try {
                this.socket.close();
            } catch {
                // ignore close errors during shutdown
            }
            this.socket = null;
        }
        this.listening = false;
        this.listeners.clear();
    }

    private startUdpListener(): void {
        try {
            const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            this.socket = sock;

            sock.on('error', (err: Error) => {
                this.listening = false;
                this.bindError = err.message;
                this.logger.warn(`GSMTAP UDP listener (${this.bindHost}:${this.bindPort}) warning: ${err.message}`);
            });

            sock.on('listening', () => {
                this.listening = true;
                this.bindError = undefined;
                const addr = sock.address();
                this.logger.log(`GSMTAP UDP listener active on ${addr.address}:${addr.port}`);
            });

            sock.on('message', (msg: Buffer) => {
                this.ingestRawGsmtap(msg);
            });

            sock.bind(this.bindPort, this.bindHost);
        } catch (err) {
            this.listening = false;
            this.bindError = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Failed to initialize GSMTAP UDP listener: ${this.bindError}`);
        }
    }

    subscribe(listener: (msg: SignalingStreamMessage) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private broadcast(msg: SignalingStreamMessage): void {
        for (const listener of this.listeners) {
            try {
                listener(msg);
            } catch {
                // ignore failing WS listener
            }
        }
    }

    ingestRawGsmtap(raw: Buffer, sourceOverride?: SignalingSource, timestampMsOverride?: number): SignalingEvent | null {
        if (!Buffer.isBuffer(raw) || raw.length < 16 || raw.length > MAX_PACKET_BYTES) {
            return null;
        }

        const seq = ++this.seqCounter;
        const decoded = decodeGsmtapPacket(raw, {
            seq,
            ...(timestampMsOverride !== undefined ? { timestampMs: timestampMsOverride } : {}),
            ...(sourceOverride !== undefined ? { source: sourceOverride } : {}),
        });
        if (!decoded) {
            this.seqCounter--;
            return null;
        }

        // Copy raw buffer so caller buffer reuse cannot mutate PCAP store
        const rawCopy = Buffer.from(raw);
        this.ring.push({ event: decoded, raw: rawCopy });
        if (this.ring.length > MAX_BUFFER_SIZE) {
            this.ring.shift();
        }

        this.totalCaptured++;
        if (decoded.category === 'rach') this.rachCount++;
        else if (decoded.category === 'paging') this.pagingCount++;
        else if (decoded.category === 'mobility') this.mobilityCount++;
        else if (decoded.category === 'sms_ussd') this.smsUssdCount++;
        else if (decoded.category === 'abis') this.abisCount++;

        if (decoded.severity === 'error' || decoded.severity === 'warn') this.rejectErrorCount++;
        if (decoded.imsi) {
            this.uniqueImsis.add(decoded.imsi);
            if (this.uniqueImsis.size > 200) {
                const oldest = this.uniqueImsis.values().next().value;
                if (oldest) this.uniqueImsis.delete(oldest);
            }
        }

        this.broadcast({ type: 'SIGNALING_EVENT', event: decoded });

        return decoded;
    }

    private isAbisTapEnabled(): boolean {
        return (this.configService.get<string>('OSMO_GSMTAP_ABIS_TAP') ?? process.env.OSMO_GSMTAP_ABIS_TAP) === 'true';
    }

    getStats(): SignalingStats {
        return {
            totalCaptured: this.totalCaptured,
            bufferedCount: this.ring.length,
            maxBufferSize: MAX_BUFFER_SIZE,
            rachCount: this.rachCount,
            pagingCount: this.pagingCount,
            mobilityCount: this.mobilityCount,
            smsUssdCount: this.smsUssdCount,
            abisCount: this.abisCount,
            rejectErrorCount: this.rejectErrorCount,
            uniqueImsis: Array.from(this.uniqueImsis).slice(-32),
        };
    }

    getStatus(): SignalingStatusResponse {
        return {
            listening: this.listening,
            bindHost: this.bindHost,
            bindPort: this.bindPort,
            abisTapEnabled: this.isAbisTapEnabled(),
            ...(this.bindError ? { error: this.bindError } : {}),
            stats: this.getStats(),
        };
    }

    private filterEntries(filter?: QuerySignalingFilter): StoredSignalingEntry[] {
        const cat = filter?.category?.trim().toLowerCase();
        const search = filter?.search?.trim().toLowerCase();

        return this.ring.filter(({ event }) => {
            if (cat && cat !== 'all') {
                if (cat === 'errors') {
                    if (event.severity !== 'error' && event.severity !== 'warn') return false;
                } else if (cat === 'um') {
                    if (event.gsmtapType !== 'UM') return false;
                } else if (event.category !== (cat as SignalingCategory)) {
                    return false;
                }
            }

            if (search) {
                const haystack = [
                    event.channel,
                    event.protocol,
                    event.messageType,
                    event.summary,
                    event.imsi ?? '',
                    event.tmsi ?? '',
                    event.cause ?? '',
                    String(event.arfcn),
                ]
                    .join(' ')
                    .toLowerCase();
                if (!haystack.includes(search)) return false;
            }

            return true;
        });
    }

    queryEvents(filter?: QuerySignalingFilter): SignalingEventsResponse {
        const matched = this.filterEntries(filter);
        const requestedLimit = Number(filter?.limit ?? 250);
        const limit = Number.isFinite(requestedLimit) ? Math.min(500, Math.max(1, Math.round(requestedLimit))) : 250;
        const sliced = matched.slice(-limit).map((e) => e.event);

        return {
            events: sliced,
            totalMatched: matched.length,
            stats: this.getStats(),
        };
    }

    clear(): SignalingStatusResponse {
        this.ring.length = 0;
        this.totalCaptured = 0;
        this.rachCount = 0;
        this.pagingCount = 0;
        this.mobilityCount = 0;
        this.smsUssdCount = 0;
        this.abisCount = 0;
        this.rejectErrorCount = 0;
        this.uniqueImsis.clear();
        this.broadcast({ type: 'SIGNALING_CLEARED' });
        return this.getStatus();
    }

    exportPcap(filter?: QuerySignalingFilter): Buffer {
        const matched = this.filterEntries(filter);
        return buildGsmtapPcap(
            matched.map(({ event, raw }) => ({
                timestampMs: event.timestampMs,
                gsmtapPayload: raw,
            })),
        );
    }
}
