export type CoreDaemonKey = 'bsc' | 'msc' | 'hlr' | 'mgw' | 'stp';

export type OsmoAuthAlgorithm =
    | 'none'
    | 'comp128v1'
    | 'comp128v2'
    | 'comp128v3'
    | 'xor-2g'
    | 'milenage'
    | 'tuak'
    | 'xor-3g';

export interface OsmoDaemonHealth {
    key: CoreDaemonKey;
    name: string;
    role: string;
    host: string;
    vtyPort: number;
    online: boolean;
    uptimeSeconds: number;
    version?: string;
    error?: string;
    summaryMetricLabel: string;
    summaryMetricValue: string;
    metrics: Record<string, number | string>;
}

export interface CoreBtsEntry {
    id: number;
    type: string;
    band: string;
    arfcn: number | null;
    lac: number | null;
    ci: number | null;
    unitId: string;
    connected: boolean;
    omlState: string;
    nmState: string;
    adminLocked: boolean;
    trxCount: number;
    description?: string;
}

export interface CoreSubscriberRecord {
    id?: number;
    imsi: string;
    msisdn?: string;
    imei?: string;
    nam?: string;
    algorithm: string;
}

export interface CoreOverviewResponse {
    timestamp: string;
    onlineCount: number;
    totalCount: number;
    plmn: {
        mcc: string;
        mnc: string;
        shortName: string;
        encryption: string;
        emergencyCallsAllowed: boolean;
    };
    ussdCodes: Array<{ code: string; description: string }>;
    daemons: Record<CoreDaemonKey, OsmoDaemonHealth>;
    btsList: CoreBtsEntry[];
    subscribers: CoreSubscriberRecord[];
}

export interface CoreSubscribersListResponse {
    subscribers: CoreSubscriberRecord[];
    total: number;
    hlrOnline: boolean;
}

export interface UpsertSubscriberInput {
    imsi?: string;
    msisdn?: string;
    algorithm?: OsmoAuthAlgorithm;
    ki?: string;
    opc?: string;
}
