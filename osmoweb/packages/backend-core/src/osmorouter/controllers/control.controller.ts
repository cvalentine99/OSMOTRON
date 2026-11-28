import type WebSocket from 'ws';
import type { IncomingMessage } from 'http';
import type { LoggerFactory, OsmoAuthContext, OsmoController, OsmoRequestContext } from '@/osmorouter/controllers/controller.type';
import { isOsmoAdmin } from '@/osmorouter/controllers/controller.type';
import { OsmoTcpClient } from '@/osmorouter/osmotcp.client';
import { OsmoServices } from '@/osmorouter/lib/common.types';
import type { OsmoParams } from '@/osmorouter/lib/common.types';
import type {
    GetBtsListResponse, CommonOsmoResponse, CommonOsmoRequest, ErrorResponse
} from '@/osmorouter/protocol/protocol.types';
import { getBtsManagerInstance } from '@/osmo/bts.manager';
import { sleep } from '@websdr/core/utils';
import type { LoggerInterface } from '@websdr/core/utils';
import { SimpleLogger } from '@websdr/core/utils';

export class ControlController implements OsmoController {
    protected readonly logger: LoggerInterface;
    protected readonly createLogger: LoggerFactory;

    constructor(private readonly osmoParams: OsmoParams, logger?: LoggerInterface, loggerFactory?: LoggerFactory) {
        this.logger = logger ?? new SimpleLogger(ControlController.name);
        this.createLogger = loggerFactory ?? ((context: string) => logger ?? new SimpleLogger(context));
    }

    parseRequest(req: CommonOsmoRequest, _client: WebSocket, user?: OsmoAuthContext): CommonOsmoResponse | undefined {
        if (!req || typeof req !== 'object') {
            return {
                error: { code: 400, description: 'Invalid request payload' },
            };
        }
        switch (req.event) {
            case 'get-bts-list': {
                const mgr = getBtsManagerInstance();
                const assignments = !user
                    ? []
                    : isOsmoAdmin(user)
                        ? mgr.dumpState().knownBtsIds
                            .map((id: number) => mgr.getById(id))
                            .filter((bts): bts is NonNullable<typeof bts> => bts !== null)
                        : mgr.getAllByUuid(user.userId);
                const bts_list_response: GetBtsListResponse = {
                    event: req.event,
                    bts: assignments.map((bts) => mgr.toBtsConfig(bts)),
                };
                return bts_list_response;
            }
            default: {
                const error_response: ErrorResponse = {
                    error: { code: 400, description: `Unknown request ${String((req as { event?: unknown }).event ?? 'unknown')}` },
                };
                return error_response;
            }
        }
    }

    handle = async (client: WebSocket, _request?: IncomingMessage, context?: OsmoRequestContext) => {
        const serviceHlr = this.osmoParams.services[OsmoServices.OSMO_TCP_HLR];
        if (serviceHlr === undefined) {
            this.logger.error('HLR service not found');
            client.close();
            return;
        }
        const serviceBsc = this.osmoParams.services[OsmoServices.OSMO_TCP_BSC];
        if (serviceBsc === undefined) {
            this.logger.error('BSC service not found');
            client.close();
            return;
        }
        const osmoClientLogger = this.createLogger(OsmoTcpClient.name);
        const osmoHlrClient = new OsmoTcpClient(serviceHlr, 'HLR', osmoClientLogger);
        const osmoBscClient = new OsmoTcpClient(serviceBsc, 'BSC', osmoClientLogger);

        const safeSend = (payload: CommonOsmoResponse) => {
            if (client.readyState === client.OPEN) {
                client.send(JSON.stringify(payload));
            }
        };

        client.onmessage = (msg: WebSocket.MessageEvent) => {
            if (typeof msg.data === 'string') {
                this.logger.debug?.('Control receive: ', msg.data);
                let req: CommonOsmoRequest;
                try {
                    req = JSON.parse(msg.data);
                } catch (err) {
                    this.logger.warn?.('Control received invalid JSON:', (err as Error)?.message ?? err);
                    safeSend({ error: { code: 400, description: 'Invalid JSON payload' } });
                    return;
                }
                try {
                    const res = this.parseRequest(req, client, context?.user);
                    this.logger.debug?.('Control send: ', res);
                    if (res !== undefined) safeSend(res);
                } catch (err) {
                    this.logger.error('Control request error:', err);
                    safeSend({ error: { code: 500, description: 'Internal control error' } });
                }
            }
        };

        client.onclose = () => {
            osmoHlrClient.disconnect();
            osmoBscClient.disconnect();
        };

        client.onerror = () => {
            osmoHlrClient.disconnect();
            osmoBscClient.disconnect();
        };

        osmoHlrClient.onData = (_data: Buffer) => {

        };

        osmoBscClient.onData = (_data: Buffer) => {

        };

        // osmoHlrClient.connect();
        // osmoBscClient.connect();

        while (osmoHlrClient.connected && osmoBscClient.connected) {
            await sleep(0.1);
        }
    };
}


/*

1) Creating new BSC:


2) Creating new MSISDN:


 */
