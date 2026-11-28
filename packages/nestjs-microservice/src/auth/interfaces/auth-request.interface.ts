import type { Request } from 'express';

export interface JwtPayload {
    sub?: string | number;
    username?: string;
    name?: string;
    roles?: string[];
    jti?: string;
    iat?: number;
    exp?: number;
    [key: string]: any;
}

export interface AuthUser extends JwtPayload {
    sub?: string | number;
    [key: string]: any;
}

export interface AuthRequest extends Request {
    user?: AuthUser;
    cookies: { [key: string]: any };
}