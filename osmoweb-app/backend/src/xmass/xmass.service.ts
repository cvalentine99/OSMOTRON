import {
    BadGatewayException,
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotImplementedException,
    OnModuleDestroy,
} from '@nestjs/common';
import { existsSync } from 'fs';
import { join } from 'path';
import { execFile, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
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
import type {
    PcieBandwidthBudget,
    UpdateXmassBoardInput,
    UpdateXmassSlotInput,
    XmassBifurcationMode,
    XmassBoardState,
    XmassCalAuditResult,
    XmassCalPath,
    XmassChannelCalEntry,
    XmassCommandLogEntry,
    XmassCtrlP0,
    XmassCtrlP1,
    XmassProfileId,
    XmassProfileSpec,
    XmassRefclkPath,
    XmassSlotConfig,
    XmassSlotId,
    XmassSlotRole,
    XmassSpectrumStreamState,
    XmassSyncMode,
    XmassWireFormat,
} from './xmass.types';

const execFileAsync = promisify(execFile);

const PCIE_3_X2_MAX_SUSTAINED_MBPS = 1750;
const SLOT_IDS: XmassSlotId[] = ['A', 'B', 'C', 'D'];
const VALID_BIFURCATIONS = new Set<XmassBifurcationMode>(['8x8', '2x4x4', '4x2x2']);
const VALID_FORMATS = new Set<XmassWireFormat>(['ci16', 'ci16@ci12']);
const VALID_SYNCS = new Set<XmassSyncMode>(['all', '1pps', 'sysref', 'sysref+gen', 'rx', 'tx', 'any', 'none', 'off']);
const VALID_REFCLKS = new Set<XmassRefclkPath>(['internal', 'external']);
const VALID_ROLES = new Set<XmassSlotRole>(['gsm_bts', 'lte_5g_gnb', 'spectrum_monitor', 'doa_array', 'cal_loopback', 'idle']);
const VALID_CAL_PATHS = new Set<XmassCalPath>([0, 1, 2, 3, 4]);
const MAX_COMMAND_HISTORY = 40;

const XMASS_PROFILES: XmassProfileSpec[] = [
    {
        id: 'gsm-tri-rat-guard',
        name: '2G GSM + 4G/5G Lab + Wideband Guard',
        badge: '4×2×2 MULTI-RAT',
        summary: 'Slot A: EGSM-900 BTS · Slot B: 20 MHz Spectrum Guard · Slot C: Band 3 srsRAN gNB · Slot D: Idle headroom.',
        bifurcation: '4x2x2',
        wireFormat: 'ci16',
        syncMode: 'sysref',
        estimatedMBps: 353.0,
        zeroRfSafe: true,
    },
    {
        id: 'split-dual-4x4-mimo',
        name: 'Dual-Band 2×4×4 Coherent MIMO (B3 + n78)',
        badge: '2×4×4 CI12',
        summary: 'Group A+B: 1842.5 MHz 30.72 MSps 4×4 · Group C+D: 3550 MHz 61.44 MSps 4×4 with CI12 3B packing.',
        bifurcation: '2x4x4',
        wireFormat: 'ci16@ci12',
        syncMode: 'sysref',
        estimatedMBps: 1105.9,
        zeroRfSafe: true,
    },
    {
        id: 'coherent-8x8-doa',
        name: '8×8 Phase-Coherent DoA / Beamforming Array',
        badge: '8×8 COHERENT',
        summary: 'Unified 8-channel RX phase-aligned array at 2450 MHz · 50 MSps · SYSREF+GEN · CI12 packed (1200 MB/s).',
        bifurcation: '8x8',
        wireFormat: 'ci16@ci12',
        syncMode: 'sysref+gen',
        estimatedMBps: 1200.0,
        zeroRfSafe: true,
    },
    {
        id: 'zero-rf-factory-cal',
        name: 'Zero-RF 8-Channel LO Calibration Sweep',
        badge: 'ZERO-RF CAL',
        summary: 'Locks P1.RF_EN OFF, routes LMK05318B LO via MHF4 LNA3 (calPath=3), and sweeps all 8 RX phase/gain vectors.',
        bifurcation: '8x8',
        wireFormat: 'ci16',
        syncMode: 'sysref',
        estimatedMBps: 320.0,
        zeroRfSafe: true,
    },
];

export interface WireSpectrumFrame {
    channel: 'rx' | 'tx';
    source: 'xmass';
    sourceKey?: string;
    bus?: string | null;
    canonicalDeviceId?: string | null;
    sessionId?: string | null;
    frameSeq?: number;
    amplitudeUnit?: 'dBFS';
    calibrated?: false;
    centerFreqHz: number;
    sampleRateHz: number;
    fftSize: number;
    binsDb: number[];
    peakDbfs: number;
    rmsDbfs: number;
    noiseFloorDbfs: number;
    snrDb: number;
    dcOffsetDbfs: number;
    clipCount: number;
    timestampMs: number;
    acquisitionTimestampMs?: number | null;
    serverEmitTimestampMs?: number;
}

function clamp(val: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, val));
}

function checkBinary(paths: string[]): string | null {
    for (const p of paths) {
        if (existsSync(p)) return p;
    }
    return null;
}

/**
 * Lightweight 512-pt Radix-2 complex FFT for host-side xMASS CI16 IQ streams.
 */
function computeFft512(iq: Int16Array): {
    binsDb: number[];
    peakDbfs: number;
    rmsDbfs: number;
    noiseFloorDbfs: number;
    snrDb: number;
    dcOffsetDbfs: number;
    clipCount: number;
} {
    const N = 512;
    const re = new Float32Array(N);
    const im = new Float32Array(N);
    let winSum = 0;
    let sumI = 0;
    let sumQ = 0;
    let powerSum = 0;
    let clipCount = 0;

    for (let i = 0; i < N; i++) {
        const rawI = iq[i << 1] ?? 0;
        const rawQ = iq[(i << 1) + 1] ?? 0;
        if (rawI >= 32760 || rawI <= -32760) clipCount++;
        if (rawQ >= 32760 || rawQ <= -32760) clipCount++;

        const fi = rawI / 32768;
        const fq = rawQ / 32768;
        sumI += fi;
        sumQ += fq;
        powerSum += fi * fi + fq * fq;

        const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
        winSum += w;

        let rev = 0;
        let x = i;
        for (let b = 0; b < 9; b++) {
            rev = (rev << 1) | (x & 1);
            x >>= 1;
        }
        re[rev] = fi * w;
        im[rev] = fq * w;
    }

    for (let size = 2; size <= N; size <<= 1) {
        const half = size >> 1;
        const step = (-2 * Math.PI) / size;
        for (let start = 0; start < N; start += size) {
            for (let k = 0; k < half; k++) {
                const ang = k * step;
                const wr = Math.cos(ang);
                const wi = Math.sin(ang);
                const even = start + k;
                const odd = even + half;
                const ore = re[odd]!;
                const oim = im[odd]!;
                const tre = wr * ore - wi * oim;
                const tim = wr * oim + wi * ore;
                re[odd] = re[even]! - tre;
                im[odd] = im[even]! - tim;
                re[even] = re[even]! + tre;
                im[even] = im[even]! + tim;
            }
        }
    }

    const half = N >> 1;
    const normSq = winSum * winSum;
    const binsDb: number[] = new Array(N);
    const sorted: number[] = new Array(N);
    let peakDbfs = -120;

    for (let i = 0; i < N; i++) {
        const idx = (i + half) & (N - 1);
        const magSq = (re[idx]! * re[idx]! + im[idx]! * im[idx]!) / normSq;
        const db = magSq > 1e-12 ? Math.max(-120, 10 * Math.log10(magSq)) : -120;
        const rounded = Math.round(db * 100) / 100;
        binsDb[i] = rounded;
        sorted[i] = rounded;
        if (rounded > peakDbfs) peakDbfs = rounded;
    }

    sorted.sort((a, b) => a - b);
    const noiseFloorDbfs = sorted[half]!;
    const snrDb = Math.max(0, peakDbfs - noiseFloorDbfs);
    const rmsSq = powerSum / N;
    const rmsDbfs = rmsSq > 1e-12 ? Math.max(-120, 10 * Math.log10(rmsSq)) : -120;
    const dcSq = (sumI / N) ** 2 + (sumQ / N) ** 2;
    const dcOffsetDbfs = dcSq > 1e-12 ? Math.max(-120, 10 * Math.log10(dcSq)) : -120;

    return { binsDb, peakDbfs, rmsDbfs, noiseFloorDbfs, snrDb, dcOffsetDbfs, clipCount };
}

