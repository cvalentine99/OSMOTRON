import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreRouterAdapter, isWsOriginAllowed } from '@/osmo/core-router.adapter';
import { AbisOmlGateway } from '@/osmo/gateways/abis-oml.gateway';
import { AbisRslGateway } from '@/osmo/gateways/abis-rsl.gateway';
import { MediaGateway } from '@/osmo/gateways/media.gateway';
import { ControlGateway } from '@/osmo/gateways/control.gateway';

class MockWsClient {
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 1;
    closed: Array<{ code?: number; reason?: string }> = [];
    onmessage: ((event: any) => void) | null = null;
    onclose: (() => void) | null = null;

    close(code?: number, reason?: string) {
        this.closed.push({ code, reason });
        this.readyState = this.CLOSED;
        this.onclose?.();
    }
}

describe('isWsOriginAllowed', () => {
    it('allows omitted Origin (non-browser clients)', () => {
        expect(isWsOriginAllowed(undefined, undefined, 'production', 'example.com')).toBe(true);
    });

    it('allows localhost/127.0.0.1 in non-production when WS_ALLOWED_ORIGINS is unset', () => {
        expect(isWsOriginAllowed('http://localhost:4000', undefined, 'development')).toBe(true);
        expect(isWsOriginAllowed('http://127.0.0.1:5173', undefined, 'development')).toBe(true);
        expect(isWsOriginAllowed('https://evil.example.com', undefined, 'development')).toBe(false);
    });

    it('enforces explicit WS_ALLOWED_ORIGINS when set', () => {
        const env = 'https://app.example.com, http://localhost:4000';
        expect(isWsOriginAllowed('https://app.example.com', env, 'production')).toBe(true);
        expect(isWsOriginAllowed('http://localhost:4000/', env, 'production')).toBe(true);
        expect(isWsOriginAllowed('https://evil.example.com', env, 'production')).toBe(false);
    });

    it('restricts production without WS_ALLOWED_ORIGINS to exact same host', () => {
        expect(isWsOriginAllowed('https://bench.local:4000', undefined, 'production', 'bench.local:4000')).toBe(true);
        expect(isWsOriginAllowed('https://other.local:4000', undefined, 'production', 'bench.local:4000')).toBe(false);
    });
});

describe('CoreRouterAdapter WS Authentication & Gateways', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('rejects unauthenticated WS connections with 1008 Unauthorized without invoking router', async () => {
        const controllerHandle = vi.fn().mockResolvedValue(undefined);
        const router = { resolve: vi.fn().mockReturnValue({ handle: controllerHandle }) };
        const authService = { verifyToken: vi.fn() };
        const adapter = new CoreRouterAdapter(router as any, authService as any);

        const ws = new MockWsClient();
        await adapter.handle('control', ws as any, { headers: {} } as any);

        expect(ws.closed).toEqual([{ code: 1008, reason: 'Unauthorized' }]);
        expect(authService.verifyToken).not.toHaveBeenCalled();
        expect(controllerHandle).not.toHaveBeenCalled();
    });

    it('rejects invalid or revoked JWT tokens with 1008 Unauthorized', async () => {
        const controllerHandle = vi.fn().mockResolvedValue(undefined);
        const router = { resolve: vi.fn().mockReturnValue({ handle: controllerHandle }) };
        const authService = { verifyToken: vi.fn().mockResolvedValue(null) };
        const adapter = new CoreRouterAdapter(router as any, authService as any);

        const ws = new MockWsClient();
        await adapter.handle('media', ws as any, { headers: { cookie: 'jwt=revoked.token.here' } } as any);

        expect(authService.verifyToken).toHaveBeenCalledWith('revoked.token.here');
        expect(ws.closed).toEqual([{ code: 1008, reason: 'Unauthorized' }]);
        expect(controllerHandle).not.toHaveBeenCalled();
    });

    it('rejects connections from disallowed Origin with 1008', async () => {
        const controllerHandle = vi.fn().mockResolvedValue(undefined);
        const router = { resolve: vi.fn().mockReturnValue({ handle: controllerHandle }) };
        const authService = { verifyToken: vi.fn().mockResolvedValue({ sub: 'u1', roles: ['user'] }) };
        const config = {
            get: vi.fn((key: string) => (key === 'NODE_ENV' ? 'development' : undefined)),
        };
        const adapter = new CoreRouterAdapter(router as any, authService as any, config as any);

        const ws = new MockWsClient();
        await adapter.handle('abis_oml', ws as any, {
            headers: {
                origin: 'https://attacker.evil',
                authorization: 'Bearer valid.jwt',
            },
        } as any);

        expect(ws.closed).toEqual([{ code: 1008, reason: 'Origin not allowed' }]);
        expect(authService.verifyToken).not.toHaveBeenCalled();
        expect(controllerHandle).not.toHaveBeenCalled();
    });

    it('authenticates valid Bearer/Cookie JWT, forwards user context, and replays early messages', async () => {
        const received: unknown[] = [];
        let resolveVerify!: (val: any) => void;
        const verifyPromise = new Promise((r) => { resolveVerify = r; });

        const controllerHandle = vi.fn(async (client: MockWsClient) => {
            client.onmessage = (ev: any) => received.push(ev.data);
        });
        const router = { resolve: vi.fn().mockReturnValue({ handle: controllerHandle }) };
        const authService = { verifyToken: vi.fn().mockReturnValue(verifyPromise) };
        const config = {
            get: vi.fn((key: string) => (key === 'NODE_ENV' ? 'development' : undefined)),
        };
        const adapter = new CoreRouterAdapter(router as any, authService as any, config as any);

        const ws = new MockWsClient();
        const req = {
            headers: {
                origin: 'http://localhost:4000',
                authorization: 'Bearer valid.jwt.token',
            },
        } as any;

        const handleDone = adapter.handle('media', ws as any, req);
        // Simulate fast client sending handshake frame while verifyToken is still awaiting
        ws.onmessage?.({ data: JSON.stringify({ bts: 0 }) });

        resolveVerify({ sub: 'user-42', username: 'alice', roles: ['user'] });
        await handleDone;

        expect(authService.verifyToken).toHaveBeenCalledWith('valid.jwt.token');
        expect(router.resolve).toHaveBeenCalledWith('media');
        expect(controllerHandle).toHaveBeenCalledWith(ws, req, {
            user: { userId: 'user-42', username: 'alice', roles: ['user'] },
        });
        expect(received).toEqual([JSON.stringify({ bts: 0 })]);
    });

    it('all four WS gateways route through CoreRouterAdapter with their token', () => {
        const adapter = { handle: vi.fn().mockResolvedValue(undefined) };
        const ws = new MockWsClient() as any;
        const req = { headers: {} } as any;

        new AbisOmlGateway(adapter as any).handleConnection(ws, req);
        new AbisRslGateway(adapter as any).handleConnection(ws, req);
        new MediaGateway(adapter as any).handleConnection(ws, req);
        new ControlGateway(adapter as any).handleConnection(ws, req);

        expect(adapter.handle).toHaveBeenNthCalledWith(1, 'abis_oml', ws, req);
        expect(adapter.handle).toHaveBeenNthCalledWith(2, 'abis_rsl', ws, req);
        expect(adapter.handle).toHaveBeenNthCalledWith(3, 'media', ws, req);
        expect(adapter.handle).toHaveBeenNthCalledWith(4, 'control', ws, req);
    });
});
