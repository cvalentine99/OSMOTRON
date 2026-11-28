import {
    BadGatewayException,
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
    BscController,
    HlrController,
    MgwController,
    MscController,
    StpController,
} from '@osmoweb/backend-core/osmoctrl';
import type { BscBtsInfo, HlrSubscriber } from '@osmoweb/backend-core/osmoctrl';
import type {
    CoreBtsEntry,
    CoreDaemonKey,
    CoreOverviewResponse,
    CoreSubscriberRecord,
    CoreSubscribersListResponse,
    OsmoAuthAlgorithm,
    OsmoDaemonHealth,
    UpsertSubscriberInput,
} from './core-ops.types';

const VTY_TIMEOUT_MS = 3500;
const MAX_ENRICHED_SUBSCRIBERS = 30;

const VALID_ALGORITHMS = new Set<OsmoAuthAlgorithm>([
    'none',
    'comp128v1',
    'comp128v2',
    'comp128v3',
    'xor-2g',
    'milenage',
    'tuak',
    'xor-3g',
]);

const ALGOS_3G = new Set<OsmoAuthAlgorithm>(['milenage', 'tuak', 'xor-3g']);

interface DaemonEndpoint {
    host: string;
    port: number;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        promise.then(
            (val) => {
                if (timer !== undefined) clearTimeout(timer);
                resolve(val);
            },
            (err) => {
                if (timer !== undefined) clearTimeout(timer);
                reject(err);
            },
        );
    });
}

function parseVersionString(output: string): string | undefined {
    const lines = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => Boolean(line) && !line.startsWith('%'));
    for (const line of lines) {
        const osmoMatch = /(Osmo[A-Za-z0-9_-]+\s+[0-9][A-Za-z0-9._-]*)/i.exec(line);
        if (osmoMatch?.[1]) return osmoMatch[1];
        const verMatch = /\b([0-9]+\.[0-9]+\.[0-9A-Za-z._-]*)\b/.exec(line);
        if (verMatch?.[1]) return verMatch[1];
    }
    return lines[0]?.slice(0, 48);
}

function sumRateCounters(counters: Record<string, number> | undefined): number {
    if (!counters) return 0;
    return Object.values(counters).reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);
}

function sanitizeImsi(raw: unknown): string {
    if (typeof raw !== 'string') {
        throw new BadRequestException('IMSI must be a string of 5 to 15 digits');
    }
    const trimmed = raw.trim();
    if (/[\r\n\0]/.test(raw) || !/^[0-9]{5,15}$/.test(trimmed)) {
        throw new BadRequestException('Invalid IMSI: must be 5 to 15 digits with no control characters');
    }
    return trimmed;
}

function sanitizeMsisdn(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') {
        throw new BadRequestException('MSISDN must be a string');
    }
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/[\r\n\0]/.test(raw) || !/^(none|[0-9]{1,15})$/i.test(trimmed)) {
        throw new BadRequestException('Invalid MSISDN: must be "none" or 1 to 15 digits');
    }
    return trimmed.toLowerCase() === 'none' ? 'none' : trimmed;
}

function sanitizeAlgorithm(raw: unknown): OsmoAuthAlgorithm | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string') {
        throw new BadRequestException('Auth algorithm must be a string');
    }
    const normalized = raw.trim().toLowerCase() as OsmoAuthAlgorithm;
    if (!VALID_ALGORITHMS.has(normalized)) {
        throw new BadRequestException(
            `Unsupported auth algorithm "${raw}". Allowed: ${Array.from(VALID_ALGORITHMS).join(', ')}`,
        );
    }
    return normalized;
}

function sanitizeHexKey(raw: unknown, label: string): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') {
        throw new BadRequestException(`${label} must be a hex string`);
    }
    if (/[\r\n\0]/.test(raw)) {
        throw new BadRequestException(`Invalid ${label}: control characters are not permitted`);
    }
    const compact = raw.replace(/[\s:-]/g, '').toUpperCase();
    if (!compact) return undefined;
    if (!/^[0-9A-F]{16,64}$/.test(compact) || compact.length % 2 !== 0) {
        throw new BadRequestException(`Invalid ${label}: must be 16 to 64 even-length hex characters (32 hex for 128-bit)`);
    }
    return compact;
}

function toBtsEntry(bts: BscBtsInfo): CoreBtsEntry {
    const firstTrx = bts.trx?.[0];
    const unitId = bts.unitId ? `${bts.unitId.site}/${bts.unitId.bts}` : '—';
    return {
        id: bts.id,
        type: bts.type ?? 'osmo-bts',
        band: String(bts.band ?? 'GSM'),
        arfcn: typeof firstTrx?.arfcn === 'number' ? firstTrx.arfcn : null,
        lac: typeof bts.lac === 'number' ? bts.lac : null,
        ci: typeof bts.ci === 'number' ? bts.ci : null,
        unitId,
        connected: Boolean(bts.connected),
        omlState: bts.omlState ?? (bts.connected ? 'connected' : 'disconnected'),
        nmState: bts.nmState?.state ?? 'unknown',
        adminLocked: Boolean(bts.nmState?.adminLocked),
        trxCount: bts.trx?.length ?? 0,
        ...(bts.description ? { description: bts.description } : {}),
    };
}

function toPublicSubscriber(sub: HlrSubscriber, enriched?: HlrSubscriber): CoreSubscriberRecord {
    const id = sub.id ?? enriched?.id;
    const msisdn = enriched?.msisdn ?? sub.msisdn;
    const imei = enriched?.imei ?? sub.imei;
    const nam = sub.nam ?? enriched?.nam;
    const algorithm = (enriched?.algorithm ?? sub.algorithm ?? 'none').toLowerCase();

    return {
        ...(id !== undefined ? { id } : {}),
        imsi: sub.imsi,
        ...(msisdn !== undefined && msisdn !== '' ? { msisdn } : {}),
        ...(imei !== undefined && imei !== '' ? { imei } : {}),
        ...(nam !== undefined && nam !== '' ? { nam } : {}),
        algorithm,
    };
}

@Injectable()
export class CoreOpsService {
    private readonly logger = new Logger(CoreOpsService.name);
    private hlrWriteQueue: Promise<void> = Promise.resolve();

    constructor(private readonly configService: ConfigService) {}

    private resolveEndpoint(
        envPrefix: 'BSC' | 'MSC' | 'HLR' | 'MGW' | 'STP',
        defaultPort: number,
    ): DaemonEndpoint {
        const rawHost =
            this.configService.get<string>(`OSMO_TCP_${envPrefix}_URI`) ||
            process.env[`OSMO_TCP_${envPrefix}_URI`] ||
            '127.0.0.1';
        const rawPort =
            this.configService.get<string>(`OSMO_TCP_${envPrefix}_PORT`) ||
            process.env[`OSMO_TCP_${envPrefix}_PORT`];
        const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : defaultPort;
        return {
            host: rawHost.trim() || '127.0.0.1',
            port: Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : defaultPort,
        };
    }

    private runHlrWriteSerialized<T>(fn: () => Promise<T>): Promise<T> {
        const result = this.hlrWriteQueue.then(fn, fn);
        this.hlrWriteQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private async fetchVersionSafe(
        ctrl: { vty: { execView: (cmd: string, timeoutMs?: number) => Promise<{ output: string }> } },
    ): Promise<string | undefined> {
        try {
            const res = await withTimeout(ctrl.vty.execView('show version', 2000), 2200, 'show version');
            return parseVersionString(res.output);
        } catch {
            return undefined;
        }
    }

    private async pollBsc(): Promise<{
        health: OsmoDaemonHealth;
        btsList: CoreBtsEntry[];
        plmnPatch?: { mcc?: string; mnc?: string; shortName?: string; encryption?: string };
    }> {
        const { host, port } = this.resolveEndpoint('BSC', 4242);
        const ctrl = new BscController(host, port, false);
        try {
            const data = await withTimeout(
                (async () => {
                    const stats = await ctrl.getStats();
                    const btsInfos = await ctrl.getAllBts();
                    const version = await this.fetchVersionSafe(ctrl);

                    let plmnPatch: { mcc?: string; mnc?: string; shortName?: string; encryption?: string } | undefined;
                    try {
                        const netRes = await ctrl.vty.execChecked('show network');
                        const mccMnc = /MCC-MNC\s+(\d{3})-(\d{2,3})/i.exec(netRes.output);
                        const mcc = mccMnc?.[1] ?? /\bMCC\s*[:=]\s*(\d{3})\b/i.exec(netRes.output)?.[1];
                        const mnc = mccMnc?.[2] ?? /\bMNC\s*[:=]\s*(\d{2,3})\b/i.exec(netRes.output)?.[1];
                        const shortName = /Short\s+name\s*[:=]\s*([^\r\n]+)/i.exec(netRes.output)?.[1]?.trim();
                        const encryption = /Encryption\s*:\s*([^\r\n]+)/i.exec(netRes.output)?.[1]?.trim();
                        if (mcc || mnc || shortName || encryption) {
                            plmnPatch = {
                                ...(mcc ? { mcc } : {}),
                                ...(mnc ? { mnc } : {}),
                                ...(shortName ? { shortName } : {}),
                                ...(encryption ? { encryption } : {}),
                            };
                        }
                    } catch {
                        // optional metadata
                    }

                    return { stats, btsInfos, version, plmnPatch };
                })(),
                VTY_TIMEOUT_MS,
                'osmo-bsc',
            );

            const btsList = data.btsInfos.map(toBtsEntry);
            const connectedCount = btsList.filter((b) => b.connected).length;
            const totalBts = Math.max(data.stats.btsCount, btsList.length);

            return {
                health: {
                    key: 'bsc',
                    name: 'osmo-bsc',
                    role: 'Base Station Controller',
                    host,
                    vtyPort: port,
                    online: true,
                    uptimeSeconds: data.stats.uptime,
                    ...(data.version ? { version: data.version } : {}),
                    summaryMetricLabel: 'BTS ONLINE',
                    summaryMetricValue: `${connectedCount}/${totalBts}`,
                    metrics: {
                        btsCount: totalBts,
                        connectedBts: connectedCount,
                        omlDown: data.stats.omlDown,
                        trxCount: data.stats.trxCount,
                        rateCounterSum: sumRateCounters(data.stats.rateCounters),
                    },
                },
                btsList,
                ...(data.plmnPatch ? { plmnPatch: data.plmnPatch } : {}),
            };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return {
                health: {
                    key: 'bsc',
                    name: 'osmo-bsc',
                    role: 'Base Station Controller',
                    host,
                    vtyPort: port,
                    online: false,
                    uptimeSeconds: 0,
                    error: message,
                    summaryMetricLabel: 'BTS ONLINE',
                    summaryMetricValue: 'OFFLINE',
                    metrics: {},
                },
                btsList: [],
            };
        } finally {
            ctrl.disconnect();
        }
    }

    private async pollMsc(): Promise<OsmoDaemonHealth> {
        const { host, port } = this.resolveEndpoint('MSC', 4254);
        const ctrl = new MscController(host, port, false);
        try {
            const { stats, version } = await withTimeout(
                (async () => {
                    const s = await ctrl.getStats();
                    const v = await this.fetchVersionSafe(ctrl);
                    return { stats: s, version: v };
                })(),
                VTY_TIMEOUT_MS,
                'osmo-msc',
            );

            return {
                key: 'msc',
                name: 'osmo-msc',
                role: 'Mobile Switching Center',
                host,
                vtyPort: port,
                online: true,
                uptimeSeconds: stats.uptime,
                ...(version ? { version } : {}),
                summaryMetricLabel: 'VLR / CALLS',
                summaryMetricValue: `${stats.subscriberConnections} / ${stats.activeCalls}`,
                metrics: {
                    vlrSubscribers: stats.subscriberConnections,
                    activeCalls: stats.activeCalls,
                    smsPerMinute: stats.smsPerMinute ?? 0,
                    luPerMinute: stats.luPerMinute ?? 0,
                    rateCounterSum: sumRateCounters(stats.rateCounters),
                },
            };
        } catch (err) {
            return {
                key: 'msc',
                name: 'osmo-msc',
                role: 'Mobile Switching Center',
                host,
                vtyPort: port,
                online: false,
                uptimeSeconds: 0,
                error: err instanceof Error ? err.message : String(err),
                summaryMetricLabel: 'VLR / CALLS',
                summaryMetricValue: 'OFFLINE',
                metrics: {},
            };
        } finally {
            ctrl.disconnect();
        }
    }

    private async fetchSubscribersWithDetails(ctrl: HlrController): Promise<CoreSubscriberRecord[]> {
        const rows = await ctrl.getSubscribersDetailed();
        const records: CoreSubscriberRecord[] = [];

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            if (i < MAX_ENRICHED_SUBSCRIBERS) {
                try {
                    const detail = await ctrl.getSubscriber(row.imsi);
                    records.push(toPublicSubscriber(row, detail));
                    continue;
                } catch {
                    // fall back to table row
                }
            }
            records.push(toPublicSubscriber(row));
        }

        return records;
    }

    private async pollHlr(): Promise<{ health: OsmoDaemonHealth; subscribers: CoreSubscriberRecord[] }> {
        const { host, port } = this.resolveEndpoint('HLR', 4258);
        const ctrl = new HlrController(host, port, false);
        try {
            const { stats, subscribers, version } = await withTimeout(
                (async () => {
                    const s = await ctrl.getStats();
                    const subs = await this.fetchSubscribersWithDetails(ctrl);
                    const v = await this.fetchVersionSafe(ctrl);
                    return { stats: s, subscribers: subs, version: v };
                })(),
                VTY_TIMEOUT_MS,
                'osmo-hlr',
            );

            return {
                health: {
                    key: 'hlr',
                    name: 'osmo-hlr',
                    role: 'Home Location Register',
                    host,
                    vtyPort: port,
                    online: true,
                    uptimeSeconds: stats.uptime,
                    ...(version ? { version } : {}),
                    summaryMetricLabel: 'HLR SIMS',
                    summaryMetricValue: String(subscribers.length),
                    metrics: {
                        subscriberCount: subscribers.length,
                        authConfiguredCount: subscribers.filter((s) => s.algorithm !== 'none').length,
                    },
                },
                subscribers,
            };
        } catch (err) {
            return {
                health: {
                    key: 'hlr',
                    name: 'osmo-hlr',
                    role: 'Home Location Register',
                    host,
                    vtyPort: port,
                    online: false,
                    uptimeSeconds: 0,
                    error: err instanceof Error ? err.message : String(err),
                    summaryMetricLabel: 'HLR SIMS',
                    summaryMetricValue: 'OFFLINE',
                    metrics: {},
                },
                subscribers: [],
            };
        } finally {
            ctrl.disconnect();
        }
    }

    private async pollMgw(): Promise<OsmoDaemonHealth> {
        const { host, port } = this.resolveEndpoint('MGW', 4243);
        const ctrl = new MgwController(host, port, false);
        try {
            const { stats, version } = await withTimeout(
                (async () => {
                    const s = await ctrl.getStats();
                    const v = await this.fetchVersionSafe(ctrl);
                    return { stats: s, version: v };
                })(),
                VTY_TIMEOUT_MS,
                'osmo-mgw',
            );

            return {
                key: 'mgw',
                name: 'osmo-mgw',
                role: 'Media Gateway (Osmux)',
                host,
                vtyPort: port,
                online: true,
                uptimeSeconds: stats.uptime,
                ...(version ? { version } : {}),
                summaryMetricLabel: 'ENDPOINTS',
                summaryMetricValue: `${stats.connectionCount}/${stats.endpointCount}`,
                metrics: {
                    endpointCount: stats.endpointCount,
                    connectionCount: stats.connectionCount,
                    rateCounterSum: sumRateCounters(stats.rateCounters),
                },
            };
        } catch (err) {
            return {
                key: 'mgw',
                name: 'osmo-mgw',
                role: 'Media Gateway (Osmux)',
                host,
                vtyPort: port,
                online: false,
                uptimeSeconds: 0,
                error: err instanceof Error ? err.message : String(err),
                summaryMetricLabel: 'ENDPOINTS',
                summaryMetricValue: 'OFFLINE',
                metrics: {},
            };
        } finally {
            ctrl.disconnect();
        }
    }

    private async pollStp(): Promise<OsmoDaemonHealth> {
        const { host, port } = this.resolveEndpoint('STP', 4239);
        const ctrl = new StpController(host, port, false);
        try {
            const { stats, version } = await withTimeout(
                (async () => {
                    const s = await ctrl.getStats();
                    const v = await this.fetchVersionSafe(ctrl);
                    return { stats: s, version: v };
                })(),
                VTY_TIMEOUT_MS,
                'osmo-stp',
            );

            const counterKeys = Object.keys(stats.rateCounters).length;
            const counterSum = sumRateCounters(stats.rateCounters);

            return {
                key: 'stp',
                name: 'osmo-stp',
                role: 'SS7 Signal Transfer Point',
                host,
                vtyPort: port,
                online: true,
                uptimeSeconds: stats.uptime,
                ...(version ? { version } : {}),
                summaryMetricLabel: 'SIGTRAN EVT',
                summaryMetricValue: String(counterSum),
                metrics: {
                    counterGroups: counterKeys,
                    rateCounterSum: counterSum,
                },
            };
        } catch (err) {
            return {
                key: 'stp',
                name: 'osmo-stp',
                role: 'SS7 Signal Transfer Point',
                host,
                vtyPort: port,
                online: false,
                uptimeSeconds: 0,
                error: err instanceof Error ? err.message : String(err),
                summaryMetricLabel: 'SIGTRAN EVT',
                summaryMetricValue: 'OFFLINE',
                metrics: {},
            };
        } finally {
            ctrl.disconnect();
        }
    }

