import { BadRequestException } from '@nestjs/common';
import type {
    LteBandCalculation,
    LteBandwidthBudget,
    LteCellMetrics,
    LteCsvMetricsPoint,
    LteEnbConfig,
    LteLinkFormat,
    LtePrbCount,
    LteUeMetrics,
    WaveletSoapyDevice,
    WaveletUsdrTelemetry,
} from './lte.types';

interface FddBandSpec {
    band: number;
    name: string;
    dlLowMhz: number;
    dlOffset: number;
    dlMin: number;
    dlMax: number;
    ulLowMhz: number;
    ulOffset: number;
}

/**
 * 3GPP TS 36.101 Table 5.7.3-1 FDD LTE E-UTRA bands within Wavelet uSDR/xMASS RF range (0.1–3800 MHz).
 */
const FDD_BANDS: FddBandSpec[] = [
    { band: 1, name: 'Band 1 (2100 IMT)', dlLowMhz: 2110, dlOffset: 0, dlMin: 0, dlMax: 599, ulLowMhz: 1920, ulOffset: 18000 },
    { band: 2, name: 'Band 2 (1900 PCS)', dlLowMhz: 1930, dlOffset: 600, dlMin: 600, dlMax: 1199, ulLowMhz: 1850, ulOffset: 18600 },
    { band: 3, name: 'Band 3 (1800 DCS)', dlLowMhz: 1805, dlOffset: 1200, dlMin: 1200, dlMax: 1949, ulLowMhz: 1710, ulOffset: 19200 },
    { band: 4, name: 'Band 4 (1700 AWS-1)', dlLowMhz: 2110, dlOffset: 1950, dlMin: 1950, dlMax: 2399, ulLowMhz: 1710, ulOffset: 19950 },
    { band: 5, name: 'Band 5 (850 CLR)', dlLowMhz: 869, dlOffset: 2400, dlMin: 2400, dlMax: 2649, ulLowMhz: 824, ulOffset: 20400 },
    { band: 7, name: 'Band 7 (2600 IMT-E)', dlLowMhz: 2620, dlOffset: 2750, dlMin: 2750, dlMax: 3449, ulLowMhz: 2500, ulOffset: 20750 },
    { band: 8, name: 'Band 8 (900 E-GSM)', dlLowMhz: 925, dlOffset: 3450, dlMin: 3450, dlMax: 3799, ulLowMhz: 880, ulOffset: 21450 },
    { band: 12, name: 'Band 12 (700 LSMH)', dlLowMhz: 729, dlOffset: 5010, dlMin: 5010, dlMax: 5179, ulLowMhz: 699, ulOffset: 23010 },
    { band: 13, name: 'Band 13 (700 USMH)', dlLowMhz: 746, dlOffset: 5180, dlMin: 5180, dlMax: 5279, ulLowMhz: 777, ulOffset: 23180 },
    { band: 20, name: 'Band 20 (800 DD)', dlLowMhz: 791, dlOffset: 6150, dlMin: 6150, dlMax: 6449, ulLowMhz: 832, ulOffset: 24150 },
    { band: 28, name: 'Band 28 (700 APT)', dlLowMhz: 758, dlOffset: 9210, dlMin: 9210, dlMax: 9659, ulLowMhz: 703, ulOffset: 27210 },
    { band: 66, name: 'Band 66 (1700 AWS-3)', dlLowMhz: 2110, dlOffset: 66436, dlMin: 66436, dlMax: 67335, ulLowMhz: 1710, ulOffset: 131972 },
];

export const VALID_PRB_COUNTS = new Set<LtePrbCount>([6, 15, 25, 50, 75, 100]);

const PRB_SPEC: Record<LtePrbCount, { bwMhz: number; srateMsps: number }> = {
    6: { bwMhz: 1.4, srateMsps: 1.92 },
    15: { bwMhz: 3, srateMsps: 3.84 },
    25: { bwMhz: 5, srateMsps: 5.76 },
    50: { bwMhz: 10, srateMsps: 11.52 },
    75: { bwMhz: 15, srateMsps: 15.36 },
    100: { bwMhz: 20, srateMsps: 23.04 },
};

