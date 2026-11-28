import type { IncomingMessage } from 'http';
import type WebSocket from 'ws';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Router } from '@osmoweb/backend-core';
import type { OsmoRequestContext } from '@osmoweb/backend-core';
import { AuthService, extractJwtFromRequest } from '@websdr/nestjs-microservice/auth';

const WS_POLICY_VIOLATION = 1008;
const MAX_EARLY_MESSAGES = 32;

export function isWsOriginAllowed(
    origin: string | undefined,
    allowedOriginsEnv: string | undefined,
    nodeEnv: string | undefined,
    requestHost?: string,
): boolean {
    // Non-browser WS clients omit Origin; browsers always send Origin
    if (!origin) return true;

    const trimmedOrigin = origin.trim().replace(/\/+$/, '');
    if (!trimmedOrigin) return false;

    const configured = (allowedOriginsEnv ?? '')
        .split(',')
        .map((entry) => entry.trim().replace(/\/+$/, ''))
        .filter(Boolean);

    if (configured.length > 0) {
        return configured.some((allowed) => allowed === '*' || allowed.toLowerCase() === trimmedOrigin.toLowerCase());
    }

    const isProd = (nodeEnv ?? '').toLowerCase() === 'production';
    if (!isProd) {
        return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(trimmedOrigin);
    }

    if (!requestHost) return false;
    try {
        const parsed = new URL(trimmedOrigin);
        return parsed.host.toLowerCase() === requestHost.trim().toLowerCase();
    } catch {
        return false;
    }
}

@Injectable()
export class CoreRouterAdapter {
    private readonly logger = new Logger(CoreRouterAdapter.name);

    constructor(
        private readonly router: Router,
        private readonly authService: AuthService,
        @Optional() private readonly config?: ConfigService,
    ) { }

    async handle(token: string, client: WebSocket, request: IncomingMessage): Promise<void> {
        const rawOrigin = request?.headers?.origin;
        const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
        const rawHost = request?.headers?.host;
        const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
        const allowedOrigins = this.config?.get<string>('WS_ALLOWED_ORIGINS') ?? process.env.WS_ALLOWED_ORIGINS;
        const nodeEnv = this.config?.get<string>('NODE_ENV') ?? process.env.NODE_ENV;

        if (!isWsOriginAllowed(origin, allowedOrigins, nodeEnv, host)) {
            this.logger.warn(`Rejected WS connection to "${token}" from disallowed origin: ${origin}`);
            client.close(WS_POLICY_VIOLATION, 'Origin not allowed');
            return;
        }

        const jwt = extractJwtFromRequest(request ?? {});
        if (!jwt) {
            this.logger.warn(`Rejected unauthenticated WS connection to "${token}": missing JWT`);
            client.close(WS_POLICY_VIOLATION, 'Unauthorized');
            return;
        }

        // Buffer messages arriving while JWT verification awaits so authenticated clients never lose initial frames
        const earlyMessages: WebSocket.MessageEvent[] = [];
        let closedDuringAuth = false;
        client.onmessage = (event: WebSocket.MessageEvent) => {
            if (earlyMessages.length < MAX_EARLY_MESSAGES) {
                earlyMessages.push(event);
            }
        };
        client.onclose = () => {
            closedDuringAuth = true;
        };

        let payload: { sub?: unknown; username?: unknown; roles?: unknown; role?: unknown } | null = null;
        try {
            payload = await this.authService.verifyToken(jwt);
        } catch (err) {
            this.logger.warn(`JWT verification error on WS "${token}": ${String((err as Error)?.message || err)}`);
            payload = null;
        }

        client.onmessage = null as unknown as typeof client.onmessage;
        client.onclose = null as unknown as typeof client.onclose;

        const rawSub = payload?.sub;
        const userId = (typeof rawSub === 'string' || typeof rawSub === 'number')
            ? String(rawSub).trim()
            : '';

        if (!payload || userId.length === 0) {
            this.logger.warn(`Rejected unauthorized WS connection to "${token}": invalid or revoked JWT`);
            if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
                client.close(WS_POLICY_VIOLATION, 'Unauthorized');
            }
            return;
        }

        if (closedDuringAuth || client.readyState !== client.OPEN) {
            return;
        }

        const rawRoles = payload.roles ?? payload.role;
        const roles: string[] = Array.isArray(rawRoles)
            ? rawRoles.map((r) => String(r))
            : typeof rawRoles === 'string'
                ? [rawRoles]
                : [];

        const context: OsmoRequestContext = {
            user: {
                userId,
                username: typeof payload.username === 'string' ? payload.username : undefined,
                roles,
            },
        };

        const handlePromise = this.router.resolve(token).handle(client, request, context);

        if (earlyMessages.length > 0 && typeof client.onmessage === 'function') {
            for (const event of earlyMessages) {
                if (client.readyState !== client.OPEN) break;
                client.onmessage(event);
            }
        }

        await handlePromise;
    }
}
