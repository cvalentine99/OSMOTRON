import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'crypto';

const SCRYPT_PREFIX = 'scrypt';
const SCRYPT_KEY_LENGTH = 64;

/**
 * Hash a plaintext password with a random salt using scrypt.
 * Format: `scrypt$<saltHex>$<derivedKeyHex>`
 */
export function hashPassword(password: string, salt?: string): string {
    const saltHex = salt ?? randomBytes(16).toString('hex');
    const derived = scryptSync(password, saltHex, SCRYPT_KEY_LENGTH);
    return `${SCRYPT_PREFIX}$${saltHex}$${derived.toString('hex')}`;
}

/**
 * Verify a plaintext password against a stored `scrypt$<salt>$<hash>` string
 * using constant-time comparison.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
    if (typeof password !== 'string' || typeof storedHash !== 'string') {
        return false;
    }
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== SCRYPT_PREFIX) {
        return false;
    }
    const [, saltHex, expectedHex] = parts;
    if (!saltHex || !expectedHex || expectedHex.length % 2 !== 0) {
        return false;
    }
    try {
        const expected = Buffer.from(expectedHex, 'hex');
        if (expected.length !== SCRYPT_KEY_LENGTH) {
            return false;
        }
        const derived = scryptSync(password, saltHex, SCRYPT_KEY_LENGTH);
        return derived.length === expected.length && timingSafeEqual(derived, expected);
    } catch {
        return false;
    }
}

function isDemoUsersAllowed(): boolean {
    const raw = process.env.AUTH_ALLOW_DEMO_USERS?.trim().toLowerCase();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return process.env.NODE_ENV !== 'production';
}

// User entity and SafeUser type
export interface User {
    id: number;
    username: string;
    password: string;
    name?: string;
    roles?: string[];
}

export type SafeUser = Omit<User, 'password'>;

// Method decorator to omit password field from returned User or User[] objects
export function OmitPassword() {
    return function (
        _target: any,
        _propertyKey: string,
        descriptor: PropertyDescriptor,
    ) {
        const original = descriptor.value;
        descriptor.value = function (...args: any[]) {
            const handle = (value: any) => {
                if (value == null) return value;
                const strip = (v: any) => {
                    if (v && typeof v === 'object') {
                        const { password, ...rest } = v;
                        return rest;
                    }
                    return v;
                };
                if (Array.isArray(value)) return value.map(strip);
                return strip(value);
            };

            try {
                const result = original.apply(this, args);
                if (result && typeof result.then === 'function') {
                    return result.then(handle);
                }
                return handle(result);
            } catch (err) {
                throw err;
            }
        };
        return descriptor;
    };
}

@Injectable()
export class UsersService {
    // In-memory users loaded at startup (in production, replace with a DB-backed module)
    private readonly users: User[] = [];

    constructor() {
        const allowDemo = isDemoUsersAllowed();
        const envAdminPassword = process.env.AUTH_ADMIN_PASSWORD?.trim();
        const envUserPassword = process.env.AUTH_USER_PASSWORD?.trim();

        const adminPassword = envAdminPassword || (allowDemo ? 'admin' : undefined);
        const userPassword = envUserPassword || (allowDemo ? 'user' : undefined);

        if (adminPassword) {
            this.users.push({
                id: 1,
                username: 'admin',
                password: hashPassword(adminPassword),
                name: 'Administrator',
                roles: ['admin'],
            });
        }

        if (userPassword) {
            this.users.push({
                id: 2,
                username: 'user',
                password: hashPassword(userPassword),
                name: 'User',
                roles: ['user'],
            });
        }
    }

    // Verify a plaintext password against a stored password hash
    verifyPassword(password: string, storedHash: string): boolean {
        return verifyPassword(password, storedHash);
    }

    // Find user by username
    async findUser(username: string): Promise<User | undefined> {
        return this.users.find(user => user.username === username);
    }

    // Find user by username, omitting password field
    @OmitPassword()
    async findSafeUser(username: string): Promise<SafeUser | undefined> {
        return this.findUser(username);
    }

    // Find user by Id
    async findUserById(id: number): Promise<User | undefined> {
        return this.users.find(user => user.id === id);
    }

    // Find user by Id, omitting password field
    @OmitPassword()
    async findSafeUserById(id: number): Promise<SafeUser | undefined> {
        return this.findUserById(id);
    }

    // Generate a new random user ID (UUID v4)
    generateUserId(): string {
        return randomUUID();
    }
}