export function resolveEarfcn(dlEarfcn: number): LteBandCalculation {
    if (!Number.isInteger(dlEarfcn) || dlEarfcn < 0) {
        throw new BadRequestException(`Invalid DL EARFCN: ${dlEarfcn}`);
    }
    const spec = FDD_BANDS.find((b) => dlEarfcn >= b.dlMin && dlEarfcn <= b.dlMax);
    if (!spec) {
        throw new BadRequestException(
            `Unsupported FDD DL EARFCN ${dlEarfcn}. Supported Wavelet FDD bands: B1 (0-599), B2 (600-1199), B3 (1200-1949), B4 (1950-2399), B5 (2400-2649), B7 (2750-3449), B8 (3450-3799), B12 (5010-5179), B13 (5180-5279), B20 (6150-6449), B28 (9210-9659), B66 (66436-67335).`,
        );
    }
    const delta = dlEarfcn - spec.dlOffset;
    const dlFreqMhz = Math.round((spec.dlLowMhz + 0.1 * delta) * 100) / 100;
    const ulFreqMhz = Math.round((spec.ulLowMhz + 0.1 * delta) * 100) / 100;
    const ulEarfcn = spec.ulOffset + delta;
    const duplexSpacingMhz = Math.round((dlFreqMhz - ulFreqMhz) * 100) / 100;
    return {
        band: spec.band,
        bandName: spec.name,
        dlEarfcn,
        ulEarfcn,
        dlFreqMhz,
        ulFreqMhz,
        duplexSpacingMhz,
    };
}

export function computeLteBandwidthBudget(nPrb: LtePrbCount, linkFormat: LteLinkFormat): LteBandwidthBudget {
    const spec = PRB_SPEC[nPrb];
    const bytesPerSample = linkFormat === 'CS12' ? 3 : 4;
    // Full-duplex SISO LTE (1 RX + 1 TX)
    const fullDuplexMBps = Math.round(spec.srateMsps * bytesPerSample * 2 * 10) / 10;
    const usb2CapMBps = 40;
    return {
        nPrb,
        channelBwMhz: spec.bwMhz,
        sampleRateMsps: spec.srateMsps,
        linkFormat,
        fullDuplexMBps,
        usb2CapMBps,
        usb2Safe: fullDuplexMBps <= usb2CapMBps,
    };
}

/**
 * Strictly parses `SoapySDRUtil --find="driver=usdr"` output and keeps ONLY Wavelet `driver=usdr` entries.
 */
