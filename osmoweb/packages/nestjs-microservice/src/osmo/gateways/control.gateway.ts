import { Logger } from '@nestjs/common';
import { WebSocketGateway } from '@nestjs/websockets';
import type { OnGatewayConnection } from '@nestjs/websockets';
import { IncomingMessage } from 'http';
import type WebSocket from 'ws';
import { CoreRouterAdapter } from '@/osmo/core-router.adapter';

@WebSocketGateway({ path: '/wsdr/osmo/control' })
export class ControlGateway implements OnGatewayConnection {
    private readonly logger = new Logger(ControlGateway.name);

    constructor(private readonly adapter: CoreRouterAdapter) { }

    handleConnection(client: WebSocket, request: IncomingMessage) {
        void this.adapter.handle('control', client, request).catch((err) => {
            this.logger.error(`ControlGateway error: ${String((err as Error)?.message || err)}`);
            if (client.readyState === client.OPEN) client.close(1011, 'Internal error');
        });
    }
}
