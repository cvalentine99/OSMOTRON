import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { OmitPassword, UsersService, verifyPassword } from '@/users/users.service';
import type { SafeUser } from '@/users/users.service';
import type { JwtPayload } from '@/auth/interfaces/auth-request.interface';
import ms from 'ms';

@Injectable()
export class AuthService {
    private static readonly MAX_TIMEOUT_MS = 2_147_483_647; // 32-bit signed int max (~24.8 days)
    private static readonly DEFAULT_REVOCATION_TTL_MS = 60 * 60 * 1000;

    // Simple in-memory revoked token store: token -> expiryTimestamp(ms)
    private revokedTokens = new Map<string, number>();
    private revokedTimers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(private usersService: UsersService, private readonly jwtService: JwtService) { }

    @OmitPassword()
    async validateUser(username: string, password: string): Promise<SafeUser | undefined> {
        if (!username || !password) return undefined;
        const user = await this.usersService.findUser(username);
        if (!user) return undefined;
        const valid = typeof this.usersService.verifyPassword === 'function'
            ? this.usersService.verifyPassword(password, user.password)
            : verifyPassword(password, user.password);
        if (valid) {
            return user;
        }
        return undefined;
    }

    async createAccessToken(payload: Record<string, any>, expiresIn?: ms.StringValue | number): Promise<string | undefined> {
        try {
            const options = expiresIn !== undefined ? { expiresIn } : undefined;
            const tokenPayload = payload.jti ? payload : { ...payload, jti: randomUUID() };
            return await this.jwtService.signAsync<Record<string, any>>(tokenPayload, options);
        } catch {
            return undefined;
        }
    }

    async getTokenPayload(token: string): Promise<JwtPayload | undefined> {
        try {
            return await this.jwtService.verifyAsync<JwtPayload>(token);
        } catch {
            return undefined;
        }
    }

    /**
     * Verify a JWT's signature/expiration and confirm it has not been revoked.
     * Returns the decoded payload or `null` if invalid, expired, or revoked.
     */
    async verifyToken(token: string): Promise<JwtPayload | null> {
        if (!token) return null;
        try {
            const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
            if (!payload) return null;
            if (await this.isRevoked(token)) {
                return null;
            }
            return payload;
        } catch {
            return null;
        }
    }

    async refreshToken(token: string, expiresIn?: ms.StringValue | number): Promise<string | undefined> {
        try {
            if (await this.isRevoked(token)) return undefined;
            const payload = await this.getTokenPayload(token);
            if (!payload) return undefined;
            const { iat, exp, jti, ...rest } = payload as any;
            return await this.createAccessToken(rest, expiresIn);
        } catch {
            return undefined;
        }
    }

    /**
     * Revoke a token until its expiry (or for 1 hour if exp missing).
     */
    async revokeToken(token?: string | null): Promise<void> {
        if (!token) return;
        let until = Date.now() + AuthService.DEFAULT_REVOCATION_TTL_MS;
        try {
            const payload = await this.getTokenPayload(token);
            if (typeof payload?.exp === 'number') {
                until = payload.exp * 1000;
            }
        } catch {
            // Fall back to default revocation TTL if token cannot be decoded
        }
        this.revokedTokens.set(token, until);
        this._scheduleRevocationCleanup(token, until);
    }

    /**
     * Check whether a token was revoked. Also auto-cleans expired entries.
     */
    async isRevoked(token: string | null | undefined): Promise<boolean> {
        if (!token) return false;
        const until = this.revokedTokens.get(token);
        if (until === undefined) return false;
        if (Date.now() > until) {
            this.revokedTokens.delete(token);
            const timer = this.revokedTimers.get(token);
            if (timer) {
                clearTimeout(timer);
                this.revokedTimers.delete(token);
            }
            return false;
        }
        return true;
    }

    private _scheduleRevocationCleanup(token: string, until: number): void {
        const existing = this.revokedTimers.get(token);
        if (existing) clearTimeout(existing);

        const ttlMs = Math.max(0, until - Date.now());
        const clampedMs = Math.min(ttlMs, AuthService.MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            const currentUntil = this.revokedTokens.get(token);
            if (currentUntil === undefined) {
                this.revokedTimers.delete(token);
                return;
            }
            if (Date.now() >= currentUntil) {
                this.revokedTokens.delete(token);
                this.revokedTimers.delete(token);
            } else {
                this._scheduleRevocationCleanup(token, currentUntil);
            }
        }, clampedMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        this.revokedTimers.set(token, timer);
    }
}