@Injectable()
export class XmassService implements OnModuleDestroy {
    private readonly logger = new Logger(XmassService.name);

    private bifurcation: XmassBifurcationMode = '4x2x2';
    private wireFormat: XmassWireFormat = 'ci16';
    private syncMode: XmassSyncMode = 'sysref';
    private refclkPath: XmassRefclkPath = 'internal';
    private refclkFreqHz = 26_000_000;
    private calPath: XmassCalPath = 0;
    private calFreqHz = 1_700_000_000;

    // Slot A master xmass_ctrl P0 & P1 register state (PA RF_EN always defaults OFF!)
    private p0: XmassCtrlP0 = {
        bdistrib: false,
        blocal: true,
        rfCalDstSel: 1,     // Default LNA3 direct M.2 calibration port
        rfCalSrcSel: 0,     // LMK LO reference
        gpsPwren: true,
        lmkSyncn: false,
        sysref1ppsSel: 0,   // LMK_1PPS
        enLmx: true,
    };

    private p1: XmassCtrlP1 = {
        rfEn: false,        // HARDWARE PA INTERLOCK: ALWAYS STARTS OFF
        rfCalSw: 0,         // RF cal source as FB
        rfLbSw: 0,          // Normal path (1 = zero-RF internal loopback)
        rfNoiseEn: false,   // 14V Zener noise source OFF
        sysrefGpsrxSel: 0,
    };

    private slots: XmassSlotConfig[] = [
        {
            slot: 'A',
            devicePath: '/dev/usdr0',
            isMaster: true,
            detected: false,
            enabled: true,
            role: 'gsm_bts',
            rxFreqHz: 880_200_000,
            txFreqHz: 925_200_000,
            sampleRateHz: 1_083_333,
            bandwidthHz: 500_000,
            rxGainLnaDb: 15,
            rxGainPgaDb: 10,
            rxGainVgaDb: 10,
            txGainDb: 0,
            txEnabled: false,
        },
        {
            slot: 'B',
            devicePath: '/dev/usdr1',
            isMaster: false,
            detected: false,
            enabled: true,
            role: 'spectrum_monitor',
            rxFreqHz: 925_200_000,
            txFreqHz: 925_200_000,
            sampleRateHz: 10_000_000,
            bandwidthHz: 10_000_000,
            rxGainLnaDb: 15,
            rxGainPgaDb: 12,
            rxGainVgaDb: 10,
            txGainDb: 0,
            txEnabled: false,
        },
        {
            slot: 'C',
            devicePath: '/dev/usdr2',
            isMaster: false,
            detected: false,
            enabled: false,
            role: 'lte_5g_gnb',
            rxFreqHz: 1_715_000_000,
            txFreqHz: 2_115_000_000,
            sampleRateHz: 15_360_000,
            bandwidthHz: 10_000_000,
            rxGainLnaDb: 15,
            rxGainPgaDb: 15,
            rxGainVgaDb: 10,
            txGainDb: 0,
            txEnabled: false,
        },
        {
            slot: 'D',
            devicePath: '/dev/usdr3',
            isMaster: false,
            detected: false,
            enabled: false,
            role: 'idle',
            rxFreqHz: 1_800_000_000,
            txFreqHz: 1_800_000_000,
            sampleRateHz: 10_000_000,
            bandwidthHz: 10_000_000,
            rxGainLnaDb: 15,
            rxGainPgaDb: 10,
            rxGainVgaDb: 10,
            txGainDb: 0,
            txEnabled: false,
        },
    ];

    private detectedNodes: string[] = [];
    private usdrDmCreateBin: string | null = null;
    private usdrRegistersBin: string | null = null;
    private soapySdrUtilBin: string | null = null;
    private activeProfileId: XmassProfileId | 'custom' = 'custom';
    private cmdSeq = 0;
    private commandHistory: XmassCommandLogEntry[] = [];
    private lastCalAudit: XmassCalAuditResult | null = null;

    // Host spectrum streaming state
    private spectrumState: XmassSpectrumStreamState = {
        active: false,
        slot: 'B',
        channel: 'rx',
        source: 'xmass',
        fps: 12,
        sessionId: null,
    };
    private spectrumFrameSeq = 0;
    private spectrumListeners = new Set<(frame: WireSpectrumFrame) => void>();
    private hardwareProc: ChildProcess | undefined;
    private readonly serializer = new AsyncResourceSerializer();
    private readonly stateVersions = new StateVersionTracker();
    private readonly unregisterEstop: () => void;
    private emergencyKillDelayMs = 1000;
    private readonly estopKillEscalated = new WeakSet<ChildProcess>();

    constructor() {
        this.probeHardwareSync();
        this.recordCommandHistory('Boot baseline (P1.RF_EN=0)', this.buildRegisterPreviewCommands());
        this.unregisterEstop = sharedHardwareSafetyService.registerEmergencyStopHandler('XmassService', async () => {
            this.p1.rfEn = false;
            this.p1.rfNoiseEn = false;
            await this.emergencyStopSpectrumStream();
            this.stateVersions.bump();
            this.recordCommandHistory('EMERGENCY STOP: spectrum halted & P1.RF_EN=0 locked OFF', this.buildRegisterPreviewCommands());
        });
    }

    setEmergencyKillDelayForTest(delayMs: number): void {
        if (Number.isFinite(delayMs) && delayMs >= 20) {
            this.emergencyKillDelayMs = Math.round(delayMs);
        }
    }

    onModuleDestroy(): void {
        this.unregisterEstop();
        this.p1.rfEn = false;
        if (this.hardwareProc) {
            try {
                this.hardwareProc.kill('SIGTERM');
            } catch {
                // ignore
            }
            this.hardwareProc = undefined;
        }
        sharedWaveletBusRegistry.releaseAllForOwner('xMASS PCIe Spectrum');
        this.spectrumState.active = false;
        this.spectrumState.sessionId = null;
    }

    subscribeSpectrum(listener: (frame: WireSpectrumFrame) => void): () => void {
        this.spectrumListeners.add(listener);
        return () => {
            this.spectrumListeners.delete(listener);
        };
    }

    private emitSpectrumFrame(frame: WireSpectrumFrame): void {
        for (const listener of this.spectrumListeners) {
            try {
                listener(frame);
            } catch {
                // ignore failing subscriber
            }
        }
    }

