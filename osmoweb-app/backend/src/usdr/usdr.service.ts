import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { execFile, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { resolve } from 'path';
import { promisify } from 'util';
import {
    AsyncResourceSerializer,
    generateRuntimeSessionId,
    StateVersionTracker,
} from '../common/command-coordinator';
import {
    canonicalWaveletDeviceId,
    sanitizeAcquisitionTimestampMs,
} from '../common/hardware-identity';
import { sharedWaveletBusRegistry } from '../common/wavelet-bus-registry';
import { sharedHardwareSafetyService } from '../safety/hardware-safety.service';
import { parseSoapyUsdrFindOutput, parseSoapyUsdrProbeOutput } from '../lte/lte-earfcn';
import type { WaveletSoapyDevice, WaveletUsdrTelemetry } from '../lte/lte.types';
import { LteService } from '../lte/lte.service';
import type {
    UpdateUsdrConfigInput,
    UsdrClockSource,
    UsdrLinkFormat,
    UsdrLiveSensors,
    UsdrPassiveConfig,
    UsdrRxAntenna,
    UsdrRxStatus,
    UsdrSpectrumWireFrame,
    UsdrStateResponse,
    UsdrStreamMessage,
} from './usdr.types';

const execFileAsync = promisify(execFile);

const WAVELET_BUS_RE = /^(?:usb@[0-9/]+|pci\/dev\/usdr[0-3])$/;
const VALID_ANTENNAS = new Set<UsdrRxAntenna>(['AUTO', 'LNAH', 'LNAL', 'LNAW']);
const VALID_CLOCKS = new Set<UsdrClockSource>(['internal', 'external']);
const VALID_FORMATS = new Set<UsdrLinkFormat>(['CS16', 'CS12']);

function clamp(val: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, val));
}

function checkBinary(paths: string[]): string | null {
    for (const p of paths) {
        if (existsSync(p)) return p;
    }
    return null;
}

