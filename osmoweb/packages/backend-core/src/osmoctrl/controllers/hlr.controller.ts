import { OsmoBaseController } from './osmobase.controller';
import type { OsmoBaseStats } from './osmobase.controller';

export interface HlrSubscriber {
    id?: number;
    imsi: string;
    msisdn?: string;
    imei?: string;
    nam?: string;
    algorithm?: string;
    ki?: string;
    opc?: string;
    active?: boolean;
}

export interface HlrStats extends OsmoBaseStats {
    subscriberCount: number;
}

/**
 * Parses both OsmoHLR 1.9+ tabular output:
 *   ID     MSISDN        IMSI              IMEI              NAM
 *   -----  ------------  ----------------  ----------------  -----
 *   1      1001          901700000000001   none              cs+ps
 * and legacy key/value lines (`IMSI: 901700000000001`).
 */
export function parseHlrSubscribersTable(output: string): HlrSubscriber[] {
    const byImsi = new Map<string, HlrSubscriber>();

    for (const rawLine of output.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('%') || line.startsWith('ID') || /^[- ]+$/.test(line)) {
            continue;
        }

        // Tabular row: <id> <msisdn> <imsi> [imei] [nam...]
        const rowMatch = /^(\d+)\s+(\S+)\s+(\d{5,15})(?:\s+(\S+))?(?:\s+(.+))?$/.exec(line);
        if (rowMatch) {
            const id = Number(rowMatch[1]);
            const rawMsisdn = rowMatch[2]!;
            const imsi = rowMatch[3]!;
            const rawImei = rowMatch[4];
            const rawNam = rowMatch[5]?.trim();

            const entry: HlrSubscriber = { id, imsi };
            if (rawMsisdn && rawMsisdn.toLowerCase() !== 'none' && !/^-+$/.test(rawMsisdn)) entry.msisdn = rawMsisdn;
            if (rawImei && rawImei.toLowerCase() !== 'none' && !/^-+$/.test(rawImei)) entry.imei = rawImei;
            if (rawNam && rawNam.toLowerCase() !== 'none' && !/^-+$/.test(rawNam)) entry.nam = rawNam;
            byImsi.set(imsi, entry);
            continue;
        }

        // Legacy fallback: "IMSI: 901700000000001" or "IMSI = 901700000000001"
        for (const m of line.matchAll(/IMSI\s*[:=\s]\s*([0-9]{5,15})/gi)) {
            const imsi = m[1]!;
            if (!byImsi.has(imsi)) {
                byImsi.set(imsi, { imsi });
            }
        }
    }

    return Array.from(byImsi.values());
}

export class HlrController extends OsmoBaseController {

    constructor(host: string = 'localhost', vtyPort: number = 4258, debug: boolean = false) {
        super(host, vtyPort, debug);
    }

    private async ensureEnabled(): Promise<void> {
        // OsmoBaseController.ensureConnected() connects and enters enable mode (OsmoHLR#)
        await super.ensureConnected();
    }

    async getStats(): Promise<HlrStats> {
        const baseStats = await super.getStats();
        const resSubs = await this.vty.execChecked('show subscribers all');
        const subs = parseHlrSubscribersTable(resSubs.output);

        return {
            ...baseStats,
            subscriberCount: subs.length,
        };
    }

    async getSubscribers(): Promise<Array<string | undefined>> {
        await this.ensureEnabled();
        const res = await this.vty.execChecked('show subscribers all');
        return parseHlrSubscribersTable(res.output).map((s) => s.imsi);
    }

    async getSubscribersDetailed(): Promise<HlrSubscriber[]> {
        await this.ensureEnabled();
        const res = await this.vty.execChecked('show subscribers all');
        return parseHlrSubscribersTable(res.output);
    }

    private isNotFound(output: string): boolean {
        const text = output.trim();
        if (/%\s*no\s+(?:matching\s+)?subscriber/i.test(text)) return true;
        return false;
    }

    private validateImsi(imsi: string): string {
        if (!imsi || !/^[0-9]{1,15}$/.test(imsi)) {
            throw new Error('Invalid IMSI: must be 1 to 15 digits');
        }
        return imsi;
    }

    private validateMsisdn(msisdn: string): string {
        if (!/^(none|[0-9]{1,15})$/i.test(msisdn)) {
            throw new Error('Invalid MSISDN: must be "none" or 1 to 15 digits');
        }
        return msisdn;
    }

    private validateHexKey(value: string, label: string): string {
        if (!/^[0-9a-fA-F]{16,64}$/.test(value)) {
            throw new Error(`Invalid ${label}: must be 16 to 64 hex characters`);
        }
        return value;
    }