    private probeHardwareSync(): void {
        this.usdrDmCreateBin = checkBinary([
            ...(process.env.USDR_DM_CREATE_BIN ? [process.env.USDR_DM_CREATE_BIN] : []),
            '/usr/bin/usdr_dm_create',
            '/usr/local/bin/usdr_dm_create',
        ]);
        this.usdrRegistersBin = checkBinary([
            ...(process.env.USDR_REGISTERS_BIN ? [process.env.USDR_REGISTERS_BIN] : []),
            '/usr/bin/usdr_registers',
            '/usr/local/bin/usdr_registers',
        ]);
        this.soapySdrUtilBin = checkBinary([
            ...(process.env.SOAPY_SDR_UTIL_BIN ? [process.env.SOAPY_SDR_UTIL_BIN] : []),
            '/usr/bin/SoapySDRUtil',
            '/usr/local/bin/SoapySDRUtil',
        ]);

        const devDir = process.env.XMASS_DEV_DIR || '/dev';
        const found: string[] = [];
        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i]!;
            const checkPath = devDir === '/dev' ? slot.devicePath : join(devDir, `usdr${i}`);
            const exists = existsSync(checkPath);
            slot.detected = exists;
            if (exists) found.push(slot.devicePath);
        }
        this.detectedNodes = found;
    }

    async discoverHardware(): Promise<XmassBoardState> {
        return this.serializer.runExclusive(async () => {
            this.probeHardwareSync();
            if (this.usdrDmCreateBin && this.detectedNodes.length > 0) {
                try {
                    await execFileAsync(this.usdrDmCreateBin, ['-Q'], { timeout: 3000 });
                } catch (err) {
                    this.logger.warn(`usdr_dm_create -Q probe note: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            this.stateVersions.bump();
            this.recordCommandHistory('PCIe /dev/usdr* hardware scan', ['usdr_dm_create -Q']);
            return this.getState();
        });
    }

    private buildRegisterPreviewCommands(): string[] {
        return [
            `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/refclk/path=${this.refclkPath}`,
            `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/refclk/frequency=${this.refclkFreqHz}`,
            `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/0/sync/cal/path=${this.calPath}`,
            `usdr_registers -D bus=pci/dev/usdr0 -p /dm/sdr/0/sync/cal/freq=${this.calFreqHz}`,
            this.buildCommandPreview(),
        ];
    }

    private recordCommandHistory(action: string, commands: string[]): void {
        this.commandHistory.push({
            seq: ++this.cmdSeq,
            timestamp: new Date().toISOString(),
            action,
            mode: this.detectedNodes.length > 0 ? 'hardware' : 'standby',
            commands,
        });
        if (this.commandHistory.length > MAX_COMMAND_HISTORY) {
            this.commandHistory.shift();
        }
    }

    private computePcieBudget(): PcieBandwidthBudget {
        const bytesPerComplexSample = this.wireFormat === 'ci16@ci12' ? 3 : 4;
        let activeRxChannels = 0;
        let activeTxChannels = 0;
        let rxBytesPerSec = 0;
        let txBytesPerSec = 0;

        if (this.bifurcation === '8x8') {
            // Unified 8x8 stream uses Slot A sample rate across all 8 RX (and TX if Slot A txEnabled)
            const master = this.slots[0]!;
            if (master.enabled) {
                activeRxChannels = 8;
                rxBytesPerSec = 8 * master.sampleRateHz * bytesPerComplexSample;
                if (master.txEnabled) {
                    activeTxChannels = 8;
                    txBytesPerSec = 8 * master.sampleRateHz * bytesPerComplexSample;
                }
            }
        } else if (this.bifurcation === '2x4x4') {
            // Group 1 (Slots A+B = 4ch) + Group 2 (Slots C+D = 4ch)
            const groups = [this.slots[0]!, this.slots[2]!];
            for (const g of groups) {
                if (!g.enabled) continue;
                activeRxChannels += 4;
                rxBytesPerSec += 4 * g.sampleRateHz * bytesPerComplexSample;
                if (g.txEnabled) {
                    activeTxChannels += 4;
                    txBytesPerSec += 4 * g.sampleRateHz * bytesPerComplexSample;
                }
            }
        } else {
            // 4x independent 2x2 MIMO modules
            for (const s of this.slots) {
                if (!s.enabled || s.role === 'idle') continue;
                activeRxChannels += 2;
                rxBytesPerSec += 2 * s.sampleRateHz * bytesPerComplexSample;
                if (s.txEnabled) {
                    activeTxChannels += 2;
                    txBytesPerSec += 2 * s.sampleRateHz * bytesPerComplexSample;
                }
            }
        }

        const rxMBps = Math.round((rxBytesPerSec / 1_000_000) * 10) / 10;
        const txMBps = Math.round((txBytesPerSec / 1_000_000) * 10) / 10;
        const totalMBps = Math.round((rxMBps + txMBps) * 10) / 10;
        const utilizationPct = Math.round((totalMBps / PCIE_3_X2_MAX_SUSTAINED_MBPS) * 1000) / 10;

        let status: PcieBandwidthBudget['status'] = 'nominal';
        if (utilizationPct > 95) status = 'oversubscribed';
        else if (utilizationPct > 75) status = 'elevated';

        return {
            linkSpec: 'PCIe 3.0 x2',
            maxSustainedMBps: PCIE_3_X2_MAX_SUSTAINED_MBPS,
            bytesPerComplexSample,
            activeRxChannels,
            activeTxChannels,
            rxMBps,
            txMBps,
            totalMBps,
            utilizationPct,
            status,
        };
    }

    private buildCommandPreview(): string {
        const activePaths =
            this.bifurcation === '8x8'
                ? this.slots.map((s) => s.devicePath)
                : this.slots.filter((s) => s.enabled && s.role !== 'idle').map((s) => s.devicePath);
        const busList = (activePaths.length > 0 ? activePaths : ['/dev/usdr0']).join(':');
        const master = this.slots[0]!;
        const args = [
            'usdr_dm_create',
            `-D bus=pci${busList}`,
            `-s ${this.syncMode}`,
            `-a ${this.refclkPath}`,
            `-F ${this.wireFormat}`,
            `-r ${master.sampleRateHz}`,
            `-e ${master.rxFreqHz}`,
            `-w ${master.bandwidthHz}`,
            `-y ${master.rxGainLnaDb}`,
            `-u ${master.rxGainPgaDb}`,
            `-U ${master.rxGainVgaDb}`,
        ];
        if (this.calPath !== 0) {
            args.push(`-B ${this.calFreqHz}`);
        }
        if (this.p1.rfEn && master.txEnabled) {
            args.push('-T', `-E ${master.txFreqHz}`, `-Y ${master.txGainDb}`);
        }
        return args.join(' ');
    }

    getState(): XmassBoardState {
        return {
            stateVersion: this.stateVersions.current,
            safetyEpoch: sharedHardwareSafetyService.getSafetyEpoch(),
            lastCommandId: this.stateVersions.lastCommandId,
            mode: this.detectedNodes.length > 0 ? 'hardware' : 'standby',
            hardwareDetectedCount: this.detectedNodes.length,
            detectedNodes: [...this.detectedNodes],
            tools: {
                usdrDmCreate: Boolean(this.usdrDmCreateBin),
                usdrRegisters: Boolean(this.usdrRegistersBin),
                soapySdrUtil: Boolean(this.soapySdrUtilBin),
            },
            paHardwareControlImplemented: false,
            paHardwareControlNote: 'P1.RF_EN GPIO write (/debug/hw/xmass_ctrl/0/reg) is not wired; PA arming is fail-closed.',
            activeProfileId: this.activeProfileId,
            profiles: XMASS_PROFILES.map((p) => ({ ...p })),
            bifurcation: this.bifurcation,
            wireFormat: this.wireFormat,
            syncMode: this.syncMode,
            refclkPath: this.refclkPath,
            refclkFreqHz: this.refclkFreqHz,
            calPath: this.calPath,
            calFreqHz: this.calFreqHz,
            p0: { ...this.p0 },
            p1: { ...this.p1 },
            slots: this.slots.map((s) => ({ ...s })),
            pcieBudget: this.computePcieBudget(),
            spectrumStream: { ...this.spectrumState },
            lastCommandPreview: this.buildCommandPreview(),
            commandHistory: this.commandHistory.map((e) => ({ ...e, commands: [...e.commands] })),
            lastCalAudit: this.lastCalAudit ? { ...this.lastCalAudit, channels: [...this.lastCalAudit.channels] } : null,
        };
    }

    async applyProfile(profileIdRaw: string): Promise<XmassBoardState> {
        return this.serializer.runExclusive(() => this.applyProfileUnlocked(profileIdRaw));
    }

    private async applyProfileUnlocked(profileIdRaw: string): Promise<XmassBoardState> {
        const id = profileIdRaw.trim() as XmassProfileId;
        const spec = XMASS_PROFILES.find((p) => p.id === id);
        if (!spec) {
            throw new BadRequestException(
                `Unknown xMASS profile "${profileIdRaw}". Expected one of: ${XMASS_PROFILES.map((p) => p.id).join(', ')}`,
            );
        }

        // SAFETY INVARIANT: Applying any profile ALWAYS locks hardware PAs OFF (P1.RF_EN = false)
        this.p1 = {
            ...this.p1,
            rfEn: false,
            rfLbSw: 0,
            rfNoiseEn: false,
            rfCalSw: 0,
        };
        this.p0 = {
            ...this.p0,
            enLmx: true,
            blocal: true,
            rfCalDstSel: 1,
            rfCalSrcSel: 0,
        };
        this.bifurcation = spec.bifurcation;
        this.wireFormat = spec.wireFormat;
        this.syncMode = spec.syncMode;
        this.refclkPath = 'internal';

        if (id === 'gsm-tri-rat-guard') {
            this.calPath = 0;
            this.calFreqHz = 1_700_000_000;
            this.slots = this.slots.map((s) => {
                if (s.slot === 'A') {
                    return {
                        ...s,
                        enabled: true,
                        role: 'gsm_bts',
                        rxFreqHz: 880_200_000,
                        txFreqHz: 925_200_000,
                        sampleRateHz: 1_083_333,
                        bandwidthHz: 500_000,
                        rxGainLnaDb: 18,
                        rxGainPgaDb: 12,
                        rxGainVgaDb: 10,
                        txGainDb: 0,
                        txEnabled: false,
                    };
                }
                if (s.slot === 'B') {
                    return {
                        ...s,
                        enabled: true,
                        role: 'spectrum_monitor',
                        rxFreqHz: 925_200_000,
                        txFreqHz: 925_200_000,
                        sampleRateHz: 20_000_000,
                        bandwidthHz: 20_000_000,
                        rxGainLnaDb: 15,
                        rxGainPgaDb: 12,
                        rxGainVgaDb: 10,
                        txGainDb: 0,
                        txEnabled: false,
                    };
                }
                if (s.slot === 'C') {
                    return {
                        ...s,
                        enabled: true,
                        role: 'lte_5g_gnb',
                        rxFreqHz: 1_745_000_000,
                        txFreqHz: 1_840_000_000,
                        sampleRateHz: 23_040_000,
                        bandwidthHz: 20_000_000,
                        rxGainLnaDb: 18,
                        rxGainPgaDb: 14,
                        rxGainVgaDb: 10,
                        txGainDb: 0,
                        txEnabled: false,
                    };
                }
                return {
                    ...s,
                    enabled: false,
                    role: 'idle',
                    sampleRateHz: 10_000_000,
                    bandwidthHz: 10_000_000,
                    txGainDb: 0,
                    txEnabled: false,
                };
            });
        } else if (id === 'split-dual-4x4-mimo') {
            this.calPath = 0;
            this.calFreqHz = 1_842_500_000;
            this.slots = this.slots.map((s) => {
                if (s.slot === 'A' || s.slot === 'B') {
                    return {
                        ...s,
                        enabled: true,
                        role: 'lte_5g_gnb',
                        rxFreqHz: 1_747_500_000,
                        txFreqHz: 1_842_500_000,
                        sampleRateHz: 30_720_000,
                        bandwidthHz: 20_000_000,
                        rxGainLnaDb: 18,
                        rxGainPgaDb: 14,
                        rxGainVgaDb: 10,
                        txGainDb: 0,
                        txEnabled: false,
                    };
                }
                return {
                    ...s,
                    enabled: true,
                    role: 'lte_5g_gnb',
                    rxFreqHz: 3_550_000_000,
                    txFreqHz: 3_550_000_000,
                    sampleRateHz: 61_440_000,
                    bandwidthHz: 50_000_000,
                    rxGainLnaDb: 20,
                    rxGainPgaDb: 15,
                    rxGainVgaDb: 12,
                    txGainDb: 0,
                    txEnabled: false,
                };
            });
        } else if (id === 'coherent-8x8-doa') {
            this.calPath = 0;
            this.calFreqHz = 2_450_000_000;
            this.slots = this.slots.map((s) => ({
                ...s,
                enabled: true,
                role: 'doa_array',
                rxFreqHz: 2_450_000_000,
                txFreqHz: 2_450_000_000,
                sampleRateHz: 50_000_000,
                bandwidthHz: 40_000_000,
                rxGainLnaDb: 20,
                rxGainPgaDb: 14,
                rxGainVgaDb: 10,
                txGainDb: 0,
                txEnabled: false,
            }));
        } else {
            // zero-rf-factory-cal
            this.calPath = 3;
            this.calFreqHz = 1_700_000_000;
            this.slots = this.slots.map((s) => ({
                ...s,
                enabled: true,
                role: 'cal_loopback',
                rxFreqHz: 1_700_000_000,
                txFreqHz: 1_700_000_000,
                sampleRateHz: 10_000_000,
                bandwidthHz: 10_000_000,
                rxGainLnaDb: 18,
                rxGainPgaDb: 12,
                rxGainVgaDb: 10,
                txGainDb: 0,
                txEnabled: false,
            }));
            this.activeProfileId = id;
            if (this.detectedNodes.length > 0 && this.usdrDmCreateBin) {
                await this.runZeroRfCalibrationUnlocked('LO');
            } else {
                this.lastCalAudit = null;
                await this.applyHardwareRegistersIfPresent();
            }
            this.stateVersions.bump();
            this.recordCommandHistory(`Profile: ${spec.name} (P1.RF_EN=0)`, this.buildRegisterPreviewCommands());
            return this.getState();
        }

        this.activeProfileId = id;
        if (this.spectrumState.active) {
            const streamSlot = this.slots.find((s) => s.slot === this.spectrumState.slot);
            if (!streamSlot || !streamSlot.enabled || streamSlot.role === 'idle') {
                this.stopSpectrumStream();
            }
        }
        await this.applyHardwareRegistersIfPresent();
        this.stateVersions.bump();
        this.recordCommandHistory(`Profile: ${spec.name} (P1.RF_EN=0)`, this.buildRegisterPreviewCommands());
        return this.getState();
    }

    async updateBoard(input: UpdateXmassBoardInput, actor?: AuthenticatedUserLike): Promise<XmassBoardState> {
        return this.serializer.runExclusive(() => this.updateBoardUnlocked(input, actor));
    }

    private async updateBoardUnlocked(input: UpdateXmassBoardInput, actor?: AuthenticatedUserLike): Promise<XmassBoardState> {
        this.stateVersions.assertExpectedVersion(input.expectedVersion, 'xMASS board');
        const startEpoch = sharedHardwareSafetyService.getSafetyEpoch();
        // Stage all updates against copies so rejected 400 requests never partially mutate board state
        let nextBifurcation = this.bifurcation;
        let nextWireFormat = this.wireFormat;
        let nextSyncMode = this.syncMode;
        let nextRefclkPath = this.refclkPath;
        let nextRefclkFreqHz = this.refclkFreqHz;
        let nextCalPath = this.calPath;
        let nextCalFreqHz = this.calFreqHz;
        const nextP0: XmassCtrlP0 = { ...this.p0 };
        const nextP1: XmassCtrlP1 = { ...this.p1 };
        const nextSlots: XmassSlotConfig[] = this.slots.map((s) => ({ ...s }));

        if (input.bifurcation !== undefined) {
            if (!VALID_BIFURCATIONS.has(input.bifurcation)) {
                throw new BadRequestException(`Invalid bifurcation mode: ${String(input.bifurcation)}`);
            }
            nextBifurcation = input.bifurcation;
            if (nextBifurcation === '8x8') {
                for (const s of nextSlots) {
                    s.enabled = true;
                    s.role = 'doa_array';
                }
            }
        }

        if (input.wireFormat !== undefined) {
            if (!VALID_FORMATS.has(input.wireFormat)) {
                throw new BadRequestException(`Invalid wire format: ${String(input.wireFormat)}`);
            }
            nextWireFormat = input.wireFormat;
        }

        if (input.syncMode !== undefined) {
            if (!VALID_SYNCS.has(input.syncMode)) {
                throw new BadRequestException(`Invalid SYSREF sync mode: ${String(input.syncMode)}`);
            }
            nextSyncMode = input.syncMode;
        }

        if (input.refclkPath !== undefined) {
            if (!VALID_REFCLKS.has(input.refclkPath)) {
                throw new BadRequestException(`Invalid refclk path: ${String(input.refclkPath)}`);
            }
            nextRefclkPath = input.refclkPath;
        }

        if (input.refclkFreqHz !== undefined) {
            const freq = Number(input.refclkFreqHz);
            if (!Number.isFinite(freq) || freq < 10_000_000 || freq > 40_000_000) {
                throw new BadRequestException('refclkFreqHz must be between 10 MHz and 40 MHz');
            }
            nextRefclkFreqHz = Math.round(freq);
        }

        if (input.calPath !== undefined) {
            if (!VALID_CAL_PATHS.has(input.calPath)) {
                throw new BadRequestException('calPath must be 0..4');
            }
            nextCalPath = input.calPath;
            // Sync P0/P1 calibration register bits cleanly
            if (nextCalPath === 1) {
                nextP0.rfCalSrcSel = 0;
                nextP0.rfCalDstSel = 0;
                nextP1.rfNoiseEn = false;
            } else if (nextCalPath === 2) {
                nextP0.rfCalSrcSel = 1;
                nextP0.rfCalDstSel = 0;
                nextP1.rfNoiseEn = true;
            } else if (nextCalPath === 3) {
                nextP0.rfCalSrcSel = 0;
                nextP0.rfCalDstSel = 1;
                nextP1.rfNoiseEn = false;
            } else if (nextCalPath === 4) {
                nextP0.rfCalSrcSel = 1;
                nextP0.rfCalDstSel = 1;
                nextP1.rfNoiseEn = true;
            } else {
                nextP1.rfNoiseEn = false;
            }
        }

        if (input.calFreqHz !== undefined) {
            const freq = Number(input.calFreqHz);
            if (!Number.isFinite(freq) || freq < 30_000_000 || freq > 3_800_000_000) {
                throw new BadRequestException('calFreqHz must be between 30 MHz and 3.8 GHz');
            }
            nextCalFreqHz = Math.round(freq);
        }

        if (input.p0) {
            if (typeof input.p0.bdistrib === 'boolean') nextP0.bdistrib = input.p0.bdistrib;
            if (typeof input.p0.blocal === 'boolean') nextP0.blocal = input.p0.blocal;
            if (input.p0.rfCalDstSel === 0 || input.p0.rfCalDstSel === 1) nextP0.rfCalDstSel = input.p0.rfCalDstSel;
            if (input.p0.rfCalSrcSel === 0 || input.p0.rfCalSrcSel === 1) nextP0.rfCalSrcSel = input.p0.rfCalSrcSel;
            if (typeof input.p0.gpsPwren === 'boolean') nextP0.gpsPwren = input.p0.gpsPwren;
            if (typeof input.p0.lmkSyncn === 'boolean') nextP0.lmkSyncn = input.p0.lmkSyncn;
            if (input.p0.sysref1ppsSel === 0 || input.p0.sysref1ppsSel === 1) nextP0.sysref1ppsSel = input.p0.sysref1ppsSel;
            if (typeof input.p0.enLmx === 'boolean') nextP0.enLmx = input.p0.enLmx;
        }

        if (input.p1) {
            if (input.p1.rfCalSw === 0 || input.p1.rfCalSw === 1) nextP1.rfCalSw = input.p1.rfCalSw;
            if (input.p1.rfLbSw === 0 || input.p1.rfLbSw === 1) nextP1.rfLbSw = input.p1.rfLbSw;
            if (typeof input.p1.rfNoiseEn === 'boolean') nextP1.rfNoiseEn = input.p1.rfNoiseEn;
            if (input.p1.sysrefGpsrxSel === 0 || input.p1.sysrefGpsrxSel === 1) nextP1.sysrefGpsrxSel = input.p1.sysrefGpsrxSel;

            // DETERMINISTIC HARDWARE PA SAFETY INTERLOCK (P1.RF_EN)
            if (typeof input.p1.rfEn === 'boolean') {
                nextP1.rfEn = input.p1.rfEn;
            }
        }

        // Auto-disarm PA if loopback, calibration, or noise source is enabled without an explicit PA-arm attempt
        if (input.p1?.rfEn !== true && (nextP1.rfLbSw === 1 || nextCalPath !== 0 || nextP1.rfNoiseEn || nextP1.rfCalSw === 1)) {
            nextP1.rfEn = false;
        }

        // Enforce operator authorization inside the serialized board update before any PA-arming check.
        if (nextP1.rfEn) {
            assertOperatorRole(actor, 'arm xMASS Power Amplifiers (P1.RF_EN)');
        }

        // Enforce schema-verified ext_xmass_ctrl.yaml hardware truth table + SAFE_RX_ONLY / E-STOP / Thermal locks
        sharedHardwareSafetyService.checkXmassCtrl(
            nextP0,
            nextP1,
            nextCalPath,
            Boolean(input.rfContainmentConfirmed || (input.p1?.rfEn !== true && this.p1.rfEn)),
        );

        // Fail-closed: P1.RF_EN hardware GPIO actuation (/debug/hw/xmass_ctrl/0/reg) is not wired yet.
        // Never report PA armed in memory when the bit cannot be written and verified on hardware.
        if (nextP1.rfEn) {
            throw new NotImplementedException(
                'xMASS P1.RF_EN hardware GPIO actuation (/debug/hw/xmass_ctrl/0/reg) is not implemented — PA arming is fail-closed until verified hardware register writes and readback are wired.',
            );
        }

        // Commit validated state atomically
        this.bifurcation = nextBifurcation;
        this.wireFormat = nextWireFormat;
        this.syncMode = nextSyncMode;
        this.refclkPath = nextRefclkPath;
        this.refclkFreqHz = nextRefclkFreqHz;
        this.calPath = nextCalPath;
        this.calFreqHz = nextCalFreqHz;
        this.p0 = nextP0;
        this.p1 = nextP1;
        this.slots = nextSlots;
        this.activeProfileId = 'custom';
        this.stateVersions.bump(input.commandId);

        await this.applyHardwareRegistersIfPresent(startEpoch);
        // Post-await E-STOP epoch re-verification: never leave PA armed if E-STOP fired mid-write
        if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
            this.p1.rfEn = false;
            this.p1.rfNoiseEn = false;
            this.stateVersions.bump();
            throw new ConflictException('xMASS board update aborted because Hardware E-STOP fired mid-command (P1.RF_EN forced OFF).');
        }
        this.recordCommandHistory(
            `Board update (${this.bifurcation}, ${this.wireFormat}, RF_EN=${this.p1.rfEn ? 1 : 0})`,
            this.buildRegisterPreviewCommands(),
        );
        return this.getState();
    }

    updateSlot(slotId: string, input: UpdateXmassSlotInput): XmassBoardState {
        this.stateVersions.assertExpectedVersion(input.expectedVersion, 'xMASS slot');
        const upper = slotId.toUpperCase() as XmassSlotId;
        if (!SLOT_IDS.includes(upper)) {
            throw new BadRequestException(`Invalid xMASS slot "${slotId}" (expected A, B, C, or D)`);
        }
        const idx = this.slots.findIndex((s) => s.slot === upper);
        const next: XmassSlotConfig = { ...this.slots[idx]! };

        if (typeof input.enabled === 'boolean') {
            if (next.isMaster && !input.enabled) {
                throw new BadRequestException('Slot A (/dev/usdr0) is the xMASS master module and must remain enabled');
            }
            next.enabled = input.enabled;
        }
        if (input.role !== undefined) {
            if (!VALID_ROLES.has(input.role)) {
                throw new BadRequestException(`Invalid slot role: ${String(input.role)}`);
            }
            next.role = input.role;
        }
        if (input.rxFreqHz !== undefined) {
            const v = Number(input.rxFreqHz);
            if (!Number.isFinite(v) || v < 30_000_000 || v > 3_800_000_000) {
                throw new BadRequestException('rxFreqHz must be within xMASS RF range (30 MHz – 3.8 GHz)');
            }
            next.rxFreqHz = Math.round(v);
        }
        if (input.txFreqHz !== undefined) {
            const v = Number(input.txFreqHz);
            if (!Number.isFinite(v) || v < 30_000_000 || v > 3_800_000_000) {
                throw new BadRequestException('txFreqHz must be within xMASS RF range (30 MHz – 3.8 GHz)');
            }
            next.txFreqHz = Math.round(v);
        }
        if (input.sampleRateHz !== undefined) {
            const v = Number(input.sampleRateHz);
            if (!Number.isFinite(v) || v < 100_000 || v > 100_000_000) {
                throw new BadRequestException('sampleRateHz must be within xMASS range (0.1 – 100 MSps)');
            }
            next.sampleRateHz = Math.round(v);
        }
        if (input.bandwidthHz !== undefined) {
            const v = Number(input.bandwidthHz);
            if (!Number.isFinite(v) || v < 500_000 || v > 90_000_000) {
                throw new BadRequestException('bandwidthHz must be within xMASS range (0.5 – 90 MHz)');
            }
            next.bandwidthHz = Math.round(v);
        }

        const parseClampedGain = (raw: unknown, label: string, min: number, max: number): number => {
            const v = Number(raw);
            if (!Number.isFinite(v)) {
                throw new BadRequestException(`${label} must be a finite number`);
            }
            return Math.round(clamp(v, min, max));
        };

        if (input.rxGainLnaDb !== undefined) next.rxGainLnaDb = parseClampedGain(input.rxGainLnaDb, 'rxGainLnaDb', 0, 30);
        if (input.rxGainPgaDb !== undefined) next.rxGainPgaDb = parseClampedGain(input.rxGainPgaDb, 'rxGainPgaDb', 0, 31);
        if (input.rxGainVgaDb !== undefined) next.rxGainVgaDb = parseClampedGain(input.rxGainVgaDb, 'rxGainVgaDb', 0, 31);
        if (input.txGainDb !== undefined) next.txGainDb = parseClampedGain(input.txGainDb, 'txGainDb', 0, 60);
        if (typeof input.txEnabled === 'boolean') next.txEnabled = input.txEnabled;

        this.slots[idx] = next;
        this.activeProfileId = 'custom';
        this.stateVersions.bump(input.commandId);
        this.recordCommandHistory(
            `Slot ${upper} update (${next.role}, ${(next.rxFreqHz / 1_000_000).toFixed(2)} MHz, ${(next.sampleRateHz / 1_000_000).toFixed(2)} MSps)`,
            [this.buildCommandPreview()],
        );
        return this.getState();
    }

    private async applyHardwareRegistersIfPresent(expectedSafetyEpoch?: number): Promise<void> {
        if (this.detectedNodes.length === 0 || !this.usdrRegistersBin) {
            return;
        }
        // When real PCIe /dev/usdr0 + usdr_registers are present, write /dm/... properties safely via execFile
        const commands: string[][] = [
            ['-D', 'bus=pci/dev/usdr0', '-p', `/dm/sdr/refclk/path=${this.refclkPath}`],
            ['-D', 'bus=pci/dev/usdr0', '-p', `/dm/sdr/refclk/frequency=${this.refclkFreqHz}`],
            ['-D', 'bus=pci/dev/usdr0', '-p', `/dm/sdr/0/sync/cal/path=${this.calPath}`],
            ['-D', 'bus=pci/dev/usdr0', '-p', `/dm/sdr/0/sync/cal/freq=${this.calFreqHz}`],
        ];
        for (const args of commands) {
            if (
                expectedSafetyEpoch !== undefined &&
                (sharedHardwareSafetyService.getSafetyEpoch() !== expectedSafetyEpoch || sharedHardwareSafetyService.isLatched())
            ) {
                this.p1.rfEn = false;
                this.p1.rfNoiseEn = false;
                return;
            }
            try {
                await execFileAsync(this.usdrRegistersBin, args, { timeout: 3000 });
            } catch (err) {
                this.logger.warn(`usdr_registers ${args.join(' ')} warning: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    private async captureSlotCalIq(slot: XmassSlotConfig, subChannel: 0 | 1): Promise<Int16Array> {
        if (!this.usdrDmCreateBin) {
            throw new BadRequestException('usdr_dm_create binary is not installed on host');
        }
        const args = [
            '-D', `bus=pci${slot.devicePath}`,
            '-s', this.syncMode,
            '-a', this.refclkPath,
            '-F', 'ci16',
            '-r', String(Math.min(slot.sampleRateHz, 10_000_000)),
            '-e', String(this.calFreqHz),
            '-w', String(slot.bandwidthHz),
            '-y', String(slot.rxGainLnaDb),
            '-u', String(slot.rxGainPgaDb),
            '-U', String(slot.rxGainVgaDb),
            '-C', String(1 << subChannel),
            '-c', '8',
            '-f', '/dev/stdout',
        ];
        sharedHardwareSafetyService.auditUsdrDmCreateSpawn(args, 'rx-only');
        try {
            const { stdout } = await execFileAsync(this.usdrDmCreateBin, args, {
                timeout: 4000,
                encoding: 'buffer',
                maxBuffer: 2 * 1024 * 1024,
            });
            const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
            const neededBytes = 512 * 4;
            if (buf.length < neededBytes) {
                throw new BadGatewayException(
                    `Slot ${slot.slot} ch${subChannel} returned only ${buf.length} IQ bytes (need ${neededBytes}B)`,
                );
            }
            const aligned = new ArrayBuffer(neededBytes);
            new Uint8Array(aligned).set(buf.subarray(0, neededBytes));
            return new Int16Array(aligned);
        } catch (err) {
            if (err instanceof BadRequestException || err instanceof BadGatewayException) {
                throw err;
            }
            throw new BadGatewayException(
                `Hardware calibration capture failed on Slot ${slot.slot} (${slot.devicePath}) ch${subChannel}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            );
        }
    }

    /**
     * Safe Zero-RF Pre-Flight Hardware Calibration & Multi-Channel Coherence Sweep.
     * Unconditionally disarms P1.RF_EN (PAs OFF) before touching calibration paths.
     * Requires physical PCIe /dev/usdr* hardware — never fabricates calibration data.
     */
    async runZeroRfCalibration(calSource: 'LO' | 'NOISE' | 'LOOPBACK' = 'LO'): Promise<XmassBoardState> {
        return this.serializer.runExclusive(() => this.runZeroRfCalibrationUnlocked(calSource));
    }

    private async runZeroRfCalibrationUnlocked(calSource: 'LO' | 'NOISE' | 'LOOPBACK' = 'LO'): Promise<XmassBoardState> {
        const startEpoch = sharedHardwareSafetyService.getSafetyEpoch();
        // Check bus contention FIRST (atomic — never mutate board calibration registers on 409 Conflict!)
        for (const node of this.detectedNodes) {
            const holder = sharedWaveletBusRegistry.getHolder(node);
            if (holder && holder !== 'xMASS PCIe Calibration') {
                throw new ConflictException(
                    `PCIe slot ${node} is currently held by ${holder}. Stop it before running board-wide xMASS zero-RF calibration.`,
                );
            }
        }

        // Unconditionally lock hardware PAs OFF during calibration
        this.p1.rfEn = false;
        if (calSource === 'LOOPBACK') {
            this.p1.rfLbSw = 1;
            this.calPath = 0;
            this.p1.rfNoiseEn = false;
        } else if (calSource === 'NOISE') {
            this.p1.rfLbSw = 0;
            this.calPath = 4; // NOISE_LNA3 direct M.2 path
            this.p0.rfCalSrcSel = 1;
            this.p0.rfCalDstSel = 1;
            this.p1.rfNoiseEn = true;
        } else {
            this.p1.rfLbSw = 0;
            this.calPath = 3; // LO_LNA3 direct M.2 path
            this.p0.rfCalSrcSel = 0;
            this.p0.rfCalDstSel = 1;
            this.p1.rfNoiseEn = false;
        }

        if (this.detectedNodes.length === 0 || !this.usdrDmCreateBin) {
            this.lastCalAudit = null;
            this.recordCommandHistory(
                `Zero-RF ${calSource} calibration registers staged (P1.RF_EN=0 · awaiting PCIe hardware)`,
                this.buildRegisterPreviewCommands(),
            );
            throw new BadRequestException(
                'No Wavelet xMASS PCIe hardware detected (/dev/usdr0..3) or usdr_dm_create is missing. Seat PCIe xMASS hardware and click Re-scan to run live calibration.',
            );
        }

        const claimedNodes: string[] = [];
        try {
            for (const node of this.detectedNodes) {
                const claim = sharedWaveletBusRegistry.claim(node, 'xMASS PCIe Calibration');
                if (!claim.ok) {
                    throw new ConflictException(
                        `PCIe slot ${node} is currently held by ${claim.holder}. Stop it before running board-wide xMASS zero-RF calibration.`,
                    );
                }
                claimedNodes.push(node);
            }

            await this.applyHardwareRegistersIfPresent(startEpoch);

            const rawChannels: Array<Omit<XmassChannelCalEntry, 'gainDeltaDb'>> = [];
            let refIq: Int16Array | null = null;

            for (let slotIdx = 0; slotIdx < this.slots.length; slotIdx++) {
                const slot = this.slots[slotIdx]!;
                if (!slot.detected || !slot.enabled) continue;
                for (const sub of [0, 1] as const) {
                    if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
                        throw new ConflictException('xMASS calibration aborted because Hardware E-STOP fired mid-sweep.');
                    }
                    const ch = slotIdx * 2 + sub;
                    const iq = await this.captureSlotCalIq(slot, sub);
                    if (!refIq) refIq = iq;

                    const fft = computeFft512(iq);
                    let phaseOffsetDeg = 0;
                    if (refIq !== iq) {
                        // Complex cross-correlation inner product against reference channel IQ
                        let corrRe = 0;
                        let corrIm = 0;
                        for (let i = 0; i < 512; i++) {
                            const iA = iq[i << 1]!;
                            const qA = iq[(i << 1) + 1]!;
                            const iR = refIq[i << 1]!;
                            const qR = refIq[(i << 1) + 1]!;
                            corrRe += iA * iR + qA * qR;
                            corrIm += qA * iR - iA * qR;
                        }
                        phaseOffsetDeg = Number(((Math.atan2(corrIm, corrRe) * 180) / Math.PI).toFixed(1));
                    }

                    const gainDb = Number(fft.peakDbfs.toFixed(1));
                    const noiseFloorDbfs = Number(fft.noiseFloorDbfs.toFixed(1));
                    const snrDb = Number(fft.snrDb.toFixed(1));
                    const status: XmassChannelCalEntry['status'] =
                        fft.clipCount > 0 || snrDb < 6 ? 'fail' : snrDb < 12 ? 'warn' : 'pass';

                    rawChannels.push({
                        channel: ch,
                        slot: slot.slot,
                        rxPort: `RX${ch + 1} (${slot.slot}-${sub === 0 ? 'A' : 'B'})`,
                        gainDb,
                        noiseFloorDbfs,
                        phaseOffsetDeg,
                        snrDb,
                        status,
                    });
                }
            }

            if (rawChannels.length === 0) {
                throw new BadRequestException('No enabled & detected xMASS slots available for hardware calibration');
            }

            const refGain = rawChannels[0]!.gainDb;
            const channels: XmassChannelCalEntry[] = rawChannels.map((entry) => ({
                ...entry,
                gainDeltaDb: Number((entry.gainDb - refGain).toFixed(2)),
            }));

            const gains = channels.map((c) => c.gainDb);
            const maxGainSkewDb = Number((Math.max(...gains) - Math.min(...gains)).toFixed(2));
            const absPhases = channels.map((c) => Math.abs(c.phaseOffsetDeg));
            const maxPhaseSkewDeg = Number(Math.max(...absPhases).toFixed(2));
            const meanSqPhase =
                channels.reduce((acc, c) => acc + c.phaseOffsetDeg * c.phaseOffsetDeg, 0) / Math.max(1, channels.length);
            const rmsPhaseErrorDeg = Number(Math.sqrt(meanSqPhase).toFixed(2));

            this.lastCalAudit = {
                timestamp: new Date().toISOString(),
                mode: 'hardware',
                calSource,
                calFreqHz: this.calFreqHz,
                paLockedOff: true,
                lmkLocked: this.p0.enLmx,
                sysrefAligned: this.syncMode !== 'none' && this.syncMode !== 'off',
                maxGainSkewDb,
                maxPhaseSkewDeg,
                rmsPhaseErrorDeg,
                channels,
                summary: `Completed hardware zero-RF ${calSource} calibration sweep across ${channels.length} RX channel(s) on ${this.detectedNodes.length} detected PCIe xSDR module(s) (Max ΔG ${maxGainSkewDb} dB, RMS Δφ ${rmsPhaseErrorDeg}°, P1.RF_EN locked OFF).`,
            };
        } finally {
            for (const node of claimedNodes) {
                sharedWaveletBusRegistry.release(node, 'xMASS PCIe Calibration');
            }
        }

        this.stateVersions.bump();
        this.recordCommandHistory(`Zero-RF ${calSource} hardware calibration sweep`, this.buildRegisterPreviewCommands());
        return this.getState();
    }

    startSpectrumStream(slotId: string = 'B', channel: 'rx' | 'tx' = 'rx'): XmassBoardState {
        const startEpoch = sharedHardwareSafetyService.getSafetyEpoch();
        const upper = String(slotId).toUpperCase() as XmassSlotId;
        const slot = this.slots.find((s) => s.slot === upper);
        if (!slot) {
            throw new BadRequestException(`Unknown xMASS slot ${slotId}`);
        }
        if (!slot.detected || !this.usdrDmCreateBin) {
            throw new BadRequestException(
                `Slot ${upper} (${slot.devicePath}) is not detected on PCIe bus or usdr_dm_create is missing. Seat Wavelet xMASS PCIe hardware and click Re-scan.`,
            );
        }
        if (sharedHardwareSafetyService.isLatched() || sharedHardwareSafetyService.isEstopInProgress()) {
            throw new BadRequestException('Hardware E-STOP latched: clear E-STOP before starting xMASS spectrum stream.');
        }
        if (this.hardwareProc && this.hardwareProc.exitCode === null && this.hardwareProc.signalCode === null && this.estopKillEscalated.has(this.hardwareProc)) {
            throw new ConflictException('Previous xMASS hardware capture process has not yet exited after E-STOP.');
        }

        this.stopSpectrumStream();

        const claim = sharedWaveletBusRegistry.claim(slot.devicePath, 'xMASS PCIe Spectrum');
        if (!claim.ok) {
            throw new ConflictException(
                `xMASS Slot ${upper} (${slot.devicePath}) is currently held by ${claim.holder}. Stop it before streaming from Slot ${upper}.`,
            );
        }

        const sessionId = generateRuntimeSessionId(`xmass-${upper.toLowerCase()}`);
        this.spectrumFrameSeq = 0;
        this.spectrumState = {
            active: true,
            slot: upper,
            channel,
            source: 'xmass',
            fps: 12,
            sessionId,
        };

        this.startHardwareStreamProcess(slot, channel, sessionId, startEpoch);
        this.stateVersions.bump();
        return this.getState();
    }

    stopSpectrumStream(): XmassBoardState {
        if (this.hardwareProc) {
            const proc = this.hardwareProc;
            const stillRunning = proc.exitCode === null && proc.signalCode === null;
            if (stillRunning && (sharedHardwareSafetyService.isEstopInProgress() || this.estopKillEscalated.has(proc))) {
                try {
                    proc.kill('SIGKILL');
                } catch {
                    // ignore
                }
                throw new ConflictException('xMASS hardware capture process is still pending E-STOP exit confirmation');
            }
            try {
                proc.kill('SIGTERM');
            } catch {
                // ignore
            }
            this.hardwareProc = undefined;
        }
        sharedWaveletBusRegistry.releaseAllForOwner('xMASS PCIe Spectrum');
        this.spectrumState.active = false;
        this.spectrumState.sessionId = null;
        this.stateVersions.bump();
        return this.getState();
    }

    private async emergencyStopSpectrumStream(): Promise<void> {
        const proc = this.hardwareProc;
        if (proc) {
            const alreadyEscalated = this.estopKillEscalated.has(proc);
            await new Promise<void>((resolveStop) => {
                let settled = false;
                let killTimer: ReturnType<typeof setTimeout> | undefined;
                const onError = (err: Error) => {
                    const absent = proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null;
                    if (absent) {
                        done();
                        return;
                    }
                    this.logger.warn(`E-STOP: xMASS capture emitted runtime error while still alive: ${err.message}`);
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
                                `E-STOP: failed to deliver ${sig} to xMASS capture process: ${err instanceof Error ? err.message : String(err)}`,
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
                    // Intentionally retain this.hardwareProc, bus claim, and teardown lock until OS exit is observed.
                }, this.emergencyKillDelayMs);
            });
            if (this.hardwareProc === proc) {
                this.hardwareProc = undefined;
            }
        }
        sharedWaveletBusRegistry.releaseAllForOwner('xMASS PCIe Spectrum');
        this.spectrumState.active = false;
        this.spectrumState.sessionId = null;
    }

    private startHardwareStreamProcess(
        slot: XmassSlotConfig,
        channel: 'rx' | 'tx',
        sessionId: string,
        startEpoch: number,
    ): void {
        if (!this.usdrDmCreateBin) return;
        const args = [
            '-D', `bus=pci${slot.devicePath}`,
            '-s', this.syncMode,
            '-a', this.refclkPath,
            '-F', 'ci16',
            '-r', String(Math.min(slot.sampleRateHz, 10_000_000)),
            '-e', String(channel === 'rx' ? slot.rxFreqHz : slot.txFreqHz),
            '-w', String(slot.bandwidthHz),
            '-y', String(slot.rxGainLnaDb),
            '-u', String(slot.rxGainPgaDb),
            '-U', String(slot.rxGainVgaDb),
            '-C', '1',
            '-c', '0',
            '-f', '/dev/stdout',
        ];
        sharedHardwareSafetyService.auditUsdrDmCreateSpawn(args, 'rx-only');
        this.logger.log(`Starting live xMASS spectrum capture: ${this.usdrDmCreateBin} ${args.join(' ')}`);
        const proc = spawn(this.usdrDmCreateBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        this.hardwareProc = proc;

        if (sharedHardwareSafetyService.getSafetyEpoch() !== startEpoch || sharedHardwareSafetyService.isLatched()) {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            this.hardwareProc = undefined;
            this.spectrumState.active = false;
            this.spectrumState.sessionId = null;
            sharedWaveletBusRegistry.releaseAllForOwner('xMASS PCIe Spectrum');
            throw new ConflictException('xMASS stream killed immediately because Hardware E-STOP fired mid-spawn.');
        }

        const canonicalId = canonicalWaveletDeviceId(slot.devicePath);
        const normBus = `pci${slot.devicePath}`;
        const neededBytes = 512 * 4;
        let accum = Buffer.alloc(0);
        let lastEmit = 0;

        proc.stdout?.on('data', (chunk: Buffer) => {
            const now = Date.now();
            if (now - lastEmit < 80) return;
            accum = Buffer.concat([accum, chunk]);
            if (accum.length < neededBytes) return;
            const slice = accum.subarray(0, neededBytes);
            accum = Buffer.alloc(0);
            lastEmit = now;

            const aligned = new ArrayBuffer(neededBytes);
            new Uint8Array(aligned).set(slice);
            const iq = new Int16Array(aligned);
            const res = computeFft512(iq);
            this.emitSpectrumFrame({
                channel,
                source: 'xmass',
                sourceKey: `xmass:${slot.slot}`,
                bus: normBus,
                canonicalDeviceId: canonicalId,
                sessionId,
                frameSeq: ++this.spectrumFrameSeq,
                amplitudeUnit: 'dBFS',
                calibrated: false,
                centerFreqHz: channel === 'rx' ? slot.rxFreqHz : slot.txFreqHz,
                sampleRateHz: Math.min(slot.sampleRateHz, 10_000_000),
                fftSize: 512,
                ...res,
                timestampMs: now,
                acquisitionTimestampMs: now,
                serverEmitTimestampMs: now,
            });
        });

        proc.stderr?.on('data', (chunk: Buffer) => {
            const msg = chunk.toString('utf8').trim();
            if (msg) this.logger.debug(`[usdr_dm_create] ${msg.slice(0, 200)}`);
        });

        proc.on('error', (err: Error) => {
            const stillAlive = proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null;
            if (stillAlive) {
                this.logger.warn(`xMASS spectrum capture emitted runtime error while still active: ${err.message}`);
                return;
            }
            this.logger.warn(`xMASS spectrum capture spawn error: ${err.message}`);
            if (this.hardwareProc === proc) {
                this.hardwareProc = undefined;
                sharedWaveletBusRegistry.releaseAllForOwner('xMASS PCIe Spectrum');
                this.spectrumState.active = false;
            }
        });

        proc.on('exit', () => {
            if (this.hardwareProc === proc) {
                this.hardwareProc = undefined;
                sharedWaveletBusRegistry.releaseAllForOwner('xMASS PCIe Spectrum');
                this.spectrumState.active = false;
            }
        });
    }
}