export function parseSoapyUsdrFindOutput(stdout: string): WaveletSoapyDevice[] {
    const devices: WaveletSoapyDevice[] = [];
    const blocks = stdout.split(/Found device \d+/i).slice(1);
    for (const block of blocks) {
        const kv: Record<string, string> = {};
        for (const line of block.split(/\r?\n/)) {
            const m = /^\s*([a-zA-Z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
            if (m) kv[m[1]!] = m[2]!;
        }
        if ((kv.driver ?? '').toLowerCase() !== 'usdr') continue;
        const bus = kv.bus || kv.dev || kv.addr || '';
        if (!bus) continue;
        const normalizedBus = bus.startsWith('bus=') ? bus.slice(4) : bus;
        const transport: 'usb' | 'pcie' = normalizedBus.startsWith('pci') ? 'pcie' : 'usb';
        devices.push({
            id: `usdr:${normalizedBus}`,
            bus: normalizedBus,
            label: kv.label || `Wavelet USDR (${normalizedBus})`,
            serial: kv.serial || 'unknown',
            transport,
        });
    }
    return devices;
}

/**
 * Parses `SoapySDRUtil --probe="driver=usdr,bus=..."` stdout/stderr for real Wavelet uSDR hardware sensors.
 */
export function parseSoapyUsdrProbeOutput(output: string, bus: string): WaveletUsdrTelemetry {
    const hwidMatch = /HWID\s+([0-9a-fA-F]+)\s+([^\n`]+?)\s+Device\s+`([^`]+)`\s+FirmwareID\s+([0-9a-fA-F]+(?:\s*\([^)]+\))?)/i.exec(output);
    const linkMatch = /created with\s+(\d+)\s+Mbps\s+link/i.exec(output);
    const tempMatch = /\*\s+board_temp\s+\([^)]*\):\s*([+-]?\d+(?:\.\d+)?)\s*C/i.exec(output);
    const clkMatch = /\*\s+clock_locked\s+\([^)]*\):\s*(true|false)/i.exec(output);
    const refMatch = /\*\s+ref_locked\s+\([^)]*\):\s*(true|false)/i.exec(output);
    const loMatch = /\*\s+lo_locked\s+\([^)]*\):\s*(true|false)/i.exec(output);

    const rxSection = output.split(/--\s*TX Channel 0/i)[0] ?? output;
    const txSection = output.split(/--\s*TX Channel 0/i)[1] ?? '';
    const rxGainMatch = /Full gain range:\s*\[([+-]?\d+(?:\.\d+)?),\s*([+-]?\d+(?:\.\d+)?)\]\s*dB/i.exec(rxSection);
    const txGainMatch = /Full gain range:\s*\[([+-]?\d+(?:\.\d+)?),\s*([+-]?\d+(?:\.\d+)?)\]\s*dB/i.exec(txSection);

    return {
        probedAt: new Date().toISOString(),
        bus,
        ...(hwidMatch?.[1] ? { hwid: hwidMatch[1] } : {}),
        ...(hwidMatch?.[2] ? { boardRev: hwidMatch[2].trim() } : {}),
        ...(hwidMatch?.[4] ? { firmwareId: hwidMatch[4].trim() } : {}),
        ...(linkMatch?.[1] ? { linkSpeedMbps: Number(linkMatch[1]) } : {}),
        ...(tempMatch?.[1] ? { boardTempC: Math.round(Number(tempMatch[1]) * 10) / 10 } : {}),
        ...(clkMatch?.[1] ? { clockLocked: clkMatch[1].toLowerCase() === 'true' } : {}),
        ...(refMatch?.[1] ? { refLocked: refMatch[1].toLowerCase() === 'true' } : {}),
        ...(loMatch?.[1] ? { loLocked: loMatch[1].toLowerCase() === 'true' } : {}),
        rxGainRangeDb: rxGainMatch ? [Number(rxGainMatch[1]), Number(rxGainMatch[2])] : [5, 97],
        txGainRangeDb: txGainMatch ? [Number(txGainMatch[1]), Number(txGainMatch[2])] : [-35, 21],
    };
}

/**
 * Parses semicolon-delimited srsENB v23.4 metrics CSV lines into structured KPI points.
 */
export function parseSrsenbMetricsCsv(csvText: string): LteCsvMetricsPoint[] {
    const out: LteCsvMetricsPoint[] = [];
    for (const rawLine of csvText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith('time;')) continue;
        const cols = line.split(';');
        if (cols.length < 10) continue;
        const timeSec = Number(cols[0]);
        const nofUe = Number(cols[1]);
        const dlBps = Number(cols[2]);
        const ulBps = Number(cols[3]);
        const procRmemPct = Number(cols[4]);
        const procRmemKb = Number(cols[5]);
        const sysLoad = Number(cols[8]);
        const threadCount = Number(cols[9]);
        if (!Number.isFinite(timeSec)) continue;
        out.push({
            timeSec,
            nofUe: Number.isFinite(nofUe) ? nofUe : 0,
            dlBitrateMbps: Number.isFinite(dlBps) ? Math.round((dlBps / 1_000_000) * 1000) / 1000 : 0,
            ulBitrateMbps: Number.isFinite(ulBps) ? Math.round((ulBps / 1_000_000) * 1000) / 1000 : 0,
            procRmemPct: Number.isFinite(procRmemPct) ? procRmemPct : 0,
            procRmemMb: Number.isFinite(procRmemKb) ? Math.round(procRmemKb / 1024) : 0,
            sysLoad: Number.isFinite(sysLoad) ? sysLoad : 0,
            threadCount: Number.isFinite(threadCount) ? threadCount : 0,
        });
    }
    return out;
}

