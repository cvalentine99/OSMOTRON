import { describe, it, expect, afterEach } from 'vitest';
import { UsersService, OmitPassword, hashPassword, verifyPassword } from '@/users/users.service';
import type { User } from '@/users/users.service';

describe('Password hashing helpers', () => {
    it('hashes passwords with scrypt and verifies them with timing-safe equality', () => {
        const h1 = hashPassword('super-secret');
        const h2 = hashPassword('super-secret');
        expect(h1.startsWith('scrypt$')).toBe(true);
        expect(h1).not.toBe(h2); // unique random salt per hash
        expect(verifyPassword('super-secret', h1)).toBe(true);
        expect(verifyPassword('wrong-secret', h1)).toBe(false);
        expect(verifyPassword('super-secret', 'super-secret')).toBe(false); // rejects plaintext
    });
});

describe('UsersService', () => {
    const origEnv = {
        NODE_ENV: process.env.NODE_ENV,
        AUTH_ALLOW_DEMO_USERS: process.env.AUTH_ALLOW_DEMO_USERS,
        AUTH_ADMIN_PASSWORD: process.env.AUTH_ADMIN_PASSWORD,
        AUTH_USER_PASSWORD: process.env.AUTH_USER_PASSWORD,
    };

    afterEach(() => {
        if (origEnv.NODE_ENV === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origEnv.NODE_ENV;
        if (origEnv.AUTH_ALLOW_DEMO_USERS === undefined) delete process.env.AUTH_ALLOW_DEMO_USERS;
        else process.env.AUTH_ALLOW_DEMO_USERS = origEnv.AUTH_ALLOW_DEMO_USERS;
        if (origEnv.AUTH_ADMIN_PASSWORD === undefined) delete process.env.AUTH_ADMIN_PASSWORD;
        else process.env.AUTH_ADMIN_PASSWORD = origEnv.AUTH_ADMIN_PASSWORD;
        if (origEnv.AUTH_USER_PASSWORD === undefined) delete process.env.AUTH_USER_PASSWORD;
        else process.env.AUTH_USER_PASSWORD = origEnv.AUTH_USER_PASSWORD;
    });

    it('findUser returns user with scrypt-hashed password (never plaintext) in non-prod', async () => {
        const service = new UsersService();
        const user = await service.findUser('admin');
        expect(user).toBeDefined();
        expect(user!.username).toBe('admin');
        expect(user!.password).not.toBe('admin');
        expect(user!.password.startsWith('scrypt$')).toBe(true);
        expect(service.verifyPassword('admin', user!.password)).toBe(true);
        expect(service.verifyPassword('wrong', user!.password)).toBe(false);
    });

    it('findSafeUser omits password', async () => {
        const service = new UsersService();
        const user = await service.findSafeUser('admin');
        expect(user).toMatchObject({ username: 'admin', name: 'Administrator', roles: ['admin'] });
        // @ts-expect-error password should be omitted
        expect(user.password).toBeUndefined();
    });

    it('findUserById returns full user with hashed password', async () => {
        const service = new UsersService();
        const user = await service.findUserById(2);
        expect(user).toBeDefined();
        expect(user!.id).toBe(2);
        expect(user!.username).toBe('user');
        expect(user!.password).not.toBe('user');
        expect(service.verifyPassword('user', user!.password)).toBe(true);
    });

    it('findSafeUserById omits password', async () => {
        const service = new UsersService();
        const user = await service.findSafeUserById(2);
        expect(user).toMatchObject({ id: 2, username: 'user', name: 'User', roles: ['user'] });
        // @ts-expect-error password should be omitted
        expect(user.password).toBeUndefined();
    });

    it('findSafeUser returns undefined for unknown username', async () => {
        const service = new UsersService();
        const user = await service.findSafeUser('nope');
        expect(user).toBeUndefined();
    });

    it('disables hardcoded demo users by default in NODE_ENV=production', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_ALLOW_DEMO_USERS;
        delete process.env.AUTH_ADMIN_PASSWORD;
        delete process.env.AUTH_USER_PASSWORD;

        const service = new UsersService();
        expect(await service.findUser('admin')).toBeUndefined();
        expect(await service.findUser('user')).toBeUndefined();
    });

    it('respects AUTH_ALLOW_DEMO_USERS=false and explicit AUTH_ADMIN_PASSWORD / AUTH_USER_PASSWORD', async () => {
        process.env.AUTH_ALLOW_DEMO_USERS = 'false';
        process.env.AUTH_ADMIN_PASSWORD = 'custom-admin-pass';
        delete process.env.AUTH_USER_PASSWORD;

        const service = new UsersService();
        const admin = await service.findUser('admin');
        expect(admin).toBeDefined();
        expect(service.verifyPassword('custom-admin-pass', admin!.password)).toBe(true);
        expect(service.verifyPassword('admin', admin!.password)).toBe(false);
        expect(await service.findUser('user')).toBeUndefined();
    });

    it('generateUserId returns valid UUID v4', () => {
        const service = new UsersService();
        const id = service.generateUserId();
        const uuidV4Regex =
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        expect(id).toMatch(uuidV4Regex);
    });
});

describe('OmitPassword decorator (standalone behavior)', () => {
    class TestService {
        private data: User[] = [
            { id: 1, username: 'a', password: 'pa', name: 'A' },
            { id: 2, username: 'b', password: 'pb', name: 'B' },
        ];

        @OmitPassword()
        getOneSync(): User {
            return this.data[0]!;
        }

        @OmitPassword()
        getOneAsync(): Promise<User> {
            return Promise.resolve(this.data[1]!);
        }

        @OmitPassword()
        getArray(): User[] {
            return this.data;
        }

        @OmitPassword()
        getArrayAsync(): Promise<User[]> {
            return Promise.resolve(this.data);
        }

        @OmitPassword()
        getNull(): User | null {
            return null;
        }

        @OmitPassword()
        throws(): User {
            throw new Error('Failure');
        }
    }

    const ts = new TestService();

    it('removes password from sync single user', () => {
        const u = ts.getOneSync();
        expect(u.password).toBeUndefined();
        expect(u.username).toBe('a');
    });

    it('removes password from async single user', async () => {
        const u = await ts.getOneAsync();
        expect(u.password).toBeUndefined();
        expect(u.username).toBe('b');
    });

    it('removes password from array', () => {
        const arr = ts.getArray();
        expect(arr).toHaveLength(2);
        arr.forEach(u => {
            expect(u.password).toBeUndefined();
        });
    });

    it('removes password from async array', async () => {
        const arr = await ts.getArrayAsync();
        expect(arr).toHaveLength(2);
        arr.forEach(u => {
            expect(u.password).toBeUndefined();
        });
    });

    it('returns null unchanged', () => {
        expect(ts.getNull()).toBeNull();
    });

    it('re-throws errors', () => {
        expect(() => ts.throws()).toThrow('Failure');
    });
});
