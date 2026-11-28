import type WebSocket from 'ws';
import type { IncomingMessage } from 'http';
import type { LoggerFactory, OsmoController, OsmoRequestContext } from '@/osmorouter/controllers/controller.type';
import { OsmoTcpClient } from '@/osmorouter/osmotcp.client';
import { emitAbisGsmtap } from '@/osmorouter/gsmtapTap';
import type { OsmoParams } from '@/osmorouter/lib/common.types';
import { OsmoServices } from '@/osmorouter/lib/common.types';
import type { LoggerInterface } from '@websdr/core/utils';
import { SimpleLogger } from '@websdr/core/utils';

function toBuffer(data: unknown): Buffer | undefined {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return undefined;
}

export class AbisRslController implements OsmoController {
    protected readonly logger: LoggerInterface;
    protected readonly createLogger: LoggerFactory;

    constructor(private readonly osmoParams: OsmoParams, logger?: LoggerInterface, loggerFactory?: LoggerFactory) {
        this.logger = logger ?? new SimpleLogger(AbisRslController.name);
        this.createLogger = loggerFactory ?? ((context: string) => logger ?? new SimpleLogger(context));
    }

    handle = async (client: WebSocket, _request?: IncomingMessage, _context?: OsmoRequestContext) => {
        const service = this.osmoParams.services[OsmoServices.OSMO_TCP_ABIS_RSL];
        if (service === undefined) {
            this.logger.error('RSL service not found');
            client.close();
            return;
        }
        const osmoClient = new OsmoTcpClient(service, 'RSL', this.createLogger(OsmoTcpClient.name));

        client.onmessage = (msg: WebSocket.MessageEvent) => {
            const binary = toBuffer(msg.data);
            if (binary) {
                this.logger.debug?.('ABIS_RSL send: ', binary.toString('hex'));
                emitAbisGsmtap('RSL', 'UL', binary);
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
                    this.logger.log('RSL disconnected from WebSocket client');
                    break;
                }
                if (buffer !== undefined) {
                    emitAbisGsmtap('RSL', 'DL', buffer);
                    client.send(buffer, (error) => {
                        if (error) {
                            this.logger.error('ABIS_RSL send error:', error);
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
    };
}
