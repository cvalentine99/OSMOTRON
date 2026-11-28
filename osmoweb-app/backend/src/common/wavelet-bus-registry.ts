/**
 * Process-local hardware bus lock registry shared across Wavelet SDR modules:
 *  - UsdrService  (Zero-RF Passive RX Analyzer)
 *  - LteService   (4G LTE srsENB on SoapyUSDR)
 *  - XmassService (Wavelet xMASS 8x8 PCIe /dev/usdr0..3 array)
 *
 * Locking is per physical bus (`usb@1/3/14`, `pci/dev/usdr0`..`pci/dev/usdr3`) so
 * an xMASS PCIe host can run LTE on Slot C (`pci/dev/usdr2`) simultaneously with
 * Passive RX on Slot B (`pci/dev/usdr1`), while strictly preventing two services
 * from colliding on the same hardware handle.
 */

export type WaveletBusOwner =
    | 'Passive RX Analyzer (uSDR)'
    | '4G LTE srsENB'
    | 'xMASS PCIe Spectrum'
    | 'xMASS PCIe Calibration';

export function normalizeWaveletBus(raw: string): string {
    const trimmed = raw.trim().replace(/^bus=/i, '');
    if (trimmed.startsWith('/dev/usdr')) {
        return `pci${trimmed}`;
    }
    return trimmed;
}

export class WaveletBusRegistry {
    private readonly claims = new Map<string, WaveletBusOwner>();

    claim(rawBus: string, owner: WaveletBusOwner): { ok: true } | { ok: false; holder: WaveletBusOwner } {
        const bus = normalizeWaveletBus(rawBus);
        if (!bus) return { ok: true };
        const existing = this.claims.get(bus);
        if (existing && existing !== owner) {
            return { ok: false, holder: existing };
        }
        this.claims.set(bus, owner);
        return { ok: true };
    }

    release(rawBus: string, owner: WaveletBusOwner): void {
        const bus = normalizeWaveletBus(rawBus);
        if (!bus) return;
        if (this.claims.get(bus) === owner) {
            this.claims.delete(bus);
        }
    }

    releaseAllForOwner(owner: WaveletBusOwner): void {
        for (const [bus, holder] of this.claims.entries()) {
            if (holder === owner) {
                this.claims.delete(bus);
            }
        }
    }

    getHolder(rawBus: string): WaveletBusOwner | undefined {
        const bus = normalizeWaveletBus(rawBus);
        return bus ? this.claims.get(bus) : undefined;
    }

    listClaims(): Array<{ bus: string; owner: WaveletBusOwner }> {
        return Array.from(this.claims.entries()).map(([bus, owner]) => ({ bus, owner }));
    }

    clear(): void {
        this.claims.clear();
    }
}

export const sharedWaveletBusRegistry = new WaveletBusRegistry();
