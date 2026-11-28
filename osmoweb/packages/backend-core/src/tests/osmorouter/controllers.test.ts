import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlController } from '@/osmorouter/controllers/control.controller';
import { MediaController } from '@/osmorouter/controllers/media.controller';
import { OsmoUdpClient } from '@/osmorouter/osmoudp.client';
import { OsmoTcpClient } from '@/osmorouter/osmotcp.client';
import { osmoDefaultParams } from '@/osmorouter/lib/common.types';
import { getBtsManagerInstance } from '@/osmo/bts.manager';
import { GSMBand } from '@osmoweb/core';

class MockWebSocket {
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readyState = 1;
    sent: unknown[] = [];
    closedWith: Array<{ code?: number; reason?: string }> = [];
    onmessage: ((event: any) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((err?: any) => void) | null = null;

    send(data: unknown, cb?: (err?: Error) => void) {
        this.sent.push(data);
        cb?.();
    }

    close(code?: number, reason?: string) {
        this.closedWith.push({ code, reason });
        if (this.readyState !== this.CLOSED) {
            this.readyState = this.CLOSED;
            this.onclose?.();
        }
    }

    emitMessage(data: unknown) {
        this.onmessage?.({ data });
    }
}

const silentLogger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
};

describe('ControlController', () => {
    beforeEach(() => {
        const mgr = getBtsManagerInstance();
        for (const id of mgr.dumpState().knownBtsIds) {
            mgr.releaseById(id);
        }
    });

    it('handles malformed JSON without crashing and sends 400 error payload', async () => {
        const controller = new ControlController(osmoDefaultParams, silentLogger);
        const ws = new MockWebSocket();

        await controller.handle(ws as any, {} as any, { user: { userId: 'user-1', roles: ['user'] } });

        expect(() => ws.emitMessage('not-json{')).not.toThrow();
        expect(ws.sent).toHaveLength(1);
        expect(JSON.parse(ws.sent[0] as string)).toEqual({
            error: { code: 400, description: 'Invalid JSON payload' },
        });
    });

    it('scopes get-bts-list to the authenticated user and returns all for admin', async () => {
        const mgr = getBtsManagerInstance();
        const b1 = mgr.allocate('user-1', '127.0.0.1', { band: GSMBand.GSM_900, arfcn: 10 });
        const b2 = mgr.allocate('user-2', '127.0.0.1', { band: GSMBand.DCS_1800, arfcn: 512 });

        const controller = new ControlController(osmoDefaultParams, silentLogger);

        const wsUser = new MockWebSocket();
        await controller.handle(wsUser as any, {} as any, { user: { userId: 'user-1', roles: ['user'] } });
        wsUser.emitMessage(JSON.stringify({ event: 'get-bts-list' }));
        const userResp = JSON.parse(wsUser.sent[0] as string);
        expect(userResp.event).toBe('get-bts-list');
        expect(userResp.bts.map((b: any) => b.id)).toEqual([b1.id]);

        const wsAdmin = new MockWebSocket();
        await controller.handle(wsAdmin as any, {} as any, { user: { userId: 'admin-1', roles: ['admin'] } });
        wsAdmin.emitMessage(JSON.stringify({ event: 'get-bts-list' }));
        const adminResp = JSON.parse(wsAdmin.sent[0] as string);
        expect(adminResp.bts.map((b: any) => b.id).sort()).toEqual([b1.id, b2.id].sort());

        const wsAnon = new MockWebSocket();
        await controller.handle(wsAnon as any, {} as any);
        wsAnon.emitMessage(JSON.stringify({ event: 'get-bts-list' }));
        const anonResp = JSON.parse(wsAnon.sent[0] as string);
        expect(anonResp.bts).toEqual([]);
    });
});

