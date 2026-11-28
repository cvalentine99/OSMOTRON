const INJECTION_PATTERNS = [
    /<\|[^|]{1,40}\|>/g,
    /<\/?(?:system|assistant|user|tool|instruction|prompt)[^>]*>/gi,
    /^\s*#{2,6}\s*(?:system|instructions?|override|ignore previous)\b.*$/gim,
];

/**
 * Sanitizes untrusted telemetry / log / user text before interpolating into LLM prompts
 * to prevent prompt injection, control-char corruption, and context blowup.
 */
export function sanitizeForPrompt(input: unknown, maxLength = 4000): string {
    if (input === null || input === undefined) return '';
    let text: string;
    if (typeof input === 'string') {
        text = input;
    } else {
        try {
            text = JSON.stringify(input);
        } catch {
            text = String(input);
        }
    }

    // Strip ASCII control characters (except \n and \t) and zero-width formatting chars
    text = text
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');

    for (const pattern of INJECTION_PATTERNS) {
        text = text.replace(pattern, '[sanitized]');
    }

    text = text.trim();
    if (text.length > maxLength) {
        return `${text.slice(0, maxLength)}...[truncated ${text.length - maxLength} chars]`;
    }
    return text;
}

export function isLoopbackHostname(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

export function isPrivateLanIpv4(hostname: string): boolean {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
    if (!m) return false;
    const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    // Block cloud link-local / metadata 169.254.x.x explicitly
    if (a === 169 && b === 254) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isDockerHostAlias(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'host.docker.internal';
}

/**
 * Validates that an AI API URL points only to loopback, explicitly configured host,
 * or private RFC1918 LAN / host.docker.internal (when allowLan=true) to prevent SSRF.
 */
export function validateAiEndpointUrl(
    rawUrl: string,
    opts: { allowLan?: boolean; configuredDefaultUrl?: string } = {},
): string {
    const trimmed = rawUrl.trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error('Invalid AI API URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('AI API URL must use http or https');
    }
    if (parsed.username || parsed.password) {
        throw new Error('AI API URL must not embed credentials');
    }

    const host = parsed.hostname;
    let matchesConfiguredHost = false;
    if (opts.configuredDefaultUrl) {
        try {
            const defParsed = new URL(opts.configuredDefaultUrl.trim());
            matchesConfiguredHost = defParsed.origin === parsed.origin;
        } catch {
            // ignore malformed env default
        }
    }

    const allowed =
        isLoopbackHostname(host) ||
        matchesConfiguredHost ||
        (Boolean(opts.allowLan) && (isPrivateLanIpv4(host) || isDockerHostAlias(host)));

    if (!allowed) {
        throw new Error(
            `AI API host "${host}" is not allowed (loopback only; set AI_ALLOW_LAN=true for private LAN endpoints)`,
        );
    }

    return trimmed;
}
