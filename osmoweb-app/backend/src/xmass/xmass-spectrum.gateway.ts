import { Logger } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayDisconnect, WebSocketGateway } from '@nestjs/websockets';
import type { IncomingMessage } from 'http';
import WebSocket from 'ws';
import { AuthService, extractJwtFromRequest } from '@websdr/nestjs-microservice';
import { isWsOriginAllowed } from '@osmoweb/nestjs-microservice/osmo';
import { XmassService } from './xmass.service';

@WebSocketGateway({ path: '/wsdr/spectrum' })
export class XmassSpectrumGateway implements OnGatewayConnection, OnGatewayDisconnect {
    private readonly logger = new Logger(XmassSpectrumGateway.name);
    private readonly unsubscribers = new WeakMap<WebSocket, () => void>();

    constructor(
        private readonly authService: AuthService,
        private readonly xmassService: XmassService,
    ) {}

    async handleConnection(client: WebSocket, req: IncomingMessage): Promise<void> {
        const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : undefined;
        const hostHeader = typeof req.headers?.host === 'string' ? req.headers.host : undefined;
        if (!isWsOriginAllowed(origin, process.env.WS_ALLOWED_ORIGINS, process.env.NODE_ENV, hostHeader)) {
            this.logger.warn(`Rejected /wsdr/spectrum WS from disallowed origin: ${origin ?? 'unknown'}`);
            client.close(1008, 'Origin not allowed');
            return;
        }

        const token = extractJwtFromRequest(req);
        if (!token) {
            client.close(1008, 'Unauthorized');
            return;
        }

        const payload = await this.authService.verifyToken(token);
        if (!payload) {
            client.close(1008, 'Unauthorized');
            return;
        }

        if (client.readyState !== WebSocket.OPEN) {
            return;
        }

        const unsubscribe = this.xmassService.subscribeSpectrum((frame) => {
            if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 512_000) {
                try {
                    client.send(JSON.stringify({ type: 'SPECTRUM_FRAME', frame }));
                } catch {
                    // ignore send errors on closing socket
                }
            }
        });
        this.unsubscribers.set(client, unsubscribe);
    }

    handleDisconnect(client: WebSocket): void {
        const unsubscribe = this.unsubscribers.get(client);
        if (unsubscribe) {
            unsubscribe();
            this.unsubscribers.delete(client);
        }
    }
}
