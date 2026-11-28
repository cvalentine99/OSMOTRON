import type { RedactedCopilotTelemetry, RedactionReport } from '@/types/console';

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const RAW_PAYLOAD_KEY_RE =
    /(?:^|_)(?:payload_?hex|raw_?payload|raw_?hex|raw_?bytes|pdu_?hex|l3_?hex|nas_?hex|gsmtap_?hex|pcap_?base64|raw_?frame|hex_?dump|packet_?hex|binary_?payload)(?:$|_)/i;
const CREDENTIAL_KEY_RE =
    /(?:^|_)(?:ki|opc|k4|rand|sres|kc|ck|ik|autn|xres|sqn|password|passwd|pwd|secret|token|jwt|auth_?token|access_?token|refresh_?token|bearer_?token|authorization|cookie|api_?key|private_?key|passphrase|credential)(?:$|_)/i;
const SUBSCRIBER_KEY_RE =
    /(?:^|_)(?:imsi|imsis|msisdn|msisdns|imei|imeisv|tmsi|ptmsi|p_?tmsi|guti|suci|supi|iccid|subscriber_?id|phone_?number|caller_?id|callee_?id)(?:$|_)/i;

export function formatFreqMhz(hz?: number | null, decimals = 3): string {
    if (hz === null || hz === undefined || !Number.isFinite(hz)) return '—';
    return `${(hz / 1_000_000).toFixed(decimals)} MHz`;
}

export function formatFreqFromKhz(khz?: number | null, decimals = 3): string {
    if (khz === null || khz === undefined || !Number.isFinite(khz)) return '—';
    return `${(khz / 1000).toFixed(decimals)} MHz`;
}

export function formatFreqAuto(hz?: number | null): string {
    if (hz === null || hz === undefined || !Number.isFinite(hz)) return '—';
    const abs = Math.abs(hz);
    if (abs >= 1_000_000) return `${(hz / 1_000_000).toFixed(3)} MHz`;
    if (abs >= 1_000) return `${(hz / 1_000).toFixed(1)} kHz`;
    return `${hz.toFixed(0)} Hz`;
}

export function formatSampleRate(hz?: number | null): string {
    if (hz === null || hz === undefined || !Number.isFinite(hz)) return '—';
    if (Math.abs(hz) >= 1_000_000) return `${(hz / 1_000_000).toFixed(3)} MS/s`;
    if (Math.abs(hz) >= 1_000) return `${(hz / 1_000).toFixed(1)} kS/s`;
    return `${hz.toFixed(0)} S/s`;
}

export function formatDbfs(val?: number | null, decimals = 1): string {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return `${val.toFixed(decimals)} dBFS`;
}

export function formatDb(val?: number | null, decimals = 1): string {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return `${val.toFixed(decimals)} dB`;
}

export function formatDbm(val?: number | null, decimals = 1): string {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return `${val.toFixed(decimals)} dBm`;
}

export function formatCounter(val?: number | null): string {
    if (val === null || val === undefined || !Number.isFinite(val)) return '— (Unavailable)';
    return new Intl.NumberFormat().format(val);
}

export function formatRateMBps(mbps?: number | null): string {
    if (mbps === null || mbps === undefined || !Number.isFinite(mbps)) return '—';
    return `${mbps.toFixed(2)} MB/s`;
}

export function formatTemperatureC(tempC?: number | null): string {
    if (tempC === null || tempC === undefined || !Number.isFinite(tempC)) return '— (Unavailable)';
    return `${tempC.toFixed(1)} °C`;
}

