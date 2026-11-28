const MIN_VALID_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z

export function normalizeWaveletBus(raw: string | null | undefined): string {
    if (!raw) return '';
    const trimmed = raw.trim().replace(/^bus=/i, '');
    if (trimmed.startsWith('/dev/usdr')) {
        return `pci${trimmed}`;
    }
    return trimmed;
}

export function canonicalWaveletDeviceId(
    rawBus: string | null | undefined,
    rawSerial?: string | null,
): string | null {
    const bus = normalizeWaveletBus(rawBus);
    if (!bus) return null;
    const serial = typeof rawSerial === 'string' ? rawSerial.trim() : '';
    const hasRealSerial = Boolean(serial && !/^(?:unknown|none|n\/a|null|0+)$/i.test(serial));
    return hasRealSerial ? `wavelet:${bus}:${serial}` : `wavelet:${bus}`;
}

export function canonicalWebUsbDeviceId(
    vendorId?: number,
    productId?: number,
    serial?: string | null,
): string | null {
    if (!vendorId || !productId) return null;
    const vid = vendorId.toString(16).padStart(4, '0');
    const pid = productId.toString(16).padStart(4, '0');
    const cleanSerial = typeof serial === 'string' ? serial.trim() : '';
    return cleanSerial ? `webusb:${vid}:${pid}:${cleanSerial}` : `webusb:${vid}:${pid}`;
}

export function sanitizeAcquisitionTimestampMs(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < MIN_VALID_EPOCH_MS) {
        return null;
    }
    return Math.round(raw);
}
