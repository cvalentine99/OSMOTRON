import { Logger } from '@nestjs/common';
import { WebSocketGateway, OnGatewayConnection, OnGatewayDisconnect } from '@nestjs/websockets';
import type { IncomingMessage } from 'http';
import WebSocket from 'ws';
import { AuthService, extractJwtFromRequest } from '@websdr/nestjs-microservice';
import { isWsOriginAllowed } from '@osmoweb/nestjs-microservice/osmo';
import { UsdrService } from './usdr.service';
import type { UsdrStreamMessage } from './usdr.types';

const MAX_CLIENT_BUFFERED_BYTES = 1024 * 1024;

@WebSocketGateway({ path: '/wsdr/usdr' })
export class UsdrGateway implements OnGatewayConnection, OnGatewayDisconnect {
    private readonly logger = new Logger(UsdrGateway.name);
    private readonly subscriptions = new WeakMap<WebSocket, () => void>();

    constructor(
        private readonly authService: AuthService,
        private readonly usdrService: UsdrService,
    ) {}

    async handleConnection(client: WebSocket, req: IncomingMessage): Promise<void> {
        const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : undefined;
        const hostHeader = typeof req.headers?.host === 'string' ? req.headers.host : undefined;
        if (!isWsOriginAllowed(origin, process.env.WS_ALLOWED_ORIGINS, process.env.NODE_ENV, hostHeader)) {
            this.logger.warn(`Rejected /wsdr/usdr WS from disallowed origin: ${origin ?? 'unknown'}`);
            client.close(1008, 'Origin not allowed');
            return;
        }

        const token = extractJwtFromRequest(req);
        if (!token) {
            client.close(1008, 'Unauthorized');
            return;
        }
        const user = await this.authService.verifyToken(token);
        if (!user) {
            client.close(1008, 'Unauthorized');
            return;
        }

        if (client.readyState !== WebSocket.OPEN) {
            return;
        }

        const unsubscribe = this.usdrService.subscribe((msg: UsdrStreamMessage) => {
            if (client.readyState !== WebSocket.OPEN) return;
            if (client.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) return;
            try {
                client.send(JSON.stringify(msg));
            } catch {
                // ignore broken socket
            }
        });
        this.subscriptions.set(client, unsubscribe);
    }

    handleDisconnect(client: WebSocket): void {
        const unsubscribe = this.subscriptions.get(client);
        if (unsubscribe) {
            unsubscribe();
            this.subscriptions.delete(client);
        }
    }
}