    async getOverview(): Promise<CoreOverviewResponse> {
        const [bscRes, mscHealth, hlrRes, mgwHealth, stpHealth] = await Promise.all([
            this.pollBsc(),
            this.pollMsc(),
            this.pollHlr(),
            this.pollMgw(),
            this.pollStp(),
        ]);

        const daemons: Record<CoreDaemonKey, OsmoDaemonHealth> = {
            bsc: bscRes.health,
            msc: mscHealth,
            hlr: hlrRes.health,
            mgw: mgwHealth,
            stp: stpHealth,
        };

        const list = Object.values(daemons);
        const onlineCount = list.filter((d) => d.online).length;
        const emergencyCallsAllowed =
            (this.configService.get<string>('OSMO_ALLOW_EMERGENCY_CALLS') ?? process.env.OSMO_ALLOW_EMERGENCY_CALLS) ===
            'true';

        return {
            timestamp: new Date().toISOString(),
            onlineCount,
            totalCount: list.length,
            plmn: {
                mcc: bscRes.plmnPatch?.mcc ?? '',
                mnc: bscRes.plmnPatch?.mnc ?? '',
                shortName: bscRes.plmnPatch?.shortName ?? '',
                encryption: bscRes.plmnPatch?.encryption ?? '',
                emergencyCallsAllowed,
            },
            ussdCodes: [
                { code: '*#100#', description: 'Return Subscriber MSISDN' },
                { code: '*#101#', description: 'Return Subscriber IMSI' },
            ],
            daemons,
            btsList: bscRes.btsList,
            subscribers: hlrRes.subscribers,
        };
    }

    async listSubscribers(): Promise<CoreSubscribersListResponse> {
        const { host, port } = this.resolveEndpoint('HLR', 4258);
        const ctrl = new HlrController(host, port, false);
        try {
            const subscribers = await withTimeout(this.fetchSubscribersWithDetails(ctrl), VTY_TIMEOUT_MS, 'osmo-hlr');
            return {
                subscribers,
                total: subscribers.length,
                hlrOnline: true,
            };
        } catch (err) {
            this.logger.warn(`Failed to list HLR subscribers: ${err instanceof Error ? err.message : String(err)}`);
            throw new BadGatewayException(
                `Unable to query osmo-hlr (${host}:${port}): ${err instanceof Error ? err.message : String(err)}`,
            );
        } finally {
            ctrl.disconnect();
        }
    }

    private validateSubscriberPayload(
        imsiRaw: unknown,
        input: UpsertSubscriberInput,
        isCreate: boolean,
    ): {
        imsi: string;
        msisdn?: string;
        algorithm?: OsmoAuthAlgorithm;
        ki?: string;
        opc?: string;
    } {
        const imsi = sanitizeImsi(imsiRaw);
        const msisdn = sanitizeMsisdn(input.msisdn);
        const algorithm = sanitizeAlgorithm(input.algorithm) ?? (isCreate ? 'none' : undefined);
        const ki = sanitizeHexKey(input.ki, 'Ki / K');
        const opc = sanitizeHexKey(input.opc, 'OPc');

        if (algorithm && algorithm !== 'none' && !ki) {
            throw new BadRequestException(`Auth algorithm "${algorithm}" requires a 32-hex-character Ki / K key`);
        }
        if ((ki || opc) && (!algorithm || algorithm === 'none')) {
            throw new BadRequestException('Ki / OPc keys require selecting a 2G or 3G auth algorithm');
        }
        if (opc && algorithm && !ALGOS_3G.has(algorithm)) {
            throw new BadRequestException(`OPc is only valid for 3G algorithms (milenage, tuak, xor-3g)`);
        }

        return {
            imsi,
            ...(msisdn !== undefined ? { msisdn } : {}),
            ...(algorithm !== undefined ? { algorithm } : {}),
            ...(ki !== undefined ? { ki } : {}),
            ...(opc !== undefined ? { opc } : {}),
        };
    }

