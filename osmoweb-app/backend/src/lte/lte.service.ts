import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { execFile, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import {
    AsyncResourceSerializer,
    generateRuntimeSessionId,
    StateVersionTracker,
} from '../common/command-coordinator';
import { canonicalWaveletDeviceId } from '../common/hardware-identity';
import { assertOperatorRole } from '../common/operator-role.guard';
import type { AuthenticatedUserLike } from '../common/operator-role.guard';
import { sharedWaveletBusRegistry } from '../common/wavelet-bus-registry';
import { sharedHardwareSafetyService } from '../safety/hardware-safety.service';
import {
    buildSrsenbRrConf,
    buildSrsenbSpawnArgs,
    computeLteBandwidthBudget,
    parseSoapyUsdrFindOutput,
    parseSoapyUsdrProbeOutput,
    parseSrsenbMetricsCsv,
    parseSrsenbReportJson,
    resolveEarfcn,
    VALID_PRB_COUNTS,
} from './lte-earfcn';
import type {
    LteCellMetrics,
    LteCsvMetricsPoint,
    LteEnbConfig,
    LteEpcStatus,
    LteLogEntry,
    LtePcapArtifact,
    LteRunStatus,
    LteS1Status,
    LteStateResponse,
    LteStreamMessage,
    LteToolchainStatus,
    StartLteInput,
    UpdateLteConfigInput,
    WaveletSoapyDevice,
    WaveletUsdrTelemetry,
} from './lte.types';

const execFileAsync = promisify(execFile);

const MAX_LOG_ENTRIES = 250;
const MAX_METRICS_HISTORY = 120;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const WAVELET_BUS_RE = /^(?:usb@[0-9/]+|pci\/dev\/usdr[0-3])$/;
const ENB_ID_RE = /^0x[0-9a-fA-F]{1,5}$/;

function checkBinary(paths: string[]): string | null {
    for (const p of paths) {
        if (existsSync(p)) return p;
    }
    return null;
}

function isValidIpv4(ip: string): boolean {
    if (!IPV4_RE.test(ip)) return false;
    return ip.split('.').every((oct) => {
        const n = Number(oct);
        return Number.isInteger(n) && n >= 0 && n <= 255;
    });
}

function clamp(val: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, val));
}

function statPcap(path: string): LtePcapArtifact {
    try {
        if (existsSync(path)) {
            const st = statSync(path);
            return { available: st.size >= 24, bytes: st.size, path };
        }
    } catch {
        // ignore
    }
    return { available: false, bytes: 0, path };
}