@Injectable()
export class UsdrService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(UsdrService.name);
    private readonly workerScriptPath: string;

    private soapySdrUtilBin: string | null = null;
    private python3Bin: string | null = null;
    private pythonSoapyReady = false;

    private status: UsdrRxStatus = 'stopped';
    private child: ChildProcess | undefined;
    private mtu: number | null = null;
    private startedAtMs: number | null = null;
    private sessionId: string | null = null;
    private frameSeq = 0;
    private lastError: string | null = null;
    private readonly serializer = new AsyncResourceSerializer();
    private readonly stateVersions = new StateVersionTracker();

    private devices: WaveletSoapyDevice[] = [];
    private probeTelemetry: WaveletUsdrTelemetry | null = null;
    private liveSensors: UsdrLiveSensors | null = null;
    private lastFrameSummary: UsdrStateResponse['lastFrameSummary'] = null;
    private readbackMismatch: string | null = null;
    private readonly unregisterEstop: () => void;
    private emergencyKillDelayMs = 1000;
    private readonly estopKillEscalated = new WeakSet<ChildProcess>();

    private config: UsdrPassiveConfig = {
        bus: '',
        centerFreqHz: 100_100_000, // 100.1 MHz FM broadcast default — instant visible live RF at zero TX
        sampleRateHz: 2_000_000,
        bandwidthHz: 2_000_000,
        lnaDb: 6,
        vga1Db: 20,
        vga2Db: 15,
        rxAntenna: 'AUTO',
        clockSource: 'internal',
        linkFormat: 'CS16',
        dcRemoval: true,
    };

    private readonly listeners = new Set<(msg: UsdrStreamMessage) => void>();

    constructor(private readonly lteService: LteService) {
        // Resolve worker script relative to compiled dist/usdr -> backend/scripts/usdr_passive_rx.py
        this.workerScriptPath = resolve(__dirname, '..', '..', 'scripts', 'usdr_passive_rx.py');
        this.soapySdrUtilBin = checkBinary([
            ...(process.env.SOAPY_SDR_UTIL_BIN ? [process.env.SOAPY_SDR_UTIL_BIN] : []),
            '/usr/bin/SoapySDRUtil',
            '/usr/local/bin/SoapySDRUtil',
        ]);
        this.python3Bin = checkBinary([
            ...(process.env.USDR_PYTHON_BIN ? [process.env.USDR_PYTHON_BIN] : []),
            '/usr/bin/python3',
            '/usr/local/bin/python3',
        ]);
        this.unregisterEstop = sharedHardwareSafetyService.registerEmergencyStopHandler('UsdrService', async () => {
            await this.emergencyStopRxUnlocked();
        });
    }

    setEmergencyKillDelayForTest(delayMs: number): void {
        if (Number.isFinite(delayMs) && delayMs >= 20) {
            this.emergencyKillDelayMs = Math.round(delayMs);
        }
    }

    async onModuleInit(): Promise<void> {
        await this.checkPythonSoapyReady();
        // Reuse LteService's initial Wavelet discovery if available to avoid duplicate cold USB probe at boot
        const lteState = this.lteService.getState();
        if (lteState.waveletDevices.length > 0) {
            this.devices = lteState.waveletDevices.map((d) => ({ ...d }));
            this.probeTelemetry = lteState.waveletTelemetry ? { ...lteState.waveletTelemetry } : null;
            this.config.bus = this.devices[0]!.bus;
        } else {
            await this.discoverHardware();
        }
    }

    onModuleDestroy(): void {
        this.unregisterEstop();
        if (this.child) {
            try {
                this.child.kill('SIGTERM');
            } catch {
                // ignore
            }
            this.child = undefined;
        }
        sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
        this.status = 'stopped';
        this.listeners.clear();
    }

    subscribe(listener: (msg: UsdrStreamMessage) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private broadcast(msg: UsdrStreamMessage): void {
        for (const listener of this.listeners) {
            try {
                listener(msg);
            } catch {
                // ignore failing listener
            }
        }
    }

    private async checkPythonSoapyReady(): Promise<void> {
        if (!this.python3Bin || !existsSync(this.workerScriptPath)) {
            this.pythonSoapyReady = false;
            return;
        }
        try {
            await execFileAsync(this.python3Bin, ['-c', 'import SoapySDR, numpy'], { timeout: 3000 });
            this.pythonSoapyReady = true;
        } catch {
            this.pythonSoapyReady = false;
        }
    }

    async discoverHardware(): Promise<UsdrStateResponse> {
        return this.serializer.runExclusive(() => this.discoverHardwareUnlocked());
    }

    private async discoverHardwareUnlocked(): Promise<UsdrStateResponse> {
        await this.checkPythonSoapyReady();

        const busy = this.status === 'starting' || this.status === 'streaming' || this.status === 'stopping';
        if (!busy && this.soapySdrUtilBin) {
            try {
                const { stdout } = await execFileAsync(this.soapySdrUtilBin, ['--find=driver=usdr'], { timeout: 5000 });
                this.devices = parseSoapyUsdrFindOutput(stdout);
                if (this.devices.length > 0) {
                    const chosen = this.devices.find((d) => d.bus === this.config.bus) ?? this.devices[0]!;
                    this.config.bus = chosen.bus;
                    try {
                        const probe = await execFileAsync(
                            this.soapySdrUtilBin,
                            [`--probe=driver=usdr,bus=${chosen.bus}`],
                            { timeout: 6000 },
                        );
                        this.probeTelemetry = parseSoapyUsdrProbeOutput(`${probe.stdout}\n${probe.stderr}`, chosen.bus);
                    } catch {
                        this.probeTelemetry = null;
                    }
                } else {
                    this.probeTelemetry = null;
                }
            } catch (err) {
                this.logger.warn(`Wavelet uSDR discover warning: ${err instanceof Error ? err.message : String(err)}`);
                this.devices = [];
                this.probeTelemetry = null;
            }
        }

        this.stateVersions.bump();
        const state = this.getState();
        this.broadcast({ type: 'USDR_STATE', state });
        return state;
    }

    private getCanonicalDeviceId(): string | null {
        const activeDev = this.devices.find((d) => d.bus === this.config.bus) ?? null;
        if (!activeDev) return null;
        return canonicalWaveletDeviceId(activeDev.bus, activeDev.serial);
    }

    getState(): UsdrStateResponse {
        const bytesPerSample = this.config.linkFormat === 'CS12' ? 3 : 4;
        const rxLinkMBps = Math.round(((this.config.sampleRateHz * bytesPerSample) / 1_000_000) * 10) / 10;
        const isActive = this.status === 'starting' || this.status === 'streaming';
        const isPcie = this.config.bus.startsWith('pci/') ||
            this.devices.some((d) => d.bus === this.config.bus && d.transport === 'pcie');
        return {
            stateVersion: this.stateVersions.current,
            safetyEpoch: sharedHardwareSafetyService.getSafetyEpoch(),
            lastCommandId: this.stateVersions.lastCommandId,
            sessionId: this.sessionId,
            canonicalDeviceId: this.getCanonicalDeviceId(),
            status: this.status,
            txCapable: false,
            pid: this.child?.pid ?? null,
            mtu: this.mtu,
            startedAt: this.startedAtMs ? new Date(this.startedAtMs).toISOString() : null,
            uptimeSec: this.startedAtMs && isActive ? Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)) : 0,
            lastError: this.lastError,
            pythonSoapyReady: this.pythonSoapyReady,
            devices: this.devices.map((d) => ({ ...d })),
            probeTelemetry: this.probeTelemetry ? { ...this.probeTelemetry } : null,
            liveSensors: this.liveSensors ? { ...this.liveSensors } : null,
            lastFrameSummary: this.lastFrameSummary ? { ...this.lastFrameSummary } : null,
            config: { ...this.config },
            totalRxGainDb: this.config.lnaDb + this.config.vga1Db + this.config.vga2Db,
            rxLinkMBps,
            usb2Safe: isPcie ? rxLinkMBps <= 1750 : rxLinkMBps <= 36,
            readbackMismatch: this.readbackMismatch,
        };
    }

    async updateConfig(input: UpdateUsdrConfigInput): Promise<UsdrStateResponse> {
        return this.serializer.runExclusive(() => this.updateConfigUnlocked(input));
    }

    private async updateConfigUnlocked(input: UpdateUsdrConfigInput): Promise<UsdrStateResponse> {
        this.stateVersions.assertExpectedVersion(input.expectedVersion, 'uSDR passive RX');
        const startEpoch = sharedHardwareSafetyService.getSafetyEpoch();
        const next: UsdrPassiveConfig = { ...this.config };
        let needsStreamRestart = false;
        const livePatch: Record<string, unknown> = {};

        if (input.bus !== undefined) {
            const bus = String(input.bus).trim();
            if (bus !== '' && !WAVELET_BUS_RE.test(bus)) {
                throw new BadRequestException(`Invalid Wavelet bus "${bus}" (expected usb@<bus> or pci/dev/usdr0..3)`);
            }
            if (bus !== next.bus) needsStreamRestart = true;
            next.bus = bus;
        }

        if (input.centerFreqHz !== undefined) {
            const f = Number(input.centerFreqHz);
            if (!Number.isFinite(f) || f < 100_000 || f > 3_800_000_000) {
                throw new BadRequestException('centerFreqHz must be within Wavelet uSDR range (0.1 MHz – 3.8 GHz)');
            }
            next.centerFreqHz = Math.round(f);
            livePatch.freq = next.centerFreqHz;
        }

        if (input.sampleRateHz !== undefined) {
            const r = Number(input.sampleRateHz);
            if (!Number.isFinite(r) || r < 1_000_000 || r > 40_000_000) {
                throw new BadRequestException('sampleRateHz must be between 1 MSps and 40 MSps');
            }
            const rounded = Math.round(r);
            if (rounded !== next.sampleRateHz) needsStreamRestart = true;
            next.sampleRateHz = rounded;
        }

        if (input.bandwidthHz !== undefined) {
            const bw = Number(input.bandwidthHz);
            if (!Number.isFinite(bw) || bw < 500_000 || bw > 40_000_000) {
                throw new BadRequestException('bandwidthHz must be between 0.5 MHz and 40 MHz');
            }
            next.bandwidthHz = Math.round(bw);
            livePatch.bw = next.bandwidthHz;
        }

        const parseClamped = (raw: unknown, label: string, min: number, max: number): number => {
            const n = Number(raw);
            if (!Number.isFinite(n)) throw new BadRequestException(`${label} must be a finite number`);
            return Math.round(clamp(n, min, max));
        };

        if (input.lnaDb !== undefined) {
            next.lnaDb = parseClamped(input.lnaDb, 'lnaDb', 0, 6);
            livePatch.lna = next.lnaDb;
        }
        if (input.vga1Db !== undefined) {
            next.vga1Db = parseClamped(input.vga1Db, 'vga1Db', 5, 31);
            livePatch.vga1 = next.vga1Db;
        }
        if (input.vga2Db !== undefined) {
            next.vga2Db = parseClamped(input.vga2Db, 'vga2Db', 0, 60);
            livePatch.vga2 = next.vga2Db;
        }

        if (input.rxAntenna !== undefined) {
            if (!VALID_ANTENNAS.has(input.rxAntenna)) {
                throw new BadRequestException('rxAntenna must be AUTO, LNAH, LNAL, or LNAW');
            }
            next.rxAntenna = input.rxAntenna;
            livePatch.antenna = next.rxAntenna;
        }

        if (input.clockSource !== undefined) {
            if (!VALID_CLOCKS.has(input.clockSource)) {
                throw new BadRequestException('clockSource must be internal or external');
            }
            next.clockSource = input.clockSource;
            livePatch.clock = next.clockSource;
        }

        if (input.linkFormat !== undefined) {
            if (!VALID_FORMATS.has(input.linkFormat)) {
                throw new BadRequestException('linkFormat must be CS16 or CS12');
            }
            if (input.linkFormat !== next.linkFormat) needsStreamRestart = true;
            next.linkFormat = input.linkFormat;
        }

        if (typeof input.dcRemoval === 'boolean') {
            next.dcRemoval = input.dcRemoval;
            livePatch.dcRemoval = next.dcRemoval;
        }

        this.config = next;
        this.stateVersions.bump(input.commandId);

        const isActive = this.status === 'starting' || this.status === 'streaming';
        if (isActive) {
            if (needsStreamRestart) {
                await this.stopRxUnlocked();
                if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
                    return this.getState();
                }
                return this.startRxUnlocked();
            }
            if (Object.keys(livePatch).length > 0 && this.child?.stdin?.writable) {
                try {
                    this.child.stdin.write(`${JSON.stringify({ cmd: 'retune', patch: livePatch })}\n`);
                } catch {
                    // ignore pipe write error
                }
            }
        }

        const state = this.getState();
        this.broadcast({ type: 'USDR_STATE', state });
        return state;
    }

    async startRx(): Promise<UsdrStateResponse> {
        return this.serializer.runExclusive(() => this.startRxUnlocked());
    }

    private async startRxUnlocked(): Promise<UsdrStateResponse> {
        const startEpoch = sharedHardwareSafetyService.getSafetyEpoch();
        if (this.status === 'starting' || this.status === 'streaming' || this.status === 'stopping') {
            throw new ConflictException('Wavelet uSDR passive RX stream is already active');
        }
        if (sharedHardwareSafetyService.isLatched()) {
            throw new BadRequestException('Hardware E-STOP latched: clear E-STOP before starting passive RX.');
        }
        if (!this.python3Bin || !this.pythonSoapyReady) {
            await this.checkPythonSoapyReady();
            if (!this.python3Bin || !this.pythonSoapyReady) {
                throw new BadRequestException('Python3 SoapySDR + numpy runtime not available on host');
            }
        }

        if (!this.config.bus || this.devices.length === 0) {
            await this.discoverHardwareUnlocked();
        }
        if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
            throw new ConflictException('Passive RX start aborted because Hardware E-STOP fired during setup.');
        }
        if (!this.config.bus || !this.devices.some((d) => d.bus === this.config.bus)) {
            throw new BadRequestException(
                'No Wavelet driver=usdr hardware detected by SoapySDR. Connect Wavelet uSDR/xMASS and click Re-scan.',
            );
        }

        // Prevent hardware contention with running 4G LTE srsENB or xMASS PCIe on the same Wavelet bus
        const lte = this.lteService.getState();
        if (
            (lte.status === 'starting' || lte.status === 'running') &&
            lte.config.backend === 'soapy-usdr' &&
            lte.config.waveletBus === this.config.bus
        ) {
            throw new ConflictException(
                `Wavelet device ${this.config.bus} is currently held by 4G LTE srsENB. Stop srsENB first.`,
            );
        }
        const claim = sharedWaveletBusRegistry.claim(this.config.bus, 'Passive RX Analyzer (uSDR)');
        if (!claim.ok) {
            throw new ConflictException(
                `Wavelet device ${this.config.bus} is currently held by ${claim.holder}. Stop it first.`,
            );
        }

        const args = [
            this.workerScriptPath,
            '--bus', this.config.bus,
            '--freq', String(this.config.centerFreqHz),
            '--rate', String(this.config.sampleRateHz),
            '--bw', String(this.config.bandwidthHz),
            '--lna', String(this.config.lnaDb),
            '--vga1', String(this.config.vga1Db),
            '--vga2', String(this.config.vga2Db),
            '--antenna', this.config.rxAntenna,
            '--clock', this.config.clockSource,
            '--format', this.config.linkFormat,
            '--dc-removal', this.config.dcRemoval ? '1' : '0',
            '--fps', '14',
        ];
        try {
            sharedHardwareSafetyService.auditPassiveRxSpawn(args);
        } catch (err) {
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            this.status = 'stopped';
            throw err;
        }
        if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            this.status = 'stopped';
            throw new ConflictException('Passive RX start aborted because Hardware E-STOP fired before spawn.');
        }

        this.status = 'starting';
        this.startedAtMs = Date.now();
        this.sessionId = generateRuntimeSessionId('usdr');
        this.frameSeq = 0;
        this.mtu = null;
        this.lastError = null;
        this.liveSensors = null;
        this.lastFrameSummary = null;
        this.readbackMismatch = null;
        const activeSessionId = this.sessionId;
        const activeBus = this.config.bus;
        const activeCanonicalId = this.getCanonicalDeviceId();

        const proc = spawn(this.python3Bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = proc;

        // Post-spawn E-STOP epoch re-verification
        if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            this.child = undefined;
            this.sessionId = null;
            this.status = 'stopped';
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            this.stateVersions.bump();
            throw new ConflictException('Passive RX worker killed immediately because Hardware E-STOP fired mid-spawn.');
        }

        let stdoutAccum = '';
        proc.stdout?.on('data', (chunk: Buffer) => {
            stdoutAccum += chunk.toString('utf8');
            const lines = stdoutAccum.split('\n');
            stdoutAccum = lines.pop() ?? '';
            for (const raw of lines) {
                const line = raw.trim();
                if (!line) continue;
                try {
                    const msg = JSON.parse(line) as Record<string, unknown>;
                    if (msg.type === 'READY') {
                        this.status = 'streaming';
                        this.mtu = typeof msg.mtu === 'number' ? msg.mtu : null;
                        this.broadcast({ type: 'USDR_STATE', state: this.getState() });
                    } else if (msg.type === 'SENSORS') {
                        const sensors: UsdrLiveSensors = {
                            updatedAt: new Date().toISOString(),
                            ...(typeof msg.boardTempC === 'number' ? { boardTempC: msg.boardTempC } : {}),
                            ...(typeof msg.clockLocked === 'boolean' ? { clockLocked: msg.clockLocked } : {}),
                            ...(typeof msg.refLocked === 'boolean' ? { refLocked: msg.refLocked } : {}),
                            ...(typeof msg.loLocked === 'boolean' ? { loLocked: msg.loLocked } : {}),
                            actualFreqHz: Number(msg.actualFreqHz ?? this.config.centerFreqHz),
                            actualSampleRateHz: Number(msg.actualSampleRateHz ?? this.config.sampleRateHz),
                            actualBandwidthHz: Number(msg.actualBandwidthHz ?? this.config.bandwidthHz),
                            rxAntenna: (msg.rxAntenna as UsdrRxAntenna) ?? this.config.rxAntenna,
                            clockSource: (msg.clockSource as UsdrClockSource) ?? this.config.clockSource,
                            lnaDb: Number(msg.lnaDb ?? this.config.lnaDb),
                            vga1Db: Number(msg.vga1Db ?? this.config.vga1Db),
                            vga2Db: Number(msg.vga2Db ?? this.config.vga2Db),
                            dcRemoval: Boolean(msg.dcRemoval ?? this.config.dcRemoval),
                            framesEmitted: Number(msg.framesEmitted ?? 0),
                            streamErrors: Number(msg.streamErrors ?? 0),
                        };
                        this.liveSensors = sensors;
                        if (typeof sensors.boardTempC === 'number') {
                            void sharedHardwareSafetyService.reportTemperature(
                                this.config.bus,
                                sensors.boardTempC,
                                'usdr_passive_rx',
                            );
                        }
                        // Read-back desync verification: flag if actual RFIC hardware diverges from requested UI config
                        const diffs: string[] = [];
                        if (Math.abs(sensors.actualFreqHz - this.config.centerFreqHz) > 5_000) {
                            diffs.push(
                                `FC req ${(this.config.centerFreqHz / 1e6).toFixed(3)} MHz vs hw ${(sensors.actualFreqHz / 1e6).toFixed(3)} MHz`,
                            );
                        }
                        if (sensors.clockSource !== this.config.clockSource) {
                            diffs.push(`Clock req ${this.config.clockSource} vs hw ${sensors.clockSource}`);
                        }
                        if (sensors.rxAntenna !== this.config.rxAntenna) {
                            diffs.push(`Antenna req ${this.config.rxAntenna} vs hw ${sensors.rxAntenna}`);
                        }
                        const nextMismatch = diffs.length > 0 ? diffs.join(' · ') : null;
                        if (nextMismatch && nextMismatch !== this.readbackMismatch) {
                            sharedHardwareSafetyService.recordReadbackMismatch(this.config.bus, nextMismatch);
                        }
                        this.readbackMismatch = nextMismatch;
                        this.broadcast({ type: 'USDR_STATE', state: this.getState() });
                    } else if (msg.type === 'SPECTRUM_FRAME' && msg.frame && typeof msg.frame === 'object') {
                        const rawFrame = msg.frame as UsdrSpectrumWireFrame;
                        const serverEmitTimestampMs = Date.now();
                        const acqMs = sanitizeAcquisitionTimestampMs(rawFrame.timestampMs);
                        const frame: UsdrSpectrumWireFrame = {
                            ...rawFrame,
                            sourceKey: 'usdr-passive',
                            bus: activeBus,
                            canonicalDeviceId: activeCanonicalId,
                            sessionId: activeSessionId,
                            frameSeq: ++this.frameSeq,
                            amplitudeUnit: 'dBFS',
                            calibrated: false,
                            acquisitionTimestampMs: acqMs,
                            serverEmitTimestampMs,
                        };
                        this.lastFrameSummary = {
                            peakDbfs: frame.peakDbfs,
                            rmsDbfs: frame.rmsDbfs,
                            noiseFloorDbfs: frame.noiseFloorDbfs,
                            snrDb: frame.snrDb,
                            dcOffsetDbfs: frame.dcOffsetDbfs,
                            clipCount: frame.clipCount,
                            timestampMs: acqMs ?? serverEmitTimestampMs,
                        };
                        this.broadcast({ type: 'SPECTRUM_FRAME', frame });
                    } else if (msg.type === 'WARN') {
                        if (msg.revertedClockSource === 'internal') {
                            this.config.clockSource = 'internal';
                        }
                        if (typeof msg.message === 'string' && msg.message.trim()) {
                            this.lastError = msg.message.trim();
                            this.logger.warn(`[usdr_passive_rx] ${this.lastError}`);
                        }
                        this.broadcast({ type: 'USDR_STATE', state: this.getState() });
                    } else if (msg.type === 'ERROR') {
                        this.lastError = String(msg.message ?? 'Unknown passive RX worker error');
                        this.broadcast({ type: 'USDR_STATE', state: this.getState() });
                    }
                } catch {
                    // ignore non-JSON line
                }
            }
        });

        proc.stderr?.on('data', (chunk: Buffer) => {
            const txt = chunk.toString('utf8').trim();
            if (txt) this.logger.debug(`[usdr_passive_rx] ${txt.slice(0, 240)}`);
        });

        proc.on('error', (err: Error) => {
            if (this.child !== proc) return;
            const stillAlive = proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null;
            this.lastError = err.message;
            if (stillAlive) {
                this.logger.warn(`Passive RX worker emitted runtime error while still active: ${err.message}`);
                this.stateVersions.bump();
                this.broadcast({ type: 'USDR_STATE', state: this.getState() });
                return;
            }
            this.child = undefined;
            this.sessionId = null;
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            this.status = 'error';
            this.stateVersions.bump();
            this.broadcast({ type: 'USDR_STATE', state: this.getState() });
        });

        proc.on('exit', (code, signal) => {
            if (this.child !== proc) return;
            const wasStopping = this.status === 'stopping';
            this.child = undefined;
            this.sessionId = null;
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            if (wasStopping || code === 0 || signal === 'SIGTERM' || signal === 'SIGINT') {
                this.status = 'stopped';
            } else {
                this.status = 'error';
                if (!this.lastError) {
                    this.lastError = `Passive RX worker exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
                }
            }
            this.stateVersions.bump();
            this.broadcast({ type: 'USDR_STATE', state: this.getState() });
        });

        this.stateVersions.bump();
        const state = this.getState();
        this.broadcast({ type: 'USDR_STATE', state });
        return state;
    }

    async stopRx(): Promise<UsdrStateResponse> {
        return this.serializer.runExclusive(() => this.stopRxUnlocked());
    }

    private async emergencyStopRxUnlocked(): Promise<void> {
        const proc = this.child;
        if (!proc) {
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            this.status = 'stopped';
            this.sessionId = null;
            this.stateVersions.bump();
            this.broadcast({ type: 'USDR_STATE', state: this.getState() });
            return;
        }
        const alreadyEscalated = this.estopKillEscalated.has(proc);
        this.status = 'stopping';
        this.stateVersions.bump();
        this.broadcast({ type: 'USDR_STATE', state: this.getState() });

        await new Promise<void>((resolveStop) => {
            let settled = false;
            let killTimer: ReturnType<typeof setTimeout> | undefined;
            const onError = (err: Error) => {
                const absent = proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null;
                if (absent) {
                    done();
                    return;
                }
                this.logger.warn(`E-STOP: passive RX worker emitted runtime error while still alive: ${err.message}`);
            };
            const done = () => {
                if (settled) return;
                settled = true;
                if (killTimer) clearTimeout(killTimer);
                proc.off('exit', done);
                proc.off('error', onError);
                resolveStop();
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
                        this.logger.warn(
                            `E-STOP: failed to deliver ${sig} to passive RX worker: ${err instanceof Error ? err.message : String(err)}`,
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
                sendSignal('SIGKILL');
                // Intentionally retain this.child, bus claim, and teardown lock until OS exit is observed.
            }, this.emergencyKillDelayMs);
        });

        if (this.child === proc) {
            this.child = undefined;
        }
        sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
        this.status = 'stopped';
        this.sessionId = null;
        this.stateVersions.bump();
        this.broadcast({ type: 'USDR_STATE', state: this.getState() });
    }

    private async stopRxUnlocked(): Promise<UsdrStateResponse> {
        const proc = this.child;
        if (!proc) {
            sharedWaveletBusRegistry.releaseAllForOwner('Passive RX Analyzer (uSDR)');
            this.status = 'stopped';
            this.sessionId = null;
            this.stateVersions.bump();
            return this.getState();
        }
        this.status = 'stopping';
        this.stateVersions.bump();
        this.broadcast({ type: 'USDR_STATE', state: this.getState() });

        await new Promise<void>((resolveStop) => {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(termTimer);
                clearTimeout(killTimer);
                resolveStop();
            };

            proc.once('exit', done);
            try {
                if (proc.stdin?.writable) {
                    proc.stdin.write(`${JSON.stringify({ cmd: 'stop' })}\n`);
                    proc.stdin.end();
                } else {
                    proc.kill('SIGTERM');
                }
            } catch {
                try {
                    proc.kill('SIGTERM');
                } catch {
                    done();
                    return;
                }
            }

            const termTimer = setTimeout(() => {
                if (!settled) {
                    try {
                        proc.kill('SIGTERM');
                    } catch {
                        // ignore
                    }
                }
            }, 2500);

            const killTimer = setTimeout(() => {
                if (!settled) {
                    try {
                        proc.kill('SIGKILL');
                    } catch {
                        // ignore
                    }
                    done();
                }
            }, 4500);
        });

        this.sessionId = null;
        this.stateVersions.bump();
        const state = this.getState();
        this.broadcast({ type: 'USDR_STATE', state });
        return state;
    }
}
