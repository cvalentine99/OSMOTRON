const INJECTION_PATTERNS = [
    /<\|[^|]{1,40}\|>/g,
    /<\/?(?:system|assistant|user|tool|instruction|prompt)[^>]*>/gi,
    /^\s*#{2,6}\s*(?:system|instructions?|override|ignore previous)\b.*$/gim,
];

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const RAW_PAYLOAD_KEY_RE =
    /(?:^|_)(?:payload_?hex|raw_?payload|raw_?hex|raw_?bytes|pdu_?hex|l3_?hex|nas_?hex|gsmtap_?hex|pcap_?base64|raw_?frame|hex_?dump|packet_?hex|binary_?payload)(?:$|_)/i;
const CREDENTIAL_KEY_RE =
    /(?:^|_)(?:ki|opc|k4|rand|sres|kc|ck|ik|autn|xres|sqn|password|passwd|pwd|secret|token|jwt|auth_?token|access_?token|refresh_?token|bearer_?token|authorization|cookie|api_?key|private_?key|passphrase|credential)(?:$|_)/i;
const SUBSCRIBER_KEY_RE =
    /(?:^|_)(?:imsi|imsis|msisdn|msisdns|imei|imeisv|tmsi|ptmsi|p_?tmsi|guti|suci|supi|iccid|subscriber_?id|phone_?number|caller_?id|callee_?id)(?:$|_)/i;

export interface ServerRedactionReport {
    redactedFields: string[];
    strippedRawPayloads: number;
    redactedCount: number;
}

function normalizeKeyForMatch(rawKey: string): string {
    return rawKey
        .normalize('NFKC')
        .replace(ZERO_WIDTH_RE, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[-\s]+/g, '_')
        .toLowerCase();
}

function recordRedaction(report: ServerRedactionReport, fieldPath: string, count = 1): void {
    report.redactedCount += count;
    const label = fieldPath || 'root';
    if (!report.redactedFields.includes(label) && report.redactedFields.length < 64) {
        report.redactedFields.push(label);
    }
}

/**
 * Redacts subscriber identifiers, SIM/auth credentials, JWTs, PEM blocks, URL credentials,
 * URL-encoded secrets, JSON-in-string blobs, and raw hex dumps from free text.
 */