    async getSubscriber(imsi: string): Promise<HlrSubscriber> {
        if (!imsi) throw new Error('IMSI is required');
        const safeImsi = this.validateImsi(imsi);
        await this.ensureEnabled();

        const res = await this.vty.execChecked(`subscriber imsi ${safeImsi} show`);
        if (this.isNotFound(res.output)) {
            throw new Error('Subscriber not found');
        }

        const msisdn = res.output.match(/MSISDN[ :=]\s*([0-9]+)/i)?.[1];
        const imei = res.output.match(/IMEI[ :=]\s*([0-9]+)/i)?.[1];
        const aud2g = res.output.match(/AUD2G[ :=]\s*([A-Za-z0-9-]+)/i)?.[1];
        const aud3g = res.output.match(/AUD3G[ :=]\s*([A-Za-z0-9-]+)/i)?.[1];
        const algo2g = res.output.match(/2G\s+auth\s*:\s*([A-Za-z0-9-]+)/i)?.[1];
        const algo3g = res.output.match(/3G\s+auth\s*:\s*([A-Za-z0-9-]+)/i)?.[1];
        const algorithm = aud2g || aud3g || algo2g || algo3g;

        const subscriber: HlrSubscriber = { imsi: safeImsi };
        if (msisdn !== undefined && msisdn.toLowerCase() !== 'none') subscriber.msisdn = msisdn;
        if (imei !== undefined && imei.toLowerCase() !== 'none') subscriber.imei = imei;
        if (algorithm !== undefined && algorithm.toLowerCase() !== 'none') subscriber.algorithm = algorithm;

        return subscriber;
    }

    async addSubscriber(sub: HlrSubscriber): Promise<void> {
        if (!sub?.imsi) throw new Error('IMSI is required');
        const safeImsi = this.validateImsi(sub.imsi);
        await this.ensureEnabled();
        if (await this.subscriberExists(safeImsi)) {
            throw new Error('Subscriber already exists');
        }
        await this.vty.execChecked(`subscriber imsi ${safeImsi} create`);
        await this.updateSubscriber(safeImsi, sub);
    }

    async updateSubscriber(imsi: string, sub: Partial<HlrSubscriber>): Promise<void> {
        if (!imsi) throw new Error('IMSI is required');
        const safeImsi = this.validateImsi(imsi);
        await this.ensureEnabled();

        if (sub.msisdn) {
            const safeMsisdn = this.validateMsisdn(sub.msisdn);
            await this.vty.execChecked(`subscriber imsi ${safeImsi} update msisdn ${safeMsisdn}`);
        }
        if (sub.algorithm) {
            if (/^none$/i.test(sub.algorithm)) {
                await this.vty.execChecked(`subscriber imsi ${safeImsi} update aud2g none`);
                await this.vty.execChecked(`subscriber imsi ${safeImsi} update aud3g none`);
            } else if ((/^comp128v[123]$/i.test(sub.algorithm) || /^xor-2g$/i.test(sub.algorithm)) && sub.ki) {
                const safeKi = this.validateHexKey(sub.ki, 'ki');
                await this.vty.execChecked(`subscriber imsi ${safeImsi} update aud2g ${sub.algorithm.toLowerCase()} ki ${safeKi}`);
            } else if ((/^milenage$/i.test(sub.algorithm) || /^tuak$/i.test(sub.algorithm) || /^xor-3g$/i.test(sub.algorithm)) && sub.ki) {
                const safeKi = this.validateHexKey(sub.ki, 'ki');
                const safeOpc = sub.opc ? this.validateHexKey(sub.opc, 'opc') : undefined;
                const opcPart = safeOpc ? `opc ${safeOpc}` : '';
                await this.vty.execChecked(`subscriber imsi ${safeImsi} update aud3g ${sub.algorithm.toLowerCase()} k ${safeKi} ${opcPart}`.trim());
            }
        }
    }

    async subscriberExists(imsi: string): Promise<boolean> {
        if (!imsi) return false;
        const safeImsi = this.validateImsi(imsi);
        await this.ensureEnabled();
        try {
            const res = await this.vty.execChecked(`subscriber imsi ${safeImsi} show`);
            return !this.isNotFound(res.output);
        } catch { /* ignore */ }
        return false;
    }

    async deleteSubscriber(imsi: string): Promise<void> {
        if (!imsi) throw new Error('IMSI is required');
        const safeImsi = this.validateImsi(imsi);
        await this.ensureEnabled();
        await this.vty.execChecked(`subscriber imsi ${safeImsi} delete`);
    }
}