    private mapHlrError(err: unknown, context: string): never {
        if (
            err instanceof BadRequestException ||
            err instanceof ConflictException ||
            err instanceof NotFoundException ||
            err instanceof BadGatewayException
        ) {
            throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (/already exists/i.test(message)) {
            throw new ConflictException(message);
        }
        if (/not found|no matching subscriber/i.test(message)) {
            throw new NotFoundException(message);
        }
        if (/invalid/i.test(message)) {
            throw new BadRequestException(message);
        }
        throw new BadGatewayException(`${context}: ${message}`);
    }

    async createSubscriber(input: UpsertSubscriberInput): Promise<CoreSubscriberRecord> {
        const validated = this.validateSubscriberPayload(input?.imsi, input ?? {}, true);
        return this.runHlrWriteSerialized(async () => {
            const { host, port } = this.resolveEndpoint('HLR', 4258);
            const ctrl = new HlrController(host, port, false);
            try {
                await withTimeout(
                    (async () => {
                        const payload: HlrSubscriber = {
                            imsi: validated.imsi,
                            ...(validated.msisdn ? { msisdn: validated.msisdn } : {}),
                            ...(validated.algorithm && validated.algorithm !== 'none'
                                ? { algorithm: validated.algorithm }
                                : {}),
                            ...(validated.ki ? { ki: validated.ki } : {}),
                            ...(validated.opc ? { opc: validated.opc } : {}),
                        };
                        await ctrl.addSubscriber(payload);
                    })(),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr create subscriber',
                );

                const created = await withTimeout(
                    ctrl.getSubscriber(validated.imsi),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr show subscriber',
                );
                const rows = await withTimeout(
                    ctrl.getSubscribersDetailed(),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr list subscribers',
                );
                const row = rows.find((r) => r.imsi === validated.imsi) ?? { imsi: validated.imsi };
                return toPublicSubscriber(row, created);
            } catch (err) {
                this.mapHlrError(err, `Failed to provision subscriber ${validated.imsi}`);
            } finally {
                ctrl.disconnect();
            }
        });
    }

    async updateSubscriber(imsiParam: string, input: UpsertSubscriberInput): Promise<CoreSubscriberRecord> {
        const validated = this.validateSubscriberPayload(imsiParam, input ?? {}, false);
        return this.runHlrWriteSerialized(async () => {
            const { host, port } = this.resolveEndpoint('HLR', 4258);
            const ctrl = new HlrController(host, port, false);
            try {
                await withTimeout(
                    (async () => {
                        const exists = await ctrl.subscriberExists(validated.imsi);
                        if (!exists) {
                            throw new NotFoundException(`Subscriber IMSI ${validated.imsi} not found`);
                        }
                        const patch: Partial<HlrSubscriber> = {
                            ...(validated.msisdn !== undefined ? { msisdn: validated.msisdn } : {}),
                            ...(validated.algorithm !== undefined ? { algorithm: validated.algorithm } : {}),
                            ...(validated.ki !== undefined ? { ki: validated.ki } : {}),
                            ...(validated.opc !== undefined ? { opc: validated.opc } : {}),
                        };
                        await ctrl.updateSubscriber(validated.imsi, patch);
                    })(),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr update subscriber',
                );

                const updated = await withTimeout(
                    ctrl.getSubscriber(validated.imsi),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr show subscriber',
                );
                const rows = await withTimeout(
                    ctrl.getSubscribersDetailed(),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr list subscribers',
                );
                const row = rows.find((r) => r.imsi === validated.imsi) ?? { imsi: validated.imsi };
                return toPublicSubscriber(row, updated);
            } catch (err) {
                this.mapHlrError(err, `Failed to update subscriber ${validated.imsi}`);
            } finally {
                ctrl.disconnect();
            }
        });
    }

    async deleteSubscriber(imsiParam: string): Promise<{ deleted: true; imsi: string }> {
        const imsi = sanitizeImsi(imsiParam);
        return this.runHlrWriteSerialized(async () => {
            const { host, port } = this.resolveEndpoint('HLR', 4258);
            const ctrl = new HlrController(host, port, false);
            try {
                await withTimeout(
                    (async () => {
                        const exists = await ctrl.subscriberExists(imsi);
                        if (!exists) {
                            throw new NotFoundException(`Subscriber IMSI ${imsi} not found`);
                        }
                        await ctrl.deleteSubscriber(imsi);
                    })(),
                    VTY_TIMEOUT_MS,
                    'osmo-hlr delete subscriber',
                );
                return { deleted: true, imsi };
            } catch (err) {
                this.mapHlrError(err, `Failed to delete subscriber ${imsi}`);
            } finally {
                ctrl.disconnect();
            }
        });
    }
}