describe('MediaController', () => {
    beforeEach(() => {
        const mgr = getBtsManagerInstance();
        for (const id of mgr.dumpState().knownBtsIds) {
            mgr.releaseById(id);
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('terminates cleanly without infinite loop when client disconnects before handshake', async () => {
        const controller = new MediaController(osmoDefaultParams, silentLogger, undefined, 5_000);
        const ws = new MockWebSocket();
        const req = { socket: { remoteAddress: '127.0.0.1', remotePort: 50000 } } as any;

        const handlePromise = controller.handle(ws as any, req, { user: { userId: 'user-1', roles: ['user'] } });
        // Disconnect immediately without sending { bts }
        ws.close(1000, 'client left');

        await expect(handlePromise).resolves.toBeUndefined();
    });

    it('terminates on handshake timeout and closes socket with 1008', async () => {
        const controller = new MediaController(osmoDefaultParams, silentLogger, undefined, 40);
        const ws = new MockWebSocket();
        const req = { socket: { remoteAddress: '127.0.0.1', remotePort: 50001 } } as any;

        await controller.handle(ws as any, req, { user: { userId: 'user-1', roles: ['user'] } });
        expect(ws.closedWith.some((c) => c.code === 1008)).toBe(true);
    });

    it('ignores binary frames received before { bts } handshake completes', async () => {
        const sendSpy = vi.spyOn(OsmoUdpClient.prototype, 'send');
        const controller = new MediaController(osmoDefaultParams, silentLogger, undefined, 5_000);
        const ws = new MockWebSocket();
        const req = { socket: { remoteAddress: '127.0.0.1', remotePort: 50002 } } as any;

        const handlePromise = controller.handle(ws as any, req, { user: { userId: 'user-1', roles: ['user'] } });
        ws.emitMessage(Buffer.from([0x01, 0x02, 0x03]));
        expect(sendSpy).not.toHaveBeenCalled();

        ws.close();
        await handlePromise;
    });

    it('rejects non-owner attempting to attach to another user BTS', async () => {
        const mgr = getBtsManagerInstance();
        const bts = mgr.allocate('owner-1', '127.0.0.1', { band: GSMBand.GSM_900, arfcn: 10 });
        const connectSpy = vi.spyOn(OsmoUdpClient.prototype, 'connect');

        const controller = new MediaController(osmoDefaultParams, silentLogger, undefined, 5_000);
        const ws = new MockWebSocket();
        const req = { socket: { remoteAddress: '127.0.0.1', remotePort: 50003 } } as any;

        const handlePromise = controller.handle(ws as any, req, { user: { userId: 'attacker-2', roles: ['user'] } });
        ws.emitMessage(JSON.stringify({ bts: bts.id }));
        await handlePromise;

        expect(connectSpy).not.toHaveBeenCalled();
        expect(ws.closedWith.some((c) => c.code === 1008 && c.reason === 'Forbidden')).toBe(true);
    });
});

describe('OsmoUdpClient & OsmoTcpClient lifecycle', () => {
    const prevBindEnv = process.env.OSMO_UDP_BIND_ADDRESS;

    afterEach(() => {
        if (prevBindEnv === undefined) delete process.env.OSMO_UDP_BIND_ADDRESS;
        else process.env.OSMO_UDP_BIND_ADDRESS = prevBindEnv;
    });

    it('resolves bind address safely based on env and target URI', () => {
        delete process.env.OSMO_UDP_BIND_ADDRESS;
        const localClient = new OsmoUdpClient({ serviceUri: 'localhost', servicePort: 1984 }, 'local', silentLogger);
        expect(localClient.resolveBindAddress()).toBe('127.0.0.1');
        localClient.disconnect();

        const remoteClient = new OsmoUdpClient({ serviceUri: '10.0.0.5', servicePort: 1984 }, 'remote', silentLogger);
        expect(remoteClient.resolveBindAddress()).toBe('0.0.0.0');
        remoteClient.disconnect();

        process.env.OSMO_UDP_BIND_ADDRESS = '192.168.1.10';
        const envClient = new OsmoUdpClient({ serviceUri: 'localhost', servicePort: 1984 }, 'env', silentLogger);
        expect(envClient.resolveBindAddress()).toBe('192.168.1.10');
        envClient.disconnect();
    });

    it('terminates OsmoUdpClient.get() async generator on disconnect()', async () => {
        const client = new OsmoUdpClient({ serviceUri: '127.0.0.1', servicePort: 1984 }, 'test', silentLogger);
        const collected: Buffer[] = [];
        const loop = (async () => {
            for await (const chunk of client.get()) {
                collected.push(chunk);
            }
        })();

        await new Promise((r) => setTimeout(r, 10));
        client.disconnect();
        await expect(loop).resolves.toBeUndefined();
        expect(collected).toEqual([]);
    });

    it('terminates OsmoTcpClient.get() async generator on disconnect()', async () => {
        const client = new OsmoTcpClient({ serviceUri: '127.0.0.1', servicePort: 3002 }, 'test', silentLogger);
        (client as any)._running = true;
        (client as any)._connected = true;
        const collected: Buffer[] = [];
        const loop = (async () => {
            for await (const chunk of client.get()) {
                collected.push(chunk);
            }
        })();

        await new Promise((r) => setTimeout(r, 10));
        client.disconnect();
        await expect(loop).resolves.toBeUndefined();
        expect(collected).toEqual([]);
    });
});
