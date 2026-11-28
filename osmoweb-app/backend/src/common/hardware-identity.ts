import { normalizeWaveletBus } from './wavelet-bus-registry';

const MIN_VALID_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z

/**
 * Produces a canonical, stable Wavelet hardware identifier without ever inventing
 * serial numbers or conflating software loopback modes with physical SDR hardware.
 */
export function canonicalWaveletDeviceId(
    rawBus: string | null | undefined,
    rawSerial?: string | null,
): string | null {
    const bus = rawBus ? normalizeWaveletBus(rawBus) : '';
    if (!bus) return null;
    const serial = typeof rawSerial === 'string' ? rawSerial.trim() : '';
    const hasRealSerial = Boolean(serial && !/^(?:unknown|none|n\/a|null|0+)$/i.test(serial));
    return hasRealSerial ? `wavelet:${bus}:${serial}` : `wavelet:${bus}`;
}

/**
 * Validates an incoming measurement acquisition timestamp. Returns `null` when
 * missing or malformed so callers never silently fabricate acquisition time from
 * wall-clock receipt time.
 */
export function sanitizeAcquisitionTimestampMs(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < MIN_VALID_EPOCH_MS) {
        return null;
    }
    return Math.round(raw);
}
