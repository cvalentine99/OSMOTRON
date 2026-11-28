import type WebSocket from 'ws';
import type { IncomingMessage } from 'http';
import type { LoggerFactory, OsmoController, OsmoRequestContext } from '@/osmorouter/controllers/controller.type';
import { OsmoTcpClient } from '@/osmorouter/osmotcp.client';
import { emitAbisGsmtap } from '@/osmorouter/gsmtapTap';
import { OsmoServices } from '@/osmorouter/lib/common.types';
import type { OsmoParams } from '@/osmorouter/lib/common.types';
import type { LoggerInterface } from '@websdr/core/utils';
import { SimpleLogger } from '@websdr/core/utils';

function toBuffer(data: unknown): Buffer | undefined {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return undefined;
}

export class AbisOmlController implements OsmoController {
    protected readonly logger: LoggerInterface;
    protected readonly createLogger: LoggerFactory;

    constructor(private readonly osmoParams: OsmoParams, logger?: LoggerInterface, loggerFactory?: LoggerFactory) {
        this.logger = logger ?? new SimpleLogger(AbisOmlController.name);
        this.createLogger = loggerFactory ?? ((context: string) => logger ?? new SimpleLogger(context));
    }

    async handle(client: WebSocket, _request: IncomingMessage, _context?: OsmoRequestContext) {
        const service = this.osmoParams.services[OsmoServices.OSMO_TCP_ABIS_OML];
        if (service === undefined) {
            this.logger.error('OML service not found');
            client.close();
            return;
        }
        const osmoClient = new OsmoTcpClient(service, 'OML', this.createLogger(OsmoTcpClient.name));

        client.onmessage = (msg: WebSocket.MessageEvent) => {
            const binary = toBuffer(msg.data);
            if (binary) {
                this.logger.debug?.('ABIS_OML send: ', binary.toString('hex'));
                emitAbisGsmtap('OML', 'UL', binary);
                osmoClient.send(binary);
            }
        };

        client.onclose = () => {
            osmoClient.disconnect();
        };

        client.onerror = () => {
            osmoClient.disconnect();
        };

        if (client.readyState !== client.OPEN) {
            osmoClient.disconnect();
            return;
        }

        osmoClient.connect();

        try {
            for await (const buffer of osmoClient.get()) {
                if (!osmoClient.connected || client.readyState !== client.OPEN) {
                    this.logger.log('OML disconnected from WebSocket client');
                    break;
                }
                if (buffer !== undefined) {
                    emitAbisGsmtap('OML', 'DL', buffer);
                    client.send(buffer, (error) => {
                        if (error) {
                            this.logger.error('ABIS_OML send error:', error);
                            osmoClient.disconnect();
                        }
                    });
                }
            }
        } finally {
            osmoClient.disconnect();
            if (client.readyState === client.OPEN) {
                client.close();
            }
        }
    }
}
