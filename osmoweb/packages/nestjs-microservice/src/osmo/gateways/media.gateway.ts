import { Logger } from '@nestjs/common';
import { WebSocketGateway } from '@nestjs/websockets';
import type { OnGatewayConnection } from '@nestjs/websockets';
import { IncomingMessage } from 'http';
import type WebSocket from 'ws';
import { CoreRouterAdapter } from '@/osmo/core-router.adapter';

@WebSocketGateway({ path: '/wsdr/osmo/media' })
export class MediaGateway implements OnGatewayConnection {
    private readonly logger = new Logger(MediaGateway.name);

    constructor(private readonly adapter: CoreRouterAdapter) { }

    handleConnection(client: WebSocket, request: IncomingMessage) {
        void this.adapter.handle('media', client, request).catch((err) => {
            this.logger.error(`MediaGateway error: ${String((err as Error)?.message || err)}`);
            if (client.readyState === client.OPEN) client.close(1011, 'Internal error');
        });
    }
}
