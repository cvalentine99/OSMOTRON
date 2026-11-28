import { describe, it, expect, afterEach, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Logger } from '@nestjs/common';
import { createJwtConfig } from '@/auth/jwt-config.module';

describe('createJwtConfig', () => {
    const origNodeEnv = process.env.NODE_ENV;

    afterEach(() => {
        process.env.NODE_ENV = origNodeEnv;
        vi.restoreAllMocks();
    });

    it('generates a random 32-byte hex secret and warns in non-production when JWT_SECRET is unset', () => {
        process.env.NODE_ENV = 'test';
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => { });
        const config = new ConfigService({});

        const jwtConfig = createJwtConfig(config);
        expect(jwtConfig.secret).not.toBe('just_a_demo_secret_key_you_should_change_me');
        expect(jwtConfig.secret).toMatch(/^[0-9a-f]{64}$/);
        expect(jwtConfig.signOptions).toEqual({
            algorithm: 'HS256',
            expiresIn: '1h',
        });
        expect(jwtConfig.verifyOptions).toEqual({
            algorithms: ['HS256'],
        });
        expect(warnSpy).toHaveBeenCalled();
    });

    it('throws in NODE_ENV=production when JWT_SECRET is missing or empty', () => {
        process.env.NODE_ENV = 'production';
        expect(() => createJwtConfig(new ConfigService({}))).toThrow(/JWT_SECRET/);
        expect(() => createJwtConfig(new ConfigService({ JWT_SECRET: '   ' }))).toThrow(/JWT_SECRET/);
    });

    it('throws in NODE_ENV=production when JWT_SECRET equals legacy demo secret', () => {
        const config = new ConfigService({
            NODE_ENV: 'production',
            JWT_SECRET: 'just_a_demo_secret_key_you_should_change_me',
        });
        expect(() => createJwtConfig(config)).toThrow(/JWT_SECRET/);
    });

    it('accepts an explicit strong JWT_SECRET in production', () => {
        const config = new ConfigService({
            NODE_ENV: 'production',
            JWT_SECRET: 'a-strong-production-secret-value-0123456789',
        });
        const jwtConfig = createJwtConfig(config);
        expect(jwtConfig.secret).toBe('a-strong-production-secret-value-0123456789');
    });

    it('applies the configured algorithm to signing and verification', () => {
        const config = new ConfigService({
            JWT_SECRET: 'test-secret',
            JWT_ALGORITHM: 'HS512',
            JWT_EXPIRES_IN: '15m',
        });

        expect(createJwtConfig(config)).toEqual({
            secret: 'test-secret',
            signOptions: {
                algorithm: 'HS512',
                expiresIn: '15m',
            },
            verifyOptions: {
                algorithms: ['HS512'],
            },
        });
    });

    it('uses the configured algorithm in an issued token', async () => {
        const jwtConfig = createJwtConfig(new ConfigService({
            JWT_SECRET: 'test-secret',
            JWT_ALGORITHM: 'HS512',
        }));
        const jwtService = new JwtService(jwtConfig);

        const token = await jwtService.signAsync({ sub: '123' });
        const decoded = jwtService.decode(token, { complete: true });

        expect(decoded?.header.alg).toBe('HS512');
        await expect(jwtService.verifyAsync(token)).resolves.toMatchObject({
            sub: '123',
        });
    });

    it('rejects unsupported algorithms', () => {
        const config = new ConfigService({
            JWT_SECRET: 'test-secret',
            JWT_ALGORITHM: 'none',
        });

        expect(() => createJwtConfig(config)).toThrow(
            'Unsupported JWT_ALGORITHM: none',
        );
    });
});
