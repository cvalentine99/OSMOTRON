export const GOLD = 'oklch(0.769 0.108 85.805)';
export const CYAN = 'oklch(0.75 0.15 195)';
export const GREEN = 'oklch(0.723 0.219 149.579)';
export const AMBER = 'oklch(0.769 0.188 70.08)';
export const ORANGE = 'oklch(0.705 0.213 47.604)';
export const RED = 'oklch(0.628 0.258 29.234)';
export const PURPLE = 'oklch(0.65 0.18 300)';
export const MUTED = 'oklch(0.6 0.01 260)';
export const SECONDARY_INK = 'oklch(0.85 0.005 85)';
export const BRIGHT = 'oklch(0.95 0.005 85)';
export const SD = 'oklch(0.06 0.005 260)';
export const SURFACE_TOPBAR = 'oklch(0.07 0.003 260)';
export const SURFACE_SIDEBAR = 'oklch(0.08 0.005 260)';

export function tintStyle(color: string, bgPct = 10, borderPct = 25): Record<string, string> {
    return {
        color,
        background: `color-mix(in oklch, ${color} ${bgPct}%, transparent)`,
        border: `1px solid color-mix(in oklch, ${color} ${borderPct}%, transparent)`,
    };
}

/**
 * Unwraps NestJS JSON error bodies attached to `err.cause` by `@websdr/frontend-core` `apiFetch`
 * so operators see the exact validation/interlock reason instead of bare "API error 400".
 */
export function formatApiError(err: unknown): string {
    if (err instanceof Error) {
        const cause = (err as Error & { cause?: unknown }).cause;
        if (cause && typeof cause === 'object') {
            const rec = cause as { statusCode?: unknown; message?: unknown };
            if (Array.isArray(rec.message) && rec.message.length > 0) {
                return rec.message.map(String).join('; ');
            }
            if (typeof rec.message === 'string' && rec.message.trim()) {
                return rec.message.trim();
            }
        }
        return err.message;
    }
    return String(err);
}