export function formatClockTime(input?: number | string | null): string {
    if (input === null || input === undefined || input === '') return 'Unavailable';
    const d = typeof input === 'number' ? new Date(input) : new Date(input);
    if (Number.isNaN(d.getTime())) return 'Unavailable';
    return d.toLocaleTimeString([], {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

export function formatAge(tsMs?: number | null, nowMs: number = Date.now()): string {
    if (tsMs === null || tsMs === undefined || !Number.isFinite(tsMs)) return 'Unavailable';
    const deltaSec = Math.max(0, Math.round((nowMs - tsMs) / 1000));
    if (deltaSec < 60) return `${deltaSec}s ago`;
    const mins = Math.floor(deltaSec / 60);
    if (mins < 60) return `${mins}m ${deltaSec % 60}s ago`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m ago`;
}

function normalizeKeyForMatch(rawKey: string): string {
    return rawKey
        .normalize('NFKC')
        .replace(ZERO_WIDTH_RE, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[-\s]+/g, '_')
        .toLowerCase();
}

function recordFieldRedaction(report: RedactionReport, fieldPath: string, count = 1): void {
    report.redactedCount += count;
    const label = fieldPath || 'root';
    if (!report.redactedFields.includes(label) && report.redactedFields.length < 64) {
        report.redactedFields.push(label);
    }
}

export function redactSensitiveText(
    input: string,
    report?: RedactionReport,
    fieldPath = 'text',
    depth = 0,
): string {
    if (!input) return input;
    const normalized = input.normalize('NFKC').replace(ZERO_WIDTH_RE, '');

    const trimmed = normalized.trim();
    if (depth < 3 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (parsed && typeof parsed === 'object') {
                const targetReport: RedactionReport = report ?? {
                    redactedFields: [],
                    strippedRawPayloads: 0,
                    redactedCount: 0,
                };
                const before = targetReport.redactedCount;
                const cleaned = sanitizeTelemetryValue(parsed, fieldPath, targetReport, new WeakSet<object>(), depth + 1);
                if (targetReport.redactedCount > before) {
                    return JSON.stringify(cleaned);
                }
            }
        } catch {
            // Fall through to inline redaction
        }
    }

    let out = normalized;
    const apply = (re: RegExp, replacement: string) => {
        const next = out.replace(re, replacement);
        if (next !== out) {
            if (report) recordFieldRedaction(report, fieldPath);
            out = next;
        }
    };

    apply(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED-PEM-KEY]');
    apply(/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED-JWT]');
    apply(/\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[REDACTED-USER]:[REDACTED-PASS]@');
    apply(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
    apply(/\b(Authorization|Cookie|Set-Cookie)\s*[:=]\s*[^\r\n;,]+/gi, '$1: [REDACTED]');
    apply(
        /\b(imsi|msisdn|imei|tmsi|ptmsi|ki|opc|token|jwt|password|passwd|secret|api_?key|auth_?token)(%3D|%3A)([^&\s"']+)/gi,
        '$1$2[REDACTED]',
    );
    apply(/\b(IMSI|SUPI|SUCI|ICCID)\s*([:=#])\s*[\d][\d\s-]{8,22}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(/\b(MSISDN|PHONE|CALLER|CALLEE)\s*([:=#])\s*\+?[\d][\d\s().-]{6,20}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(/\b(IMEI|IMEISV)\s*([:=#])\s*[\d][\d\s-]{12,18}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(/\b(P?-?TMSI|GUTI)\s*([:=#])\s*(?:0x)?[0-9A-Fa-f]{6,16}\b/gi, '$1$2[REDACTED-SUBSCRIBER]');
    apply(
        /\b(Ki|OPc|RAND|SRES|KC|CK|IK|AUTN|XRES|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN)\s*([:=#])\s*(?:0x)?[A-Za-z0-9._~+/=:-]{6,128}/gi,
        '$1$2[REDACTED-CREDENTIAL]',
    );
    apply(/(?<!\w)\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\w)/g, '[REDACTED-MSISDN]');
    apply(/\b\d{3}[-\s]\d{2,3}[-\s]\d{8,11}\b/g, '[REDACTED-ID]');
    apply(/\b\d{2}[-\s]\d{6}[-\s]\d{6}[-\s]?\d?\b/g, '[REDACTED-ID]');
    apply(/\b\d{14,16}\b/g, '[REDACTED-ID]');
    apply(/\b(?:[0-9A-Fa-f]{2}[\s:]){7,}[0-9A-Fa-f]{2}\b/g, '[REDACTED-HEX-DUMP]');
    apply(/\b(?:0x[0-9A-Fa-f]{16,}|(?=[0-9A-Fa-f]*\d)[0-9A-Fa-f]{32,})\b/g, '[REDACTED-HEX]');

    return out;
}

function sanitizeTelemetryValue(
    value: unknown,
    fieldPath: string,
    report: RedactionReport,
    seen: WeakSet<object>,
    depth = 0,
): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        return redactSensitiveText(value, report, fieldPath, depth);
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.map((item, idx) => sanitizeTelemetryValue(item, `${fieldPath}[${idx}]`, report, seen, depth + 1));
    }
    if (typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            const normKey = normalizeKeyForMatch(k);
            const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
            if (RAW_PAYLOAD_KEY_RE.test(normKey)) {
                report.strippedRawPayloads += 1;
                recordFieldRedaction(report, nextPath);
                continue;
            }
            if (CREDENTIAL_KEY_RE.test(normKey)) {
                recordFieldRedaction(report, nextPath);
                out[k] = '[REDACTED-CREDENTIAL]';
                continue;
            }
            if (normKey === 'unique_imsis' && Array.isArray(v)) {
                if (v.length > 0) {
                    recordFieldRedaction(report, nextPath, v.length);
                }
                out[k] = v.map((_, i) => `[REDACTED-IMSI-${i + 1}]`);
                continue;
            }
            if (SUBSCRIBER_KEY_RE.test(normKey)) {
                if (v !== undefined && v !== null && String(v).trim() !== '') {
                    recordFieldRedaction(report, nextPath);
                    out[k] = `[REDACTED-${normKey.toUpperCase()}]`;
                }
                continue;
            }
            out[k] = sanitizeTelemetryValue(v, nextPath, report, seen, depth + 1);
        }
        return out;
    }
    return String(value);
}

export function redactCopilotTelemetry(
    raw: RedactedCopilotTelemetry,
): { redacted: RedactedCopilotTelemetry; report: RedactionReport } {
    const report: RedactionReport = {
        redactedFields: [],
        strippedRawPayloads: 0,
        redactedCount: 0,
    };
    const seen = new WeakSet<object>();
    const sanitized = sanitizeTelemetryValue(raw, '', report, seen, 0) as RedactedCopilotTelemetry;
    return {
        redacted: {
            radio: sanitized.radio ?? {},
            spectrum: sanitized.spectrum ?? {},
            streamMeter: sanitized.streamMeter ?? {},
            recentLogs: Array.isArray(sanitized.recentLogs) ? sanitized.recentLogs : [],
            osmoBtsStats: sanitized.osmoBtsStats ?? {},
            ...(sanitized.xmass ? { xmass: sanitized.xmass } : {}),
            ...(sanitized.coreOps ? { coreOps: sanitized.coreOps } : {}),
            ...(sanitized.signaling ? { signaling: sanitized.signaling } : {}),
            ...(sanitized.lte ? { lte: sanitized.lte } : {}),
            ...(sanitized.usdrRfic ? { usdrRfic: sanitized.usdrRfic } : {}),
        },
        report,
    };
}
