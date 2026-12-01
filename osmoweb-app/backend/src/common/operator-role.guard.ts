import { ForbiddenException, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';

const PRIVILEGED_ROLES = new Set(['admin', 'operator', 'user']);

export interface AuthenticatedUserLike {
    sub?: string | number;
    username?: string;
    roles?: unknown;
}

export function hasOperatorRole(user: AuthenticatedUserLike | undefined | null): boolean {
    if (!user || !Array.isArray(user.roles)) return false;
    const normalized = user.roles
        .filter((r): r is string => typeof r === 'string')
        .map((r) => r.trim().toLowerCase());
    if (normalized.length === 0) return false;
    if (normalized.every((r) => r === 'guest')) return false;
    return normalized.some((r) => PRIVILEGED_ROLES.has(r));
}

export function assertOperatorRole(
    user: AuthenticatedUserLike | undefined | null,
    actionDescription = 'perform privileged RF safety control',
): void {
    if (!hasOperatorRole(user)) {
        throw new ForbiddenException(
            `Operator or admin role required to ${actionDescription}; anonymous guest sessions are read-only / E-STOP-only.`,
        );
    }
}

/**
 * NestJS guard restricting safety-latch recovery and RF TX authorization
 * to authenticated non-guest accounts (roles: admin, operator, or user).
 * Must run after JwtAuthGuard so `req.user` is verified.
 */
@Injectable()
export class OperatorRoleGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
        const req = context.switchToHttp().getRequest<{ user?: AuthenticatedUserLike }>();
        assertOperatorRole(req?.user, 'clear hardware safety latches or authorize RF transmission');
        return true;
    }
}