/**
 * Parses concatenated top-level JSON objects written by srsENB `--expert.report_json_enable=1`
 * and returns the latest structured cell/UE metrics snapshot (if present).
 */
export function parseSrsenbReportJson(rawText: string): LteCellMetrics | null {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let startIdx = -1;
    let latestMetrics: LteCellMetrics | null = null;

    for (let i = 0; i < rawText.length; i++) {
        const ch = rawText[i]!;
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) startIdx = i;
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0 && startIdx >= 0) {
                const slice = rawText.slice(startIdx, i + 1);
                startIdx = -1;
                try {
                    const obj = JSON.parse(slice) as Record<string, unknown>;
                    if (obj.type === 'metrics' && Array.isArray(obj.cell_list) && obj.cell_list.length > 0) {
                        const firstCell = (obj.cell_list[0] as Record<string, unknown>)?.cell_container as
                            | Record<string, unknown>
                            | undefined;
                        if (firstCell) {
                            const rawUes = Array.isArray(firstCell.ue_list) ? firstCell.ue_list : [];
                            const ues: LteUeMetrics[] = [];
                            for (const item of rawUes) {
                                const u = (item as Record<string, unknown>)?.ue_container as Record<string, unknown> | undefined;
                                if (!u) continue;
                                const rnti = Number(u.ue_rnti ?? 0);
                                ues.push({
                                    rnti,
                                    rntiHex: `0x${rnti.toString(16).toUpperCase().padStart(4, '0')}`,
                                    dlCqi: Number(u.dl_cqi ?? 0),
                                    dlMcs: Number(u.dl_mcs ?? 0),
                                    dlBitrateMbps: Math.round((Number(u.dl_bitrate ?? 0) / 1_000_000) * 1000) / 1000,
                                    dlBlerPct: Math.round(Number(u.dl_bler ?? 0) * 1000) / 10,
                                    ulSnrDb: Math.round(Number(u.ul_snr ?? 0) * 10) / 10,
                                    ulMcs: Number(u.ul_mcs ?? 0),
                                    ulBitrateMbps: Math.round((Number(u.ul_bitrate ?? 0) / 1_000_000) * 1000) / 1000,
                                    ulBlerPct: Math.round(Number(u.ul_bler ?? 0) * 1000) / 10,
                                    ulPhrDb: Math.round(Number(u.ul_phr ?? 0) * 10) / 10,
                                    bsrBytes: Number(u.bsr ?? 0),
                                });
                            }
                            latestMetrics = {
                                timestamp: Number(obj.timestamp ?? Date.now() / 1000),
                                carrierId: Number(firstCell.carrier_id ?? 0),
                                pci: Number(firstCell.pci ?? 1),
                                nofRach: Number(firstCell.nof_rach ?? 0),
                                ues,
                            };
                        }
                    }
                } catch {
                    // ignore partial trailing JSON object while file is being flushed
                }
            }
        }
    }

    return latestMetrics;
}

/**
 * Generates an isolated srsENB `rr.conf` carrying the validated cell_id, tac, pci, and dl_earfcn.
 */
