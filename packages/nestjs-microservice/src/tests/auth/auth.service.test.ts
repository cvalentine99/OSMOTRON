import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { UsersService, hashPassword } from '@/users/users.service';
import { AuthService } from '@/auth/auth.service';
import { extractJwtFromRequest } from '@/auth/jwt-extract';
import { JwtService } from '@nestjs/jwt';

describe('AuthService', () => {
    let service: AuthService;
    let mockUsers: Partial<UsersService>;
    let mockJwt: Partial<JwtService>;
    const hashedPassword = hashPassword('password');

    beforeEach(() => {
        mockUsers = {
            findUser: vi.fn().mockImplementation((username: string) => {
                if (username === 'admin') {
                    return Promise.resolve({ id: 1, username: 'admin', password: hashedPassword, roles: ['admin'] });
                }
                return Promise.resolve(undefined);
            }),
        };
        mockJwt = {
            signAsync: vi.fn().mockResolvedValue('signed-token'),
            verifyAsync: vi.fn().mockResolvedValue({ sub: 1, username: 'tester', exp: Math.floor(Date.now() / 1000) + 3600 }),
        };
        service = new AuthService(mockUsers as UsersService, mockJwt as JwtService);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('validateUser returns safe user without password for valid scrypt hash', async () => {
        const user = await service.validateUser('admin', 'password');
        expect(user).toBeDefined();
        expect((user as any).password).toBeUndefined();
        expect((user as any).username).toBe('admin');
    });

    it('validateUser returns undefined for wrong credentials', async () => {
        const user = await service.validateUser('admin', 'bad');
        expect(user).toBeUndefined();
    });

    it('createAccessToken calls JwtService.signAsync and returns token', async () => {
        const token = await service.createAccessToken({ foo: 'bar' }, '2h');
        expect(token).toBe('signed-token');
        expect((mockJwt.signAsync as any).mock.calls.length).toBeGreaterThan(0);
    });

    it('createAccessToken catches rejected signAsync and returns undefined', async () => {
        (mockJwt.signAsync as any).mockRejectedValueOnce(new Error('sign failed'));
        const token = await service.createAccessToken({ sub: 1 });
        expect(token).toBeUndefined();
    });

    it('verifyToken returns payload for valid non-revoked token and null for invalid or revoked token', async () => {
        const payload = await service.verifyToken('good-token');
        expect(payload).toMatchObject({ sub: 1, username: 'tester' });

        await service.revokeToken('good-token');
        expect(await service.isRevoked('good-token')).toBe(true);
        expect(await service.verifyToken('good-token')).toBeNull();

        (mockJwt.verifyAsync as any).mockRejectedValueOnce(new Error('bad signature'));
        expect(await service.verifyToken('bad-token')).toBeNull();
    });

    it('refreshToken returns new token for valid token and refuses revoked or invalid tokens', async () => {
        const token = await service.refreshToken('valid-token');
        expect(token).toBe('signed-token');
        expect((mockJwt.verifyAsync as any).mock.calls.length).toBeGreaterThan(0);

        await service.revokeToken('valid-token');
        expect(await service.refreshToken('valid-token')).toBeUndefined();

        (mockJwt.verifyAsync as any).mockRejectedValueOnce(new Error('invalid'));
        expect(await service.refreshToken('bad-token')).toBeUndefined();
    });

    it('refreshToken catches rejected signAsync and returns undefined', async () => {
        (mockJwt.signAsync as any).mockRejectedValueOnce(new Error('sign failed'));
        const token = await service.refreshToken('valid-token');
        expect(token).toBeUndefined();
    });

    it('revokeToken clamps large TTL timeouts and calls unref()', async () => {
        const unrefMock = vi.fn();
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((_fn: any, _ms?: number) => {
            return { unref: unrefMock } as any;
        });

        // Token expiring 100 days from now (> 2^31 - 1 ms)
        const farFutureExp = Math.floor(Date.now() / 1000) + 100 * 24 * 60 * 60;
        (mockJwt.verifyAsync as any).mockResolvedValueOnce({ sub: 1, exp: farFutureExp });

        await service.revokeToken('long-lived-token');
        expect(setTimeoutSpy).toHaveBeenCalled();
        const scheduledDelay = setTimeoutSpy.mock.calls[0]?.[1];
        expect(scheduledDelay).toBe(2_147_483_647);
        expect(unrefMock).toHaveBeenCalled();
    });
});

describe('extractJwtFromRequest', () => {
    it('extracts JWT from req.cookies.jwt, raw Cookie header, or Authorization Bearer header', () => {
        expect(extractJwtFromRequest({ cookies: { jwt: 'from-cookies' } })).toBe('from-cookies');
        expect(extractJwtFromRequest({ headers: { cookie: 'other=1; jwt=from-raw-cookie; theme=dark' } })).toBe('from-raw-cookie');
        expect(extractJwtFromRequest({ headers: { Cookie: 'other_jwt=nope; jwt=case-header' } })).toBe('case-header');
        expect(extractJwtFromRequest({ headers: { authorization: 'Bearer from-bearer' } })).toBe('from-bearer');
        expect(extractJwtFromRequest({ headers: { Authorization: 'bearer lower-bearer' } })).toBe('lower-bearer');
        expect(extractJwtFromRequest({ headers: { authorization: 'Basic abc' } })).toBeNull();
        expect(extractJwtFromRequest({ headers: {}, cookies: {} })).toBeNull();
        expect(extractJwtFromRequest(undefined)).toBeNull();
    });
});
