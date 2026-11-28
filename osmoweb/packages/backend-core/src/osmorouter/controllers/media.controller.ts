import type WebSocket from 'ws';
import type { IncomingMessage } from 'http';
import type { LoggerFactory, OsmoController, OsmoRequestContext } from '@/osmorouter/controllers/controller.type';
import { isOsmoAdmin } from '@/osmorouter/controllers/controller.type';
import { OsmoUdpClient } from '@/osmorouter/osmoudp.client';
import type { OsmoParams } from '@/osmorouter/lib/common.types';
import { OsmoServices } from '@/osmorouter/lib/common.types';
import { getBtsManagerInstance } from '@/osmo/bts.manager';
import type { LoggerInterface } from '@websdr/core/utils';
import { SimpleLogger } from '@websdr/core/utils';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;

function toBuffer(data: unknown): Buffer | undefined {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return undefined;
}

export class MediaController implements OsmoController {
    protected readonly logger: LoggerInterface;
    protected readonly createLogger: LoggerFactory;
    protected readonly handshakeTimeoutMs: number;

    constructor(
        private readonly osmoParams: OsmoParams,
        logger?: LoggerInterface,
        loggerFactory?: LoggerFactory,
        handshakeTimeoutMs?: number,
    ) {
        this.logger = logger ?? new SimpleLogger(MediaController.name);
        this.createLogger = loggerFactory ?? ((context: string) => logger ?? new SimpleLogger(context));
        const envTimeout = Number(process.env.OSMO_MEDIA_HANDSHAKE_TIMEOUT_MS);
        this.handshakeTimeoutMs = handshakeTimeoutMs
            ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_HANDSHAKE_TIMEOUT_MS);
    }

    handle = async (client: WebSocket, clientreq: IncomingMessage, context?: OsmoRequestContext) => {
        const clientId = `${clientreq?.socket?.remoteAddress ?? 'unknown'}:${clientreq?.socket?.remotePort ?? 0}`;
        let btsId: number | undefined;
        let port = -1;
        let udpReady = false;
        let closed = false;

        const service = this.osmoParams.services[OsmoServices.OSMO_UDP_MEDIA];
        if (service === undefined) {
            this.logger.error('MEDIA service not found');
            client.close();
            return;
        }
        const osmoClient = new OsmoUdpClient(service, `MEDIA (${clientId})`, this.createLogger(OsmoUdpClient.name));

        let resolveHandshake!: () => void;
        let handshakeSettled = false;
        const handshakeDone = new Promise<void>((resolve) => {
            resolveHandshake = () => {
                if (!handshakeSettled) {
                    handshakeSettled = true;
                    resolve();
                }
            };
        });

        const safeSendJson = (payload: Record<string, unknown>) => {
            if (client.readyState === client.OPEN) {
                client.send(JSON.stringify(payload));
            }
        };

        const abortConnection = (code: number, reason: string, errorCode?: number) => {
            closed = true;
            udpReady = false;
            if (errorCode !== undefined) {
                safeSendJson({ error: { code: errorCode, description: reason } });
            }
            if (client.readyState === client.OPEN) {
                client.close(code, reason);
            }
            osmoClient.disconnect();
            resolveHandshake();
        };

        client.onmessage = (msg: WebSocket.MessageEvent) => {
            try {
                if (typeof msg.data === 'string') {
                    let req: any;
                    try {
                        req = JSON.parse(msg.data);
                    } catch {
                        this.logger.warn?.(`Client ${clientId} sent invalid JSON on MEDIA`);
                        safeSendJson({ error: { code: 400, description: 'Invalid JSON payload' } });
                        return;
                    }
                    if (req && typeof req === 'object' && req.bts !== undefined) {
                        if (port >= 0) return; // Handshake already completed
                        const requestedBtsId = Number(req.bts);
                        if (!Number.isInteger(requestedBtsId) || requestedBtsId < 0) {
                            abortConnection(1008, 'Invalid BTS id', 400);
                            return;
                        }
                        if (!context?.user) {
                            this.logger.warn?.(`Unauthenticated MEDIA attach attempt for bts ${requestedBtsId} from ${clientId}`);
                            abortConnection(1008, 'Unauthorized', 401);
                            return;
                        }
                        const bts = getBtsManagerInstance().getById(requestedBtsId);
                        if (!bts) {
                            this.logger.warn?.(`Client ${clientId} requested unknown bts ${requestedBtsId}`);
                            abortConnection(1008, 'BTS not found', 404);
                            return;
                        }
                        if (!isOsmoAdmin(context.user) && bts.uuid !== context.user.userId) {
                            this.logger.warn?.(`Client ${clientId} (user ${context.user.userId}) forbidden from attaching to bts ${requestedBtsId} owned by ${bts.uuid}`);
                            abortConnection(1008, 'Forbidden', 403);
                            return;
                        }
                        btsId = requestedBtsId;
                        port = bts.btsCfg.osmux_port;
                        getBtsManagerInstance().markSeenById(btsId);
                        this.logger.log(`Client ${clientId} choose bts ${requestedBtsId} with port ${port}`);
                        resolveHandshake();
                    }
                } else {
                    const binary = toBuffer(msg.data);
                    if (!binary) return;
                    if (port < 0 || !udpReady) {
                        this.logger.warn?.(`Ignoring binary MEDIA frame from ${clientId} before BTS handshake completes`);
                        return;
                    }
                    if (btsId !== undefined) getBtsManagerInstance().markSeenById(btsId);
                    this.logger.debug?.(`Media send to client ${clientId}:`, binary.toString('hex'));
                    osmoClient.send(binary);
                }
            } catch (err) {
                this.logger.error(err);
            }
        };

        client.onclose = () => {
            closed = true;
            udpReady = false;
            if (btsId !== undefined) getBtsManagerInstance().markDisconnectedById(btsId);
            osmoClient.disconnect();
            resolveHandshake();
        };

        client.onerror = () => {
            closed = true;
            udpReady = false;
            if (btsId !== undefined) getBtsManagerInstance().markDisconnectedById(btsId);
            osmoClient.disconnect();
            resolveHandshake();
        };

        if (client.readyState !== client.OPEN) {
            closed = true;
            resolveHandshake();
        }

        const handshakeTimer = setTimeout(() => {
            if (!handshakeSettled) {
                this.logger.warn?.(`MEDIA handshake timed out for client ${clientId}`);
                abortConnection(1008, 'Handshake timeout', 408);
            }
        }, this.handshakeTimeoutMs);

        try {
            await handshakeDone;
        } finally {
            clearTimeout(handshakeTimer);
        }

        if (closed || port < 0 || client.readyState !== client.OPEN) {
            osmoClient.disconnect();
            if (client.readyState === client.OPEN) {
                client.close(1008, 'Handshake incomplete');
            }
            if (btsId !== undefined) getBtsManagerInstance().markDisconnectedById(btsId);
            return;
        }

        try {
            await osmoClient.connect(port);
            if (closed || client.readyState !== client.OPEN) {
                return;
            }
            udpReady = true;

            for await (const buffer of osmoClient.get()) {
                if (closed || client.readyState !== client.OPEN) {
                    this.logger.log(`MEDIA disconnect from WebSocket client ${clientId}`);
                    break;
                }
                if (buffer !== undefined) {
                    if (btsId !== undefined) getBtsManagerInstance().markSeenById(btsId);
                    client.send(buffer, (error) => {
                        if (error) {
                            this.logger.error(`MEDIA send error for ${clientId}:`, error);
                            closed = true;
                            osmoClient.disconnect();
                        }
                    });
                }
            }
        } catch (err) {
            this.logger.error(`MEDIA bridge error for ${clientId}:`, err);
        } finally {
            udpReady = false;
            osmoClient.disconnect();
            if (client.readyState === client.OPEN) {
                client.close();
            }
            if (btsId !== undefined) getBtsManagerInstance().markDisconnectedById(btsId);
        }
    };
}