export function buildSrsenbRrConf(config: LteEnbConfig): string {
    const cellHex = `0x${config.cellId.toString(16).toUpperCase().padStart(2, '0')}`;
    const tacHex = `0x${config.tac.toString(16).toUpperCase().padStart(4, '0')}`;
    return [
        'mac_cnfg = {',
        '  phr_cnfg = { dl_pathloss_change = "dB3"; periodic_phr_timer = 50; prohibit_phr_timer = 0; };',
        '  ulsch_cnfg = { max_harq_tx = 4; periodic_bsr_timer = 20; retx_bsr_timer = 320; };',
        '  time_alignment_timer = -1;',
        '};',
        'phy_cnfg = {',
        '  phich_cnfg = { duration = "Normal"; resources = "1/6"; };',
        '  pusch_cnfg_ded = { beta_offset_ack_idx = 6; beta_offset_ri_idx = 6; beta_offset_cqi_idx = 6; };',
        '  sched_request_cnfg = { dsr_trans_max = 64; period = 20; nof_prb = 1; };',
        '  cqi_report_cnfg = { mode = "periodic"; simultaneousAckCQI = true; period = 40; m_ri = 8; };',
        '};',
        'cell_list = (',
        '  {',
        `    cell_id = ${cellHex};`,
        `    tac = ${tacHex};`,
        `    pci = ${config.pci};`,
        `    dl_earfcn = ${config.dlEarfcn};`,
        '    ho_active = false;',
        '    scell_list = ();',
        '    meas_cell_list = ();',
        '    meas_report_desc = ();',
        '    meas_quant_desc = { rsrq_config = 4; rsrp_config = 4; };',
        '  }',
        ');',
        'nr_cell_list = ();',
        '',
    ].join('\n');
}

export function buildSrsenbSpawnArgs(
    config: LteEnbConfig,
    paths: {
        baseConf: string;
        sibConf: string;
        rbConf: string;
        rrConf: string;
        logFile: string;
        metricsCsv: string;
        reportJson: string;
        macPcap: string;
        s1apPcap: string;
    },
): string[] {
    const budget = computeLteBandwidthBudget(config.nPrb, config.linkFormat);
    const deviceName = config.backend === 'zmq-loopback' ? 'zmq' : 'soapy';
    const deviceArgs =
        config.backend === 'zmq-loopback'
            ? `fail_on_disconnect=false,tx_port=tcp://127.0.0.1:${config.zmqTxPort},rx_port=tcp://127.0.0.1:${config.zmqRxPort},id=enb,base_srate=${Math.round(budget.sampleRateMsps * 1_000_000)}`
            : `driver=usdr,bus=${config.waveletBus}`;

    return [
        paths.baseConf,
        `--enb.enb_id=${config.enbId}`,
        `--enb.mcc=${config.mcc}`,
        `--enb.mnc=${config.mnc}`,
        `--enb.mme_addr=${config.mmeAddr}`,
        `--enb.gtp_bind_addr=${config.gtpBindAddr}`,
        `--enb.s1c_bind_addr=${config.s1cBindAddr}`,
        `--enb.n_prb=${config.nPrb}`,
        `--enb_files.sib_config=${paths.sibConf}`,
        `--enb_files.rr_config=${paths.rrConf}`,
        `--enb_files.rb_config=${paths.rbConf}`,
        `--rf.dl_earfcn=${config.dlEarfcn}`,
        `--rf.rx_gain=${config.rxGainDb}`,
        `--rf.tx_gain=${config.txGainDb}`,
        `--rf.device_name=${deviceName}`,
        `--rf.device_args=${deviceArgs}`,
        `--expert.tx_amplitude=${config.txAmplitude}`,
        '--expert.metrics_period_secs=1',
        '--expert.metrics_csv_enable=1',
        `--expert.metrics_csv_filename=${paths.metricsCsv}`,
        '--expert.report_json_enable=1',
        `--expert.report_json_filename=${paths.reportJson}`,
        `--pcap.enable=${config.pcapMacEnable ? '1' : '0'}`,
        `--pcap.filename=${paths.macPcap}`,
        `--pcap.s1ap_enable=${config.pcapS1apEnable ? '1' : '0'}`,
        `--pcap.s1ap_filename=${paths.s1apPcap}`,
        `--log.filename=${paths.logFile}`,
    ];
}
