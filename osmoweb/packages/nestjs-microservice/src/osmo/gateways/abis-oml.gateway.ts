import { Logger } from '@nestjs/common';
import { WebSocketGateway } from '@nestjs/websockets';
import type { OnGatewayConnection } from '@nestjs/websockets';
import { IncomingMessage } from 'http';
import type WebSocket from 'ws';
import { CoreRouterAdapter } from '@/osmo/core-router.adapter';

@WebSocketGateway({ path: '/wsdr/osmo/abis_oml' })
export class AbisOmlGateway implements OnGatewayConnection {
    private readonly logger = new Logger(AbisOmlGateway.name);

    constructor(private readonly adapter: CoreRouterAdapter) { }

    handleConnection(client: WebSocket, request: IncomingMessage) {
        void this.adapter.handle('abis_oml', client, request).catch((err) => {
            this.logger.error(`AbisOmlGateway error: ${String((err as Error)?.message || err)}`);
            if (client.readyState === client.OPEN) client.close(1011, 'Internal error');
        });
    }
}
