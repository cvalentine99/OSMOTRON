import type { RedactedCopilotTelemetry, RedactionReport } from '@/types/console';

const CREDENTIAL_KEY_RE = /^(?:ki|opc|password|passwd|secret|token|authorization|cookie|api_?key|private_?key)$/i;
const SUBSCRIBER_KEY_RE = /^(?:imsi|msisdn|imei|tmsi|iccid)$/i;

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

function redactInlineString(input: string): string {
    return input
        // Mask 15-digit IMSI sequences embedded in log/summary strings
        .replace(/\b\d{14,16}\b/g, '[REDACTED-ID]')
        // Mask Bearer / auth tokens
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
        // Mask hex keys >= 16 bytes
        .replace(/\b[0-9A-Fa-f]{32,}\b/g, '[REDACTED-HEX]');
}

function sanitizeTelemetryValue(
    value: unknown,
    fieldPath: string,
    report: RedactionReport,
    seen: WeakSet<object>,
): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        const sanitized = redactInlineString(value);
        if (sanitized !== value) {
            report.redactedCount += 1;
            if (!report.redactedFields.includes(fieldPath)) {
                report.redactedFields.push(fieldPath);
            }
        }
        return sanitized;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.map((item, idx) => sanitizeTelemetryValue(item, `${fieldPath}[${idx}]`, report, seen));
    }
    if (typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
            if (k === 'payloadHex' || k === 'rawPayload') {
                report.strippedRawPayloads += 1;
                report.redactedCount += 1;
                if (!report.redactedFields.includes(nextPath)) {
                    report.redactedFields.push(nextPath);
                }
                continue;
            }
            if (CREDENTIAL_KEY_RE.test(k)) {
                report.redactedCount += 1;
                if (!report.redactedFields.includes(nextPath)) {
                    report.redactedFields.push(nextPath);
                }
                out[k] = '[REDACTED-CREDENTIAL]';
                continue;
            }
            if (SUBSCRIBER_KEY_RE.test(k)) {
                if (v !== undefined && v !== null && String(v).trim() !== '') {
                    report.redactedCount += 1;
                    if (!report.redactedFields.includes(nextPath)) {
                        report.redactedFields.push(nextPath);
                    }
                    out[k] = `[REDACTED-${k.toUpperCase()}]`;
                }
                continue;
            }
            if (k === 'uniqueImsis' && Array.isArray(v)) {
                if (v.length > 0) {
                    report.redactedCount += v.length;
                    report.redactedFields.push(nextPath);
                }
                out[k] = v.map((_, i) => `[REDACTED-IMSI-${i + 1}]`);
                continue;
            }
            out[k] = sanitizeTelemetryValue(v, nextPath, report, seen);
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
    const sanitized = sanitizeTelemetryValue(raw, '', report, seen) as RedactedCopilotTelemetry;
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
