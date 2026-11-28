export interface JwtRequestLike {
    headers?: Record<string, string | string[] | undefined>;
    cookies?: Record<string, string | undefined>;
}

function getHeaderValue(
    headers: Record<string, string | string[] | undefined> | undefined,
    targetName: string,
): string | undefined {
    if (!headers) return undefined;
    const direct = headers[targetName];
    if (typeof direct === 'string') return direct;
    if (Array.isArray(direct) && direct.length > 0) {
        return targetName === 'cookie' ? direct.join('; ') : direct[0];
    }
    const lowerTarget = targetName.toLowerCase();
    for (const [key, val] of Object.entries(headers)) {
        if (key.toLowerCase() === lowerTarget) {
            if (typeof val === 'string') return val;
            if (Array.isArray(val) && val.length > 0) {
                return lowerTarget === 'cookie' ? val.join('; ') : val[0];
            }
        }
    }
    return undefined;
}

function parseCookieHeader(cookieHeader: string, cookieName: string): string | null {
    const parts = cookieHeader.split(';');
    for (const part of parts) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const name = part.slice(0, eqIdx).trim();
        if (name !== cookieName) continue;
        let value = part.slice(eqIdx + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
            value = value.slice(1, -1);
        }
        try {
            value = decodeURIComponent(value);
        } catch {
            // keep raw value if not valid percent-encoding
        }
        return value.length > 0 ? value : null;
    }
    return null;
}

/**
 * Extract a JWT from an HTTP or WebSocket upgrade request.
 * Checks (in priority order):
 * 1. Parsed `req.cookies?.jwt`
 * 2. Raw `Cookie` header (`jwt=...`)
 * 3. `Authorization: Bearer <token>` header
 */
export function extractJwtFromRequest(
    req?: { headers?: Record<string, string | string[] | undefined>; cookies?: Record<string, any> } | null,
): string | null {
    if (!req) return null;

    const cookieToken = req.cookies?.jwt;
    if (typeof cookieToken === 'string') {
        const trimmed = cookieToken.trim();
        if (trimmed.length > 0) return trimmed;
    }

    const rawCookie = getHeaderValue(req.headers, 'cookie');
    if (rawCookie) {
        const fromHeader = parseCookieHeader(rawCookie, 'jwt');
        if (fromHeader) return fromHeader;
    }

    const authHeader = getHeaderValue(req.headers, 'authorization');
    if (authHeader) {
        const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
        if (match && match[1]) {
            const bearer = match[1].trim();
            if (bearer.length > 0) return bearer;
        }
    }

    return null;
}