@Injectable()
export class LteService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(LteService.name);
    private readonly runtimeDir: string;

    private srsenbBin: string | null = null;
    private srsepcBin: string | null = null;
    private srsueBin: string | null = null;
    private soapySdrUtilBin: string | null = null;
    private srsenbVersion: string | undefined;
    private activeRfPlugins: string[] = [];

    private status: LteRunStatus = 'stopped';
    private s1Status: LteS1Status = 'disconnected';
    private child: ChildProcess | undefined;
    private startedAtMs: number | null = null;
    private sessionId: string | null = null;
    private lastExitCode: number | null = null;
    private lastError: string | null = null;
    private readonly serializer = new AsyncResourceSerializer();
    private readonly stateVersions = new StateVersionTracker();
    private rfOverruns = 0;
    private rfUnderflows = 0;
    private rfLate = 0;

    private waveletDevices: WaveletSoapyDevice[] = [];
    private waveletTelemetry: WaveletUsdrTelemetry | null = null;
    private epcStatus: LteEpcStatus = {
        mmeAddr: '127.0.1.100',
        sctpPort: 36412,
        listeningLocal: false,
        srsepcRunning: false,
        sgiTunPresent: false,
    };

    private config: LteEnbConfig = {
        backend: 'soapy-usdr',
        waveletBus: '',
        linkFormat: 'CS16',
        enbId: '0x19B',
        cellId: 1,
        pci: 1,
        tac: 7,
        mcc: '001',
        mnc: '01',
        mmeAddr: '127.0.1.100',
        gtpBindAddr: '127.0.1.1',
        s1cBindAddr: '127.0.1.1',
        nPrb: 25,
        dlEarfcn: 3350, // Band 7 (2680 MHz DL / 2560 MHz UL)
        rxGainDb: 40,
        txGainDb: 0, // Conservative low default TX gain within Wavelet uSDR [-35, 21] dB range
        txAmplitude: 0.6,
        pcapMacEnable: true,
        pcapS1apEnable: true,
        zmqTxPort: 2000,
        zmqRxPort: 2001,
    };

    private cellMetrics: LteCellMetrics | null = null;
    private metricsHistory: LteCsvMetricsPoint[] = [];
    private logSeq = 0;
    private recentLogs: LteLogEntry[] = [];
    private metricsPollTimer: ReturnType<typeof setInterval> | undefined;
    private readonly listeners = new Set<(msg: LteStreamMessage) => void>();
    private readonly unregisterEstop: () => void;
    private emergencyKillDelayMs = 1500;
    private launchInProgress = false;
    private readonly estopKillEscalated = new WeakSet<ChildProcess>();

    constructor() {
        this.runtimeDir = process.env.LTE_RUNTIME_DIR || join(tmpdir(), 'osmoweb-lte-enb');
        this.probeBinariesSync();
        this.unregisterEstop = sharedHardwareSafetyService.registerEmergencyStopHandler('LteService', async (reason) => {
            await this.emergencyStopUnlocked(reason);
        });
    }

    setEmergencyKillDelayForTest(delayMs: number): void {
        if (Number.isFinite(delayMs) && delayMs >= 20) {
            this.emergencyKillDelayMs = Math.round(delayMs);
        }
    }

    async onModuleInit(): Promise<void> {
        await this.probeVersionAndPlugins();
        await this.discoverHardware();
    }

    onModuleDestroy(): void {
        this.unregisterEstop();
        this.stopMetricsPolling();
        if (this.child) {
            try {
                this.child.kill('SIGTERM');
            } catch {
                // ignore
            }
            this.child = undefined;
        }
        sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
        this.status = 'stopped';
        this.listeners.clear();
    }

    subscribe(listener: (msg: LteStreamMessage) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private broadcast(msg: LteStreamMessage): void {
        for (const listener of this.listeners) {
            try {
                listener(msg);
            } catch {
                // ignore failing listener
            }
        }
    }

    private pushLog(stream: LteLogEntry['stream'], level: LteLogEntry['level'], text: string): void {
        const clean = text.replace(/\r/g, '').trimEnd();
        if (!clean) return;
        const entry: LteLogEntry = {
            seq: ++this.logSeq,
            timestamp: new Date().toISOString(),
            stream,
            level,
            text: clean.slice(0, 600),
        };
        this.recentLogs.push(entry);
        if (this.recentLogs.length > MAX_LOG_ENTRIES) {
            this.recentLogs.shift();
        }
        this.broadcast({ type: 'LTE_LOG', entry });
    }

    private probeBinariesSync(): void {
        this.srsenbBin = checkBinary([
            ...(process.env.SRS_ENB_BIN ? [process.env.SRS_ENB_BIN] : []),
            '/usr/local/bin/srsenb',
            '/usr/bin/srsenb',
        ]);
        this.srsepcBin = checkBinary([
            ...(process.env.SRS_EPC_BIN ? [process.env.SRS_EPC_BIN] : []),
            '/usr/local/bin/srsepc',
            '/usr/bin/srsepc',
        ]);
        this.srsueBin = checkBinary([
            ...(process.env.SRS_UE_BIN ? [process.env.SRS_UE_BIN] : []),
            '/usr/local/bin/srsue',
            '/usr/bin/srsue',
        ]);
        this.soapySdrUtilBin = checkBinary([
            ...(process.env.SOAPY_SDR_UTIL_BIN ? [process.env.SOAPY_SDR_UTIL_BIN] : []),
            '/usr/bin/SoapySDRUtil',
            '/usr/local/bin/SoapySDRUtil',
        ]);
    }

    private async probeVersionAndPlugins(): Promise<void> {
        if (!this.srsenbBin) return;
        try {
            const { stdout, stderr } = await execFileAsync(this.srsenbBin, ['--version'], { timeout: 3000 });
            const combined = `${stdout}\n${stderr}`;
            const verMatch = /Version\s+([0-9.]+)/i.exec(combined);
            if (verMatch?.[1]) this.srsenbVersion = verMatch[1];
            const plugMatch = /Active RF plugins:\s*([^\r\n]+)/i.exec(combined);
            if (plugMatch?.[1]) {
                this.activeRfPlugins = plugMatch[1].trim().split(/\s+/).filter(Boolean);
            }
        } catch (err) {
            this.logger.warn(`srsenb --version probe note: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private async checkEpcStatus(): Promise<LteEpcStatus> {
        let listeningLocal = false;
        try {
            if (existsSync('/proc/net/sctp/eps')) {
                const eps = readFileSync('/proc/net/sctp/eps', 'utf8');
                // Port 36412 (S1AP) appears in decimal column 4 of /proc/net/sctp/eps
                for (const line of eps.split(/\r?\n/).slice(1)) {
                    const cols = line.trim().split(/\s+/);
                    if (cols[4] === '36412') {
                        listeningLocal = true;
                        break;
                    }
                }
            }
        } catch {
            // ignore
        }

        let srsepcRunning = false;
        try {
            await execFileAsync('pgrep', ['-x', 'srsepc'], { timeout: 1500 });
            srsepcRunning = true;
        } catch {
            srsepcRunning = false;
        }

        const sgiTunPresent = existsSync('/sys/class/net/srs_spgw_sgi');

        this.epcStatus = {
            mmeAddr: this.config.mmeAddr,
            sctpPort: 36412,
            listeningLocal,
            srsepcRunning,
            sgiTunPresent,
        };
        return this.epcStatus;
    }

    /**
     * Discovers ONLY Wavelet `driver=usdr` SoapySDR hardware (USB uSDR & PCIe xMASS)
     * plus live EPC SCTP :36412 status. Never opens USB hardware while `srsenb` is actively holding it.
     */
    async discoverHardware(): Promise<LteStateResponse> {
        return this.serializer.runExclusive(() => this.discoverHardwareUnlocked());
    }

    private async discoverHardwareUnlocked(): Promise<LteStateResponse> {
        this.probeBinariesSync();
        await this.checkEpcStatus();

        const busyHoldingUsdr =
            (this.status === 'starting' || this.status === 'running' || this.status === 'stopping') &&
            this.config.backend === 'soapy-usdr';

        if (!busyHoldingUsdr && this.soapySdrUtilBin) {
            try {
                const { stdout } = await execFileAsync(this.soapySdrUtilBin, ['--find=driver=usdr'], {
                    timeout: 5000,
                });
                this.waveletDevices = parseSoapyUsdrFindOutput(stdout);

                if (this.waveletDevices.length > 0) {
                    const selected =
                        this.waveletDevices.find((d) => d.bus === this.config.waveletBus) ?? this.waveletDevices[0]!;
                    this.config.waveletBus = selected.bus;

                    try {
                        const probeRes = await execFileAsync(
                            this.soapySdrUtilBin,
                            [`--probe=driver=usdr,bus=${selected.bus}`],
                            { timeout: 6000 },
                        );
                        this.waveletTelemetry = parseSoapyUsdrProbeOutput(
                            `${probeRes.stdout}\n${probeRes.stderr}`,
                            selected.bus,
                        );
                        if (typeof this.waveletTelemetry.boardTempC === 'number') {
                            void sharedHardwareSafetyService.reportTemperature(
                                selected.bus,
                                this.waveletTelemetry.boardTempC,
                                'SoapySDRUtil',
                            );
                        }
                    } catch (probeErr) {
                        this.logger.warn(
                            `Wavelet SoapyUSDR probe warning (${selected.bus}): ${
                                probeErr instanceof Error ? probeErr.message : String(probeErr)
                            }`,
                        );
                        this.waveletTelemetry = null;
                    }
                } else {
                    this.waveletTelemetry = null;
                }
            } catch (err) {
                this.logger.warn(
                    `SoapySDRUtil --find=driver=usdr warning: ${err instanceof Error ? err.message : String(err)}`,
                );
                this.waveletDevices = [];
                this.waveletTelemetry = null;
            }
        }

        const state = this.getState();
        this.broadcast({ type: 'LTE_STATE', state });
        return state;
    }

    private getRuntimePaths() {
        const confDir = process.env.SRS_CONFIG_DIR || '/etc/srsran';
        return {
            baseConf: join(confDir, 'enb.conf'),
            sibConf: join(confDir, 'sib.conf'),
            rbConf: join(confDir, 'rb.conf'),
            rrConf: join(this.runtimeDir, 'rr.conf'),
            logFile: join(this.runtimeDir, 'enb.log'),
            metricsCsv: join(this.runtimeDir, 'metrics.csv'),
            reportJson: join(this.runtimeDir, 'report.json'),
            macPcap: join(this.runtimeDir, 'enb_mac.pcap'),
            s1apPcap: join(this.runtimeDir, 'enb_s1ap.pcap'),
        };
    }

    private getToolchainStatus(): LteToolchainStatus {
        const paths = this.getRuntimePaths();
        const configsReady = existsSync(paths.baseConf) && existsSync(paths.sibConf) && existsSync(paths.rbConf);
        return {
            srsenb: Boolean(this.srsenbBin),
            srsepc: Boolean(this.srsepcBin),
            srsue: Boolean(this.srsueBin),
            soapySdrUtil: Boolean(this.soapySdrUtilBin),
            configsReady,
            ...(this.srsenbVersion ? { srsenbVersion: this.srsenbVersion } : {}),
            activeRfPlugins: [...this.activeRfPlugins],
        };
    }

    getState(): LteStateResponse {
        const paths = this.getRuntimePaths();
        const spawnArgs = buildSrsenbSpawnArgs(this.config, paths);
        const cmdBin = this.srsenbBin ?? 'srsenb';
        const band = resolveEarfcn(this.config.dlEarfcn);
        const bandwidthBudget = computeLteBandwidthBudget(this.config.nPrb, this.config.linkFormat);
        const isActive = this.status === 'starting' || this.status === 'running';

        const selectedDev = this.config.backend === 'soapy-usdr'
            ? (this.waveletDevices.find((d) => d.bus === this.config.waveletBus) ?? null)
            : null;
        const canonicalDeviceId = selectedDev
            ? canonicalWaveletDeviceId(selectedDev.bus, selectedDev.serial)
            : null;

        return {
            stateVersion: this.stateVersions.current,
            safetyEpoch: sharedHardwareSafetyService.getSafetyEpoch(),
            lastCommandId: this.stateVersions.lastCommandId,
            sessionId: this.sessionId,
            canonicalDeviceId,
            hardwareBacked: Boolean(selectedDev),
            status: this.status,
            s1Status: this.s1Status,
            pid: this.child?.pid ?? null,
            startedAt: this.startedAtMs ? new Date(this.startedAtMs).toISOString() : null,
            uptimeSec: this.startedAtMs && isActive ? Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)) : 0,
            lastExitCode: this.lastExitCode,
            lastError: this.lastError,
            rfRadiating: isActive && this.config.backend === 'soapy-usdr',
            rfOverruns: this.rfOverruns,
            rfUnderflows: this.rfUnderflows,
            rfLate: this.rfLate,
            toolchain: this.getToolchainStatus(),
            epc: { ...this.epcStatus, mmeAddr: this.config.mmeAddr },
            waveletDevices: this.waveletDevices.map((d) => ({ ...d })),
            waveletTelemetry: this.waveletTelemetry ? { ...this.waveletTelemetry } : null,
            config: { ...this.config },
            band,
            bandwidthBudget,
            cellMetrics: this.cellMetrics ? { ...this.cellMetrics, ues: this.cellMetrics.ues.map((u) => ({ ...u })) } : null,
            metricsHistory: this.metricsHistory.map((m) => ({ ...m })),
            recentLogs: this.recentLogs.map((l) => ({ ...l })),
            pcaps: {
                mac: statPcap(paths.macPcap),
                s1ap: statPcap(paths.s1apPcap),
            },
            commandPreview: `${cmdBin} ${spawnArgs.join(' ')}`,
            epcCommandHint: 'sudo srsepc /etc/srsran/epc.conf',
        };
    }

    updateConfig(input: UpdateLteConfigInput): LteStateResponse {
        if (this.launchInProgress || this.status === 'starting' || this.status === 'running' || this.status === 'stopping') {
            throw new ConflictException('Stop the running srsENB instance before modifying LTE configuration');
        }
        this.stateVersions.assertExpectedVersion(input.expectedVersion, '4G LTE eNodeB');

        // Stage all mutations atomically so any 400 validation error leaves active config untouched
        const next: LteEnbConfig = { ...this.config };

        if (input.backend !== undefined) {
            if (input.backend !== 'soapy-usdr' && input.backend !== 'zmq-loopback') {
                throw new BadRequestException(`Invalid LTE backend "${String(input.backend)}"`);
            }
            next.backend = input.backend;
        }

        if (input.waveletBus !== undefined) {
            const bus = String(input.waveletBus).trim();
            if (bus !== '' && !WAVELET_BUS_RE.test(bus)) {
                throw new BadRequestException(
                    `Invalid Wavelet bus "${bus}" (expected usb@<bus> or pci/dev/usdr0..3)`,
                );
            }
            next.waveletBus = bus;
        }

        if (input.linkFormat !== undefined) {
            if (input.linkFormat !== 'CS16' && input.linkFormat !== 'CS12') {
                throw new BadRequestException('linkFormat must be CS16 or CS12');
            }
            next.linkFormat = input.linkFormat;
        }

        if (input.enbId !== undefined) {
            const raw = String(input.enbId).trim();
            if (!ENB_ID_RE.test(raw)) {
                throw new BadRequestException('enbId must be a 20-bit hex literal (e.g. 0x19B)');
            }
            next.enbId = raw;
        }

        if (input.cellId !== undefined) {
            const v = Number(input.cellId);
            if (!Number.isInteger(v) || v < 1 || v > 255) {
                throw new BadRequestException('cellId must be an integer between 1 and 255');
            }
            next.cellId = v;
        }

        if (input.pci !== undefined) {
            const v = Number(input.pci);
            if (!Number.isInteger(v) || v < 0 || v > 503) {
                throw new BadRequestException('pci must be an integer between 0 and 503');
            }
            next.pci = v;
        }

        if (input.tac !== undefined) {
            const v = Number(input.tac);
            if (!Number.isInteger(v) || v < 1 || v > 65535) {
                throw new BadRequestException('tac must be an integer between 1 and 65535');
            }
            next.tac = v;
        }

        if (input.mcc !== undefined) {
            const s = String(input.mcc).trim();
            if (!/^\d{3}$/.test(s)) throw new BadRequestException('MCC must be exactly 3 numeric digits');
            next.mcc = s;
        }

        if (input.mnc !== undefined) {
            const s = String(input.mnc).trim();
            if (!/^\d{2,3}$/.test(s)) throw new BadRequestException('MNC must be 2 or 3 numeric digits');
            next.mnc = s;
        }

        if (input.mmeAddr !== undefined) {
            const ip = String(input.mmeAddr).trim();
            if (!isValidIpv4(ip)) throw new BadRequestException('mmeAddr must be a valid IPv4 address');
            next.mmeAddr = ip;
        }
        if (input.gtpBindAddr !== undefined) {
            const ip = String(input.gtpBindAddr).trim();
            if (!isValidIpv4(ip)) throw new BadRequestException('gtpBindAddr must be a valid IPv4 address');
            next.gtpBindAddr = ip;
        }
        if (input.s1cBindAddr !== undefined) {
            const ip = String(input.s1cBindAddr).trim();
            if (!isValidIpv4(ip)) throw new BadRequestException('s1cBindAddr must be a valid IPv4 address');
            next.s1cBindAddr = ip;
        }

        if (input.nPrb !== undefined) {
            const prb = Number(input.nPrb) as LteEnbConfig['nPrb'];
            if (!VALID_PRB_COUNTS.has(prb)) {
                throw new BadRequestException('nPrb must be one of 6, 15, 25, 50, 75, 100');
            }
            next.nPrb = prb;
        }

        if (input.dlEarfcn !== undefined) {
            const earfcn = Number(input.dlEarfcn);
            resolveEarfcn(earfcn); // throws 400 if unsupported or out of range
            next.dlEarfcn = earfcn;
        }

        if (input.rxGainDb !== undefined) {
            const v = Number(input.rxGainDb);
            if (!Number.isFinite(v)) throw new BadRequestException('rxGainDb must be a finite number');
            next.rxGainDb = Math.round(clamp(v, 5, 97));
        }

        if (input.txGainDb !== undefined) {
            const v = Number(input.txGainDb);
            if (!Number.isFinite(v)) throw new BadRequestException('txGainDb must be a finite number');
            next.txGainDb = Math.round(clamp(v, -35, 21));
        }

        if (input.txAmplitude !== undefined) {
            const v = Number(input.txAmplitude);
            if (!Number.isFinite(v) || v < 0.1 || v > 1.0) {
                throw new BadRequestException('txAmplitude must be between 0.1 and 1.0');
            }
            next.txAmplitude = Math.round(v * 100) / 100;
        }

        if (typeof input.pcapMacEnable === 'boolean') next.pcapMacEnable = input.pcapMacEnable;
        if (typeof input.pcapS1apEnable === 'boolean') next.pcapS1apEnable = input.pcapS1apEnable;

        if (input.zmqTxPort !== undefined) {
            const p = Number(input.zmqTxPort);
            if (!Number.isInteger(p) || p < 2000 || p > 29999) {
                throw new BadRequestException('zmqTxPort must be an integer between 2000 and 29999');
            }
            next.zmqTxPort = p;
        }
        if (input.zmqRxPort !== undefined) {
            const p = Number(input.zmqRxPort);
            if (!Number.isInteger(p) || p < 2000 || p > 29999) {
                throw new BadRequestException('zmqRxPort must be an integer between 2000 and 29999');
            }
            next.zmqRxPort = p;
        }
        if (next.zmqTxPort === next.zmqRxPort) {
            throw new BadRequestException('zmqTxPort and zmqRxPort must be distinct ports');
        }

        this.config = next;
        this.stateVersions.bump(input.commandId);
        const state = this.getState();
        this.broadcast({ type: 'LTE_STATE', state });
        return state;
    }

    async start(input?: StartLteInput, actor?: AuthenticatedUserLike): Promise<LteStateResponse> {
        return this.serializer.runExclusive(() => this.startUnlocked(input, actor));
    }

    private async startUnlocked(input?: StartLteInput, actor?: AuthenticatedUserLike): Promise<LteStateResponse> {
        const startEpoch = sharedHardwareSafetyService.getSafetyEpoch();
        if (this.status === 'starting' || this.status === 'running' || this.status === 'stopping') {
            throw new ConflictException('srsENB is already active');
        }
        if (sharedHardwareSafetyService.isLatched()) {
            throw new BadRequestException('Hardware E-STOP or thermal latch active: clear latch before starting srsENB.');
        }

        // Snapshot config inside the serialized launch operation and block concurrent updateConfig()
        // so authorization, containment interlock, bus claim, and spawn args evaluate identical config.
        this.launchInProgress = true;
        const launchConfig: LteEnbConfig = { ...this.config };
        try {
            if (launchConfig.backend === 'soapy-usdr') {
                assertOperatorRole(actor, 'start physical 4G LTE RF transmission (soapy-usdr)');
            }

            // HARD RF CONTAINMENT INTERLOCK FOR PHYSICAL WAVELET HARDWARE (checked fail-fast before binary/config probes)
            if (launchConfig.backend === 'soapy-usdr' && !input?.rfContainmentConfirmed) {
                throw new BadRequestException(
                    'RF safety interlock blocked: rfContainmentConfirmed=true is required before radiating LTE on physical Wavelet uSDR/xMASS hardware.',
                );
            }

            this.probeBinariesSync();
            if (!this.srsenbBin) {
                throw new BadRequestException('srsenb binary not found (/usr/local/bin/srsenb)');
            }
            const paths = this.getRuntimePaths();
            if (!existsSync(paths.baseConf) || !existsSync(paths.sibConf) || !existsSync(paths.rbConf)) {
                throw new BadRequestException(`Missing srsRAN base configs under ${process.env.SRS_CONFIG_DIR || '/etc/srsran'}/{enb,sib,rb}.conf`);
            }

            if (launchConfig.backend === 'soapy-usdr') {
                if (!launchConfig.waveletBus) {
                    await this.discoverHardwareUnlocked();
                    launchConfig.waveletBus = this.config.waveletBus;
                }
                if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
                    throw new ConflictException('srsENB start aborted because Hardware E-STOP fired during setup.');
                }
                const detected = this.waveletDevices.some((d) => d.bus === launchConfig.waveletBus);
                if (!launchConfig.waveletBus || !detected) {
                    throw new BadRequestException(
                        'No Wavelet driver=usdr hardware detected by SoapySDR. Attach Wavelet uSDR/xMASS and click Re-scan, or switch to Zero-RF ZMQ Loopback.',
                    );
                }
                const claim = sharedWaveletBusRegistry.claim(launchConfig.waveletBus, '4G LTE srsENB');
                if (!claim.ok) {
                    throw new ConflictException(
                        `Wavelet device ${launchConfig.waveletBus} is currently held by ${claim.holder}. Stop it before starting 4G LTE srsENB on the same bus.`,
                    );
                }
            }

            await this.checkEpcStatus();
            if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
                sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
                throw new ConflictException('srsENB start aborted because Hardware E-STOP fired during EPC check.');
            }
            mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });

            // Reset stale per-session telemetry artifacts cleanly
            for (const f of [paths.metricsCsv, paths.reportJson, paths.macPcap, paths.s1apPcap, paths.logFile]) {
                try {
                    if (existsSync(f)) unlinkSync(f);
                } catch {
                    // ignore
                }
            }
            writeFileSync(paths.rrConf, buildSrsenbRrConf(launchConfig), { encoding: 'utf8', mode: 0o600 });

            const args = buildSrsenbSpawnArgs(launchConfig, paths);
            try {
                sharedHardwareSafetyService.auditSrsenbSpawn(args, launchConfig.backend);
            } catch (err) {
                sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
                throw err;
            }
            if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
                sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
                throw new ConflictException('srsENB start aborted because Hardware E-STOP fired before spawn.');
            }

            this.status = 'starting';
            this.s1Status = 'connecting';
            this.startedAtMs = Date.now();
            this.sessionId = generateRuntimeSessionId('lte');
            this.lastExitCode = null;
            this.lastError = null;
            this.rfOverruns = 0;
            this.rfUnderflows = 0;
            this.rfLate = 0;
            this.cellMetrics = null;
            this.metricsHistory = [];
            this.recentLogs = [];

            const band = resolveEarfcn(launchConfig.dlEarfcn);
            this.pushLog(
                'system',
                'info',
                `Launching srsENB (${launchConfig.backend === 'zmq-loopback' ? 'Zero-RF ZMQ Loopback' : `Wavelet USDR ${launchConfig.waveletBus}`}) · ${band.bandName} DL ${band.dlFreqMhz} MHz / UL ${band.ulFreqMhz} MHz · ${launchConfig.nPrb} PRB`,
            );

            const proc = spawn(this.srsenbBin, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                cwd: this.runtimeDir,
            });
            this.child = proc;

            // Post-spawn E-STOP epoch re-verification
            if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
                try { proc.kill('SIGKILL'); } catch { /* ignore */ }
                this.child = undefined;
                this.sessionId = null;
                this.status = 'stopped';
                this.s1Status = 'disconnected';
                sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
                this.stateVersions.bump();
                throw new ConflictException('srsENB killed immediately because Hardware E-STOP fired mid-spawn.');
            }

            const handleChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
                const text = chunk.toString('utf8');
                for (const rawLine of text.split(/\r?\n/)) {
                    const line = rawLine.trim();
                    if (!line) continue;

                    // Track real RF late/underflow/overflow tokens emitted by srsENB (e.g., "LLL", "UU", "O")
                    if (/^[LUO]+$/.test(line)) {
                        for (const ch of line) {
                            if (ch === 'L') this.rfLate++;
                            else if (ch === 'U') this.rfUnderflows++;
                            else if (ch === 'O') this.rfOverruns++;
                        }
                        continue;
                    }

                    let level: LteLogEntry['level'] = 'info';
                    if (/error|failed|exception|fatal|unable/i.test(line)) level = 'error';
                    else if (/warn|refused|skipping/i.test(line)) level = 'warn';

                    if (/==== eNodeB started ===/i.test(line)) {
                        this.status = 'running';
                    }
                    if (/S1 Setup (?:Response|complete)|Connected to MME/i.test(line)) {
                        this.s1Status = 'connected';
                    } else if (/Failed to initiate S1 connection|S1 connection.*refused|MME.*disconnected/i.test(line)) {
                        this.s1Status = 'connecting';
                    }

                    this.pushLog(stream, level, line);
                }
            };

            proc.stdout?.on('data', (chunk: Buffer) => handleChunk('stdout', chunk));
            proc.stderr?.on('data', (chunk: Buffer) => handleChunk('stderr', chunk));

            proc.on('error', (err: Error) => {
                if (this.child !== proc) return;
                const stillAlive = proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null;
                this.lastError = err.message;
                if (stillAlive) {
                    // Signal-delivery / IPC error on a live child (e.g. EPERM): retain handle,
                    // bus claim, and active/stopping status until actual OS exit is observed.
                    this.stateVersions.bump();
                    this.pushLog('system', 'error', `srsenb runtime error (process still active): ${err.message}`);
                    this.broadcast({ type: 'LTE_STATE', state: this.getState() });
                    return;
                }
                this.child = undefined;
                this.sessionId = null;
                sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
                this.stopMetricsPolling();
                this.status = 'error';
                this.s1Status = 'disconnected';
                this.stateVersions.bump();
                this.pushLog('system', 'error', `srsenb spawn error: ${err.message}`);
                this.broadcast({ type: 'LTE_STATE', state: this.getState() });
            });

            proc.on('exit', (code, signal) => {
                if (this.child !== proc) return;
                const wasStopping = this.status === 'stopping';
                this.child = undefined;
                this.sessionId = null;
                sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
                this.stopMetricsPolling();
                this.readLiveMetricsFiles(); // final flush of CSV/JSON/PCAP sizes
                this.lastExitCode = code;
                this.s1Status = 'disconnected';
                if (wasStopping || code === 0 || signal === 'SIGINT' || signal === 'SIGTERM') {
                    this.status = 'stopped';
                } else {
                    this.status = 'error';
                    this.lastError = `srsenb exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
                }
                this.stateVersions.bump();
                this.pushLog(
                    'system',
                    this.status === 'error' ? 'error' : 'info',
                    `srsENB exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
                );
                this.broadcast({ type: 'LTE_STATE', state: this.getState() });
            });

            this.startMetricsPolling();
            this.stateVersions.bump();
            const state = this.getState();
            this.broadcast({ type: 'LTE_STATE', state });
            return state;
        } finally {
            this.launchInProgress = false;
        }
    }

    async stop(): Promise<LteStateResponse> {
        return this.serializer.runExclusive(() => this.stopUnlocked());
    }

    /**
     * Fast out-of-band emergency stop ladder for Hardware E-STOP / Thermal Cutoff:
     * sends SIGTERM immediately and escalates to SIGKILL within `emergencyKillDelayMs`
     * (default 1500 ms, strictly inside HardwareSafetyService's 4000 ms deadline).
     * Never resolves, clears `this.child`, or releases bus claims until actual OS
     * process exit is observed; HardwareSafetyService's response timeout bounds the
     * HTTP E-STOP reply while retaining the teardown lock until exit confirms.
     */
    private async emergencyStopUnlocked(reason: string): Promise<void> {
        this.pushLog('system', 'error', `Emergency stop triggered: ${reason}`);
        const proc = this.child;
        if (!proc) {
            sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
            this.status = 'stopped';
            this.sessionId = null;
            this.s1Status = 'disconnected';
            this.stopMetricsPolling();
            this.stateVersions.bump();
            this.broadcast({ type: 'LTE_STATE', state: this.getState() });
            return;
        }

        const alreadyEscalated = this.estopKillEscalated.has(proc);
        this.status = 'stopping';
        this.stateVersions.bump();
        this.pushLog(
            'system',
            'error',
            alreadyEscalated
                ? 'E-STOP retry: re-sending SIGKILL to unexited srsENB (retaining teardown lock until exit)...'
                : `E-STOP: sending immediate SIGTERM to srsENB (SIGKILL fallback in ${this.emergencyKillDelayMs}ms)...`,
        );
        this.broadcast({ type: 'LTE_STATE', state: this.getState() });

        await new Promise<void>((resolve) => {
            let settled = false;
            let killTimer: ReturnType<typeof setTimeout> | undefined;
            const onError = (err: Error) => {
                const absent = proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null;
                if (absent) {
                    done();
                    return;
                }
                // Signal-delivery error (e.g. EPERM) on a live child: keep teardown pending
                // and allow SIGKILL escalation / retries to proceed.
                this.pushLog('system', 'error', `E-STOP: srsENB emitted runtime error while still alive: ${err.message}`);
            };
            const done = () => {
                if (settled) return;
                settled = true;
                if (killTimer) clearTimeout(killTimer);
                proc.off('exit', done);
                proc.off('error', onError);
                resolve();
            };

            if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) {
                done();
                return;
            }

            proc.once('exit', done);
            proc.on('error', onError);

            const sendSignal = (sig: NodeJS.Signals): void => {
                try {
                    proc.kill(sig);
                } catch (err) {
                    const code = (err as NodeJS.ErrnoException | null)?.code;
                    if (code === 'ESRCH') {
                        done();
                    } else {
                        this.pushLog(
                            'system',
                            'error',
                            `E-STOP: failed to deliver ${sig} to srsENB (${err instanceof Error ? err.message : String(err)})`,
                        );
                    }
                }
            };

            if (alreadyEscalated) {
                sendSignal('SIGKILL');
                return;
            }

            sendSignal('SIGTERM');
            if (settled) return;

            killTimer = setTimeout(() => {
                if (settled) return;
                if (proc.exitCode !== null || proc.signalCode !== null) {
                    done();
                    return;
                }
                this.estopKillEscalated.add(proc);
                this.pushLog(
                    'system',
                    'error',
                    'E-STOP: srsENB ignored SIGTERM — sending SIGKILL (retaining teardown lock until process exit is confirmed)',
                );
                sendSignal('SIGKILL');
                // Intentionally keep handler pending until actual OS exit is observed.
            }, this.emergencyKillDelayMs);
        });

        if (this.child === proc) {
            this.child = undefined;
        }
        sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
        this.stopMetricsPolling();
        this.status = 'stopped';
        this.sessionId = null;
        this.s1Status = 'disconnected';
        this.readLiveMetricsFiles();
        this.stateVersions.bump();
        this.broadcast({ type: 'LTE_STATE', state: this.getState() });
    }

    private async stopUnlocked(): Promise<LteStateResponse> {
        const proc = this.child;
        if (!proc) {
            sharedWaveletBusRegistry.releaseAllForOwner('4G LTE srsENB');
            this.status = 'stopped';
            this.sessionId = null;
            this.s1Status = 'disconnected';
            this.stopMetricsPolling();
            this.stateVersions.bump();
            return this.getState();
        }

        this.status = 'stopping';
        this.stateVersions.bump();
        this.pushLog('system', 'info', 'Sending SIGINT to srsENB (flushing MAC/S1AP PCAPs)...');
        this.broadcast({ type: 'LTE_STATE', state: this.getState() });

        await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(termTimer);
                clearTimeout(killTimer);
                resolve();
            };

            proc.once('exit', done);
            try {
                proc.kill('SIGINT');
            } catch {
                done();
                return;
            }

            const termTimer = setTimeout(() => {
                if (!settled) {
                    try {
                        proc.kill('SIGTERM');
                    } catch {
                        // ignore
                    }
                }
            }, 5500);

            const killTimer = setTimeout(() => {
                if (!settled) {
                    try {
                        proc.kill('SIGKILL');
                    } catch {
                        // ignore
                    }
                    done();
                }
            }, 8000);
        });

        this.sessionId = null;
        this.readLiveMetricsFiles();
        this.stateVersions.bump();
        const state = this.getState();
        this.broadcast({ type: 'LTE_STATE', state });
        return state;
    }

    private startMetricsPolling(): void {
        this.stopMetricsPolling();
        this.metricsPollTimer = setInterval(() => {
            this.readLiveMetricsFiles();
            void this.checkEpcStatus();
            this.broadcast({ type: 'LTE_STATE', state: this.getState() });
        }, 1000);
    }

    private stopMetricsPolling(): void {
        if (this.metricsPollTimer !== undefined) {
            clearInterval(this.metricsPollTimer);
            this.metricsPollTimer = undefined;
        }
    }

    private readLiveMetricsFiles(): void {
        const paths = this.getRuntimePaths();
        try {
            if (existsSync(paths.metricsCsv)) {
                const csvRaw = readFileSync(paths.metricsCsv, 'utf8');
                const parsed = parseSrsenbMetricsCsv(csvRaw);
                if (parsed.length > 0) {
                    this.metricsHistory = parsed.slice(-MAX_METRICS_HISTORY);
                }
            }
        } catch {
            // ignore transient read error while file is being written
        }

        try {
            if (existsSync(paths.reportJson)) {
                const st = statSync(paths.reportJson);
                // Read at most the tail 256 KB so long runs stay O(1) memory
                const raw = readFileSync(paths.reportJson, 'utf8');
                const tail = st.size > 262_144 ? raw.slice(-262_144) : raw;
                const latest = parseSrsenbReportJson(tail);
                if (latest) {
                    this.cellMetrics = latest;
                }
            }
        } catch {
            // ignore transient read error
        }
    }

    readPcap(kind: 'mac' | 's1ap'): { buffer: Buffer; filename: string } {
        const paths = this.getRuntimePaths();
        const target = kind === 's1ap' ? paths.s1apPcap : paths.macPcap;
        if (!existsSync(target)) {
            throw new NotFoundException(`No LTE ${kind.toUpperCase()} PCAP captured yet`);
        }
        const buf = readFileSync(target);
        if (buf.length < 24) {
            throw new NotFoundException(`LTE ${kind.toUpperCase()} PCAP is not ready yet`);
        }
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        return {
            buffer: buf,
            filename: `osmoweb-lte-${kind}-${ts}.pcap`,
        };
    }
}
