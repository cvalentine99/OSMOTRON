import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AuthController } from '@/auth/auth.controller';
import { AuthService } from '@/auth/auth.service';
import { UsersService } from '@/users/users.service';
import { JwtService } from '@nestjs/jwt';
import { HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';

describe('AuthController', () => {
    let controller: AuthController;
    let mockAuth: Partial<AuthService>;
    let mockUsers: Partial<UsersService>;
    const origNodeEnv = process.env.NODE_ENV;
    const origAllowGuest = process.env.AUTH_ALLOW_GUEST;

    beforeEach(() => {
        const futureExp = Math.floor(Date.now() / 1000) + 60 * 60; // +1h
        mockAuth = {
            validateUser: vi.fn().mockImplementation((u: string, p: string) => {
                if (u === 'admin' && p === 'password') return Promise.resolve({ id: 1, username: 'admin', name: 'Administrator', roles: ['admin'] });
                return Promise.resolve(undefined);
            }),
            createAccessToken: vi.fn().mockResolvedValue('access-token'),
            getTokenPayload: vi.fn().mockResolvedValue({ sub: '123', username: 'user', exp: futureExp }),
            refreshToken: vi.fn().mockResolvedValue('new-token'),
            revokeToken: vi.fn().mockResolvedValue(undefined),
            isRevoked: vi.fn().mockResolvedValue(false),
        };
        mockUsers = {
            generateUserId: vi.fn().mockReturnValue('guest-123'),
        };
        controller = new AuthController(mockAuth as AuthService, mockUsers as UsersService);
    });

    afterEach(() => {
        if (origNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origNodeEnv;
        if (origAllowGuest === undefined) delete process.env.AUTH_ALLOW_GUEST;
        else process.env.AUTH_ALLOW_GUEST = origAllowGuest;
    });

    const makeRes = () => ({
        json: vi.fn().mockImplementation((v: any) => v),
        cookie: vi.fn(),
        clearCookie: vi.fn(),
    } as any);

    it('login returns token on valid credentials', async () => {
        const dto: any = { username: 'admin', password: 'password' };
        const resMock = makeRes();
        const res = await controller.login(dto, resMock);
        expect(res).toEqual({ ok: true, message: 'User authenticated', user_id: 1 });
        expect((mockAuth.validateUser as any).mock.calls.length).toBe(1);
    });

    it('login throws on invalid credentials', async () => {
        const dto: any = { username: 'admin', password: 'wrong' };
        const resMock = makeRes();
        await expect(controller.login(dto, resMock)).rejects.toThrow(HttpException);
    });

    it('login throws before setting cookie when auth service fails to create token', async () => {
        (mockAuth.createAccessToken as any).mockResolvedValueOnce(undefined);
        const dto: any = { username: 'admin', password: 'password' };
        const resMock = makeRes();
        await expect(controller.login(dto, resMock)).rejects.toThrow(HttpException);
        expect(resMock.cookie).not.toHaveBeenCalled();
        expect(resMock.clearCookie).not.toHaveBeenCalled();
    });

    it('getProfile returns req.user', async () => {
        const req: any = { user: { sub: 1, username: 'admin' } };
        const res = await controller.getProfile(req);
        expect(res).toEqual({ ok: true, message: '', user: req.user });
    });

    it('refresh returns new token and revokes old token when cookie provided', async () => {
        const req: any = { cookies: { jwt: 'old-token' } };
        const resMock = makeRes();
        const res = await controller.refresh(req, resMock);
        expect(res).toEqual({ ok: true, message: 'Token refreshed' });
        expect(mockAuth.refreshToken).toHaveBeenCalledWith('old-token');
        expect(mockAuth.revokeToken).toHaveBeenCalledWith('old-token');
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'new-token', expect.any(Object));
    });

    it('refresh supports Authorization Bearer tokens', async () => {
        const req: any = { cookies: {}, headers: { authorization: 'Bearer bearer-old' } };
        const resMock = makeRes();
        const res = await controller.refresh(req, resMock);
        expect(res).toEqual({ ok: true, message: 'Token refreshed' });
        expect(mockAuth.refreshToken).toHaveBeenCalledWith('bearer-old');
        expect(mockAuth.revokeToken).toHaveBeenCalledWith('bearer-old');
    });

    it('refresh throws before calling _setCookie when token is invalid', async () => {
        (mockAuth.refreshToken as any).mockResolvedValueOnce(undefined);
        const req: any = { cookies: { jwt: 'bad-token' } };
        const resMock = makeRes();
        await expect(controller.refresh(req, resMock)).rejects.toThrow(HttpException);
        expect(resMock.cookie).not.toHaveBeenCalled();
        expect(resMock.clearCookie).not.toHaveBeenCalled();
    });

    it('refresh throws when no token', async () => {
        const req: any = { cookies: {}, headers: {} };
        const resMock = makeRes();
        await expect(controller.refresh(req, resMock)).rejects.toThrow(HttpException);
    });

    it('logout revokes cookie or Bearer token and clears cookie', async () => {
        const reqCookie: any = { user: { sub: 1 }, cookies: { jwt: 'token' } };
        const resMock1 = makeRes();
        const result1 = await controller.logout(reqCookie, resMock1);
        expect(result1).toEqual({ ok: true, message: 'Logged out successfully' });
        expect(mockAuth.revokeToken).toHaveBeenCalledWith('token');
        expect(resMock1.clearCookie).toHaveBeenCalledWith('jwt', expect.any(Object));

        const reqBearer: any = { user: { sub: 1 }, cookies: {}, headers: { authorization: 'Bearer bearer-tok' } };
        const resMock2 = makeRes();
        await controller.logout(reqBearer, resMock2);
        expect(mockAuth.revokeToken).toHaveBeenCalledWith('bearer-tok');
    });

    it('guest creates a guest and sets cookie when no token', async () => {
        const req: any = { cookies: {}, user: undefined };
        const resMock = makeRes();
        await controller.guestLogin(req, resMock);
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'access-token', expect.objectContaining({
            httpOnly: true,
        }));
        expect(resMock.json).toHaveBeenCalledWith({ ok: true, message: 'Guest authenticated', user_id: 'guest-123' });
    });

    it('guest refreshes non-revoked token when valid', async () => {
        const req: any = { cookies: { jwt: 'old-token' }, user: { sub: 'guest-123' } };
        const resMock = makeRes();
        (mockAuth.refreshToken as any).mockResolvedValueOnce('refreshed-token');
        await controller.guestLogin(req, resMock);
        expect((mockAuth.refreshToken as any).mock.calls.length).toBe(1);
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'refreshed-token', expect.any(Object));
        expect(resMock.json).toHaveBeenCalledWith({ ok: true, message: 'Guest authenticated', user_id: '123' });
    });

    it('guest rejects revoked token with 401 and never refreshes or re-issues claims', async () => {
        (mockAuth.isRevoked as any).mockResolvedValueOnce(true);
        const req: any = { cookies: { jwt: 'revoked-admin-token' }, user: undefined };
        const resMock = makeRes();

        await expect(controller.guestLogin(req, resMock)).rejects.toThrow(UnauthorizedException);
        expect(mockAuth.refreshToken).not.toHaveBeenCalled();
        expect(mockAuth.createAccessToken).not.toHaveBeenCalled();
        expect(resMock.cookie).not.toHaveBeenCalled();
    });

    it('guest blocks revoked admin token end-to-end with real AuthService and JwtService', async () => {
        const realUsers = new UsersService();
        const realJwt = new JwtService({
            secret: 'test-e2e-secret-0123456789abcdef',
            signOptions: { algorithm: 'HS256', expiresIn: '1h' },
            verifyOptions: { algorithms: ['HS256'] },
        });
        const realAuth = new AuthService(realUsers, realJwt);
        const realCtrl = new AuthController(realAuth, realUsers);

        // Login as admin
        const loginRes = makeRes();
        await realCtrl.login({ username: 'admin', password: 'admin' }, loginRes);
        const adminToken = loginRes.cookie.mock.calls[0]?.[1] as string;
        expect(adminToken).toBeTruthy();

        // Logout revokes the admin token
        const logoutRes = makeRes();
        await realCtrl.logout({ user: { sub: 1 }, cookies: { jwt: adminToken } } as any, logoutRes);
        expect(await realAuth.isRevoked(adminToken)).toBe(true);
        expect(await realAuth.verifyToken(adminToken)).toBeNull();

        // Attempting guestLogin with revoked admin cookie MUST fail with 401
        const guestRes = makeRes();
        await expect(
            realCtrl.guestLogin({ cookies: { jwt: adminToken } } as any, guestRes)
        ).rejects.toThrow(UnauthorizedException);
        expect(guestRes.cookie).not.toHaveBeenCalled();
    });

    it('gates POST /api/auth/guest behind AUTH_ALLOW_GUEST (disabled by default in production)', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_ALLOW_GUEST;
        const req: any = { cookies: {} };
        const resMock = makeRes();

        try {
            await controller.guestLogin(req, resMock);
            expect.fail('Expected guestLogin to throw 403 in production');
        } catch (err: any) {
            expect(err).toBeInstanceOf(HttpException);
            expect(err.getStatus()).toBe(HttpStatus.FORBIDDEN);
        }

        // Overrideable via AUTH_ALLOW_GUEST=true
        process.env.AUTH_ALLOW_GUEST = 'true';
        await controller.guestLogin(req, resMock);
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'access-token', expect.any(Object));
    });

    it('guest falls back to create new guest when refresh fails', async () => {
        const req: any = { cookies: { jwt: 'old-token' }, user: { sub: 'guest-123' } };
        const resMock = makeRes();
        (mockAuth.refreshToken as any).mockResolvedValueOnce(undefined);
        await controller.guestLogin(req, resMock);
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'access-token', expect.any(Object));
        expect(resMock.json).toHaveBeenCalledWith({ ok: true, message: 'Guest authenticated', user_id: 'guest-123' });
    });

    it('guest with expired non-revoked token refreshes and issues refreshed token', async () => {
        const expired = Math.floor(Date.now() / 1000) - 10;
        (mockAuth.getTokenPayload as any).mockResolvedValueOnce({ sub: 'guest-123', exp: expired });
        const req: any = { cookies: { jwt: 'expired-token' }, user: undefined };
        const resMock = makeRes();
        await controller.guestLogin(req, resMock);
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'new-token', expect.any(Object));
        expect(resMock.json).toHaveBeenCalledWith({ ok: true, message: 'Guest authenticated', user_id: 'guest-123' });
    });

    it('guest with expired token and failed refresh issues new guest', async () => {
        const expired = Math.floor(Date.now() / 1000) - 10;
        (mockAuth.getTokenPayload as any).mockResolvedValueOnce({ sub: 'guest-123', exp: expired });
        (mockAuth.refreshToken as any).mockResolvedValueOnce(undefined);
        const req: any = { cookies: { jwt: 'expired-token' }, user: undefined };
        const resMock = makeRes();
        await controller.guestLogin(req, resMock);
        expect(resMock.cookie).toHaveBeenCalledWith('jwt', 'access-token', expect.any(Object));
        expect(resMock.json).toHaveBeenCalledWith({ ok: true, message: 'Guest authenticated', user_id: 'guest-123' });
    });

    it('sets secure cookie by default in production and honors AUTH_COOKIE_SECURE=false override', async () => {
        const origEnv = process.env.NODE_ENV;
        const origSecure = process.env.AUTH_COOKIE_SECURE;
        const origGuest = process.env.AUTH_ALLOW_GUEST;
        try {
            process.env.NODE_ENV = 'production';
            process.env.AUTH_ALLOW_GUEST = 'true';
            delete process.env.AUTH_COOKIE_SECURE;

            const req: any = { cookies: {}, user: undefined };
            const res1 = makeRes();
            await controller.guestLogin(req, res1);
            expect(res1.cookie).toHaveBeenCalledWith('jwt', 'access-token', expect.objectContaining({
                httpOnly: true,
                secure: true,
                sameSite: 'strict',
            }));

            process.env.AUTH_COOKIE_SECURE = 'false';
            const res2 = makeRes();
            await controller.guestLogin(req, res2);
            expect(res2.cookie).toHaveBeenCalledWith('jwt', 'access-token', expect.objectContaining({
                httpOnly: true,
                secure: false,
                sameSite: 'strict',
            }));
        } finally {
            if (origEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = origEnv;
            if (origSecure === undefined) delete process.env.AUTH_COOKIE_SECURE;
            else process.env.AUTH_COOKIE_SECURE = origSecure;
            if (origGuest === undefined) delete process.env.AUTH_ALLOW_GUEST;
            else process.env.AUTH_ALLOW_GUEST = origGuest;
        }
    });
});