export function redactSensitiveString(
    input: string,
    report?: ServerRedactionReport,
    fieldPath = 'text',
    depth = 0,
): string {
    if (!input) return input;
    const normalized = input.normalize('NFKC').replace(ZERO_WIDTH_RE, '');

    // Recursively inspect JSON-encoded objects/arrays embedded inside string telemetry
    const trimmed = normalized.trim();
    if (depth < 3 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (parsed && typeof parsed === 'object') {
                const subReport: ServerRedactionReport = report ?? {
                    redactedFields: [],
                    strippedRawPayloads: 0,
                    redactedCount: 0,
                };
                const before = subReport.redactedCount;
                const cleanedObj = redactTelemetryValue(parsed, fieldPath, subReport, new WeakSet<object>(), depth + 1);
                if (subReport.redactedCount > before) {
                    return JSON.stringify(cleanedObj);
                }
            }
        } catch {
            // Fall through to inline regex redaction
        }
    }

    let out = normalized;
    const apply = (re: RegExp, replacement: string | ((...args: string[]) => string)) => {
        const next =
            typeof replacement === 'string'
                ? out.replace(re, replacement)
                : out.replace(re, replacement as never);
        if (next !== out) {
            if (report) recordRedaction(report, fieldPath);
            out = next;
        }
    };

    // PEM private key blocks
    apply(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED-PEM-KEY]');
    // JWTs
    apply(/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED-JWT]');
    // Embedded URL credentials
    apply(/\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[REDACTED-USER]:[REDACTED-PASS]@');
    // Bearer / Basic / Authorization / Cookie headers
    apply(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
    apply(/\b(Authorization|Cookie|Set-Cookie)\s*[:=]\s*[^\r\n;,]+/gi, '$1: [REDACTED]');
    // URL-encoded key=value secrets
    apply(
        /\b(imsi|msisdn|imei|tmsi|ptmsi|ki|opc|token|jwt|password|passwd|secret|api_?key|auth_?token)(%3D|%3A)([^&\s"']+)/gi,
        '$1$2[REDACTED]',
    );
    // Labeled subscriber/credential key=value fragments
    apply(/\b(IMSI|SUPI|SUCI|ICCID)\s*([:=#])\s*[\d][\d\s-]{8,22}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(/\b(MSISDN|PHONE|CALLER|CALLEE)\s*([:=#])\s*\+?[\d][\d\s().-]{6,20}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(/\b(IMEI|IMEISV)\s*([:=#])\s*[\d][\d\s-]{12,18}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(/\b(P?-?TMSI|GUTI)\s*([:=#])\s*(?:0x)?[0-9A-Fa-f]{6,16}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(
        /\b(Ki|OPc|RAND|SRES|KC|CK|IK|AUTN|XRES|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN)\s*([:=#])\s*(?:0x)?[A-Za-z0-9._~+/=:-]{6,128}/gi,
        '$1$2[REDACTED-CREDENTIAL]',
    );
    // Standalone E.164 international phone numbers (+1-555-867-5309, +44 20 7946 0958)
    apply(/(?<!\w)\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\w)/g, '[REDACTED-MSISDN]');
    // Hyphenated or spaced 14-16 digit IMSIs/IMEIs (e.g. 901-70-0000000042)
    apply(/\b\d{3}[-\s]\d{2,3}[-\s]\d{8,11}\b/g, '[REDACTED-ID]');
    apply(/\b\d{2}[-\s]\d{6}[-\s]\d{6}[-\s]?\d?\b/g, '[REDACTED-ID]');
    // Continuous 14-16 digit numeric subscriber/hardware IDs
    apply(/\b\d{14,16}\b/g, '[REDACTED-ID]');
    // Space- or colon-delimited raw hex packet dumps (>= 8 bytes)
    apply(/\b(?:[0-9A-Fa-f]{2}[\s:]){7,}[0-9A-Fa-f]{2}\b/g, '[REDACTED-HEX-DUMP]');
    // Continuous hex keys >= 16 bytes (32+ hex chars containing at least one digit or 0x prefix, avoiding plain AAAA prose)
    apply(/\b(?:0x[0-9A-Fa-f]{16,}|(?=[0-9A-Fa-f]*\d)[0-9A-Fa-f]{32,})\b/g, '[REDACTED-HEX]');

    return out;
}

function redactTelemetryValue(
    value: unknown,
    fieldPath: string,
    report: ServerRedactionReport,
    seen: WeakSet<object>,
    depth = 0,
): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        return redactSensitiveString(value, report, fieldPath, depth);
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.map((item, idx) => redactTelemetryValue(item, `${fieldPath}[${idx}]`, report, seen, depth + 1));
    }
    if (typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        const out: Record<string, unknown> = {};
        for (const [rawKey, val] of Object.entries(value as Record<string, unknown>)) {
            const normKey = normalizeKeyForMatch(rawKey);
            const nextPath = fieldPath ? `${fieldPath}.${rawKey}` : rawKey;

            if (RAW_PAYLOAD_KEY_RE.test(normKey)) {
                report.strippedRawPayloads += 1;
                recordRedaction(report, nextPath);
                continue;
            }
            if (CREDENTIAL_KEY_RE.test(normKey)) {
                recordRedaction(report, nextPath);
                out[rawKey] = '[REDACTED-CREDENTIAL]';
                continue;
            }
            if (normKey === 'unique_imsis' && Array.isArray(val)) {
                if (val.length > 0) {
                    recordRedaction(report, nextPath, val.length);
                }
                out[rawKey] = val.map((_, i) => `[REDACTED-IMSI-${i + 1}]`);
                continue;
            }
            if (SUBSCRIBER_KEY_RE.test(normKey)) {
                if (val !== undefined && val !== null && String(val).trim() !== '') {
                    recordRedaction(report, nextPath);
                    out[rawKey] = '[REDACTED-SUBSCRIBER]';
                }
                continue;
            }
            out[rawKey] = redactTelemetryValue(val, nextPath, report, seen, depth + 1);
        }
        return out;
    }
    return String(value);
}

export function redactSensitiveTelemetry<T>(
    input: T,
    report?: ServerRedactionReport,
    rootLabel = 'telemetry',
): { value: T; report: ServerRedactionReport } {
    const outReport: ServerRedactionReport = report ?? {
        redactedFields: [],
        strippedRawPayloads: 0,
        redactedCount: 0,
    };
    const seen = new WeakSet<object>();
    const cleaned = redactTelemetryValue(input, rootLabel, outReport, seen, 0) as T;
    return { value: cleaned, report: outReport };
}

/**
 * Sanitizes untrusted telemetry / log / user text before interpolating into LLM prompts
 * to prevent prompt injection, secret/PII disclosure, control-char corruption, and context blowup.
 */
export function sanitizeForPrompt(
    input: unknown,
    maxLength = 4000,
    redactionReport?: ServerRedactionReport,
    fieldPath = 'prompt',
): string {
    if (input === null || input === undefined) return '';
    let text: string;
    if (typeof input === 'string') {
        text = redactSensitiveString(input, redactionReport, fieldPath);
    } else {
        const { value } = redactSensitiveTelemetry(input, redactionReport, fieldPath);
        try {
            text = JSON.stringify(value);
        } catch {
            text = redactSensitiveString(String(value), redactionReport, fieldPath);
        }
    }

    // Strip ASCII control characters (except \n and \t) and zero-width formatting chars
    text = text
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(ZERO_WIDTH_RE, '');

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
