<script lang="ts">
import { defineComponent } from 'vue';

export default defineComponent({
    name: 'OsmoMain',
});
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
    Activity,
    AlertTriangle,
    BarChart3,
    CheckCircle2,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    Cpu,
    Database,
    FileCode2,
    Gauge,
    Layers,
    Network,
    Radio,
    RadioTower,
    ShieldCheck,
    SlidersHorizontal,
    Sparkles,
    Terminal,
    Waves,
    X,
} from 'lucide-vue-next';
import { configureARFCN, GSMBand, RadioTechnology } from '@osmoweb/core/radio';
import type { MobileBand } from '@osmoweb/core/radio';
import type { JournalLogItem } from '@websdr/core/utils';
import { SdrInput, LogArea } from '@websdr/vue3-components';
import type { DropdownOptionProps } from '@websdr/vue3-components';
import { BtsInput } from '@osmoweb/vue3-components';
import type { BtsParams, BtsState } from '@osmoweb/vue3-components';
import { releaseBts, updateBts } from '@osmoweb/frontend-core/services';
import { apiUrl, apiWsUrl } from '@websdr/frontend-core/services';
import BtsControlPanel from '@/components/BtsControlPanel.vue';
import CoreOpsDeck from '@/components/CoreOpsDeck.vue';
import LteEnbDeck from '@/components/LteEnbDeck.vue';
import NemotronCopilot from '@/components/NemotronCopilot.vue';
import ObsidianTopology from '@/components/ObsidianTopology.vue';
import SignalingDeck from '@/components/SignalingDeck.vue';
import SpectrumWaterfall from '@/components/SpectrumWaterfall.vue';
import StatisticsModal from '@/components/StatisticsModal.vue';
import UsdrRficDeck from '@/components/UsdrRficDeck.vue';
import XmassControlDeck from '@/components/XmassControlDeck.vue';
import type { StatisticsValue } from '@/components/StatisticsModal.vue';
import type { RequestDeviceInfo } from '@websdr/frontend-core/webusb';
import { StreamMeter } from '@websdr/frontend-core/telemetry';
import type { StreamMeterState } from '@websdr/frontend-core/telemetry';
import {
    OsmoBtsTrx,
    RX_GAIN_DEFAULT_DB,
    RX_GAIN_MAX_DB,
    RX_GAIN_MIN_DB,
    TX_GAIN_DEFAULT_DB,
    TX_GAIN_MAX_DB,
    TX_GAIN_MIN_DB,
    clampGain,
} from '@/osmoBtsTrx';
import type { BtsStatsGroup, SpectrumFrame } from '@/osmoBtsTrx';
import type { AiStatusResult } from '@/services/aiCopilot';
import type { CoreOverviewResponse } from '@/services/coreOps';
import type { LteStateResponse } from '@/services/lte';
import {
    clearHardwareSafetyLatch,
    fetchSafetyStatus,
    triggerHardwareEstop,
} from '@/services/safety';
import type { HardwareSafetyStatus } from '@/services/safety';
import type { SignalingEvent, SignalingStatusResponse } from '@/services/signaling';
import type { UsdrStateResponse } from '@/services/usdr';
import type { XmassBoardState } from '@/services/xmass';
import { normalizeBtsStats } from '@/osmoBtsStats';
import {
    BRIGHT,
    CYAN,
    GOLD,
    GREEN,
    MUTED,
    ORANGE,
    PURPLE,
    RED,
    SD,
    SECONDARY_INK,
    SURFACE_SIDEBAR,
    SURFACE_TOPBAR,
    tintStyle,
} from '@/lib/obsidian';

type ActiveView = 'deck' | 'rf' | 'usdr' | 'core' | 'xmass' | 'lte' | 'spectrum' | 'signaling' | 'logs' | 'topology' | 'copilot';

const streamMeterData = new StreamMeter();
const osmoBtsTrx: OsmoBtsTrx = new OsmoBtsTrx({ streamMeterData });
const btsInstanceId = globalThis.crypto?.randomUUID?.() ?? `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const BTS_CONFIG_STORAGE_KEY = 'osmoweb:bts-config';
const BTS_STATS_GROUPS: BtsStatsGroup[] = ['stats', 'rate-counters', 'bts', 'trx', 'transceiver', 'websdr'];

const defaultBtsConfig: BtsParams = configureARFCN({
    technology: RadioTechnology.GSM,
    band: GSMBand.EGSM_900,
    arfcn: 975,
});

const isStoredBtsConfig = (value: unknown): value is Pick<BtsParams, 'technology' | 'band' | 'arfcn'> => {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<BtsParams>;

    return candidate.technology === RadioTechnology.GSM
        && typeof candidate.band === 'string'
        && Object.values(GSMBand).includes(candidate.band as GSMBand)
        && typeof candidate.arfcn === 'number';
};

const createBtsConfig = (config: Pick<BtsParams, 'technology' | 'band' | 'arfcn'>): BtsParams => {
    return configureARFCN({
        technology: config.technology,
        band: config.band as MobileBand,
        arfcn: config.arfcn,
    });
};

const loadBtsConfig = (): BtsParams => {
    try {
        const storedConfig = globalThis.localStorage?.getItem(BTS_CONFIG_STORAGE_KEY);
        if (!storedConfig) return defaultBtsConfig;

        const parsedConfig = JSON.parse(storedConfig);
        return isStoredBtsConfig(parsedConfig) ? createBtsConfig(parsedConfig) : defaultBtsConfig;
    } catch (error) {
        console.warn('Failed to load BTS config:', error);
        return defaultBtsConfig;
    }
};

const saveBtsConfig = (config: BtsParams) => {
    if (!isStoredBtsConfig(config)) return;

    try {
        globalThis.localStorage?.setItem(BTS_CONFIG_STORAGE_KEY, JSON.stringify({
            technology: config.technology,
            band: config.band,
            arfcn: config.arfcn,
        }));
    } catch (error) {
        console.warn('Failed to save BTS config:', error);
    }
};

// Navigation & Shell State
const sidebarCollapsed = ref(false);
const activeView = ref<ActiveView>('deck');
const opsExpanded = ref(true);
const telemetryExpanded = ref(true);
const statisticsVisible = ref(false);
const rfSafetyConfirmed = ref(false);
const isCrossOriginIsolated = computed(() => Boolean(globalThis.crossOriginIsolated));

const logArea = ref<InstanceType<typeof LogArea> | null>(null);
const spectrumRef = ref<InstanceType<typeof SpectrumWaterfall> | null>(null);
const copilotRef = ref<InstanceType<typeof NemotronCopilot> | null>(null);
const subSystems = ref<Array<DropdownOptionProps>>([]);
const subSystemsSet = new Set<string>();
const logCount = ref(0);
const recentLogLines: string[] = [];
const rxSpectrumFrame = ref<SpectrumFrame | null>(null);
const txSpectrumFrame = ref<SpectrumFrame | null>(null);
const aiStatus = ref<AiStatusResult | null>(null);
const coreOverview = ref<CoreOverviewResponse | null>(null);
const signalingSummary = ref<{
    total: number;
    status: SignalingStatusResponse | null;
    recentEvents: SignalingEvent[];
}>({ total: 0, status: null, recentEvents: [] });
const xmassState = ref<XmassBoardState | null>(null);
const lteState = ref<LteStateResponse | null>(null);
const usdrState = ref<UsdrStateResponse | null>(null);
const safetyStatus = ref<HardwareSafetyStatus | null>(null);
const safetyBusy = ref(false);
let safetyPollTimer: ReturnType<typeof setInterval> | undefined;
let xmassSpectrumWs: WebSocket | null = null;

const btsConfig = ref<BtsParams>(loadBtsConfig());
const btsState = ref<BtsState>('configured');
const device = ref<RequestDeviceInfo>({ devName: '', vendorId: 0, productId: 0 });
const rxGain = ref(RX_GAIN_DEFAULT_DB);
const txGain = ref(TX_GAIN_DEFAULT_DB);
const rxBytesReceived = ref(0);
const txBytesSent = ref(0);
const txLagSamples = ref(0);
const cloudConnected = ref(false);
const linkUp = ref(false);
const streamOverruns = ref(0);
const streamDropped = ref(0);
const streamSkipped = ref(0);
const streamRealigned = ref(0);
const usbErrors = ref(0);
const osmoBtsStats = shallowRef<StatisticsValue>({});
const osmoBusy = ref(false);
const workerReady = ref(false);
const workerInitializing = ref(true);
const osmoError = ref<string | null>(null);

// Rolling throughput delta history for KPI sparkline
const throughputHistory = ref<number[]>([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
let lastTotalBytes = 0;

const deviceSelected = computed(() => device.value.vendorId !== 0 && device.value.productId !== 0);
const btsRunning = computed(() => btsState.value === 'connected');
const btsControlDisabled = computed(() => {
    if (osmoBusy.value) return true;
    if (btsRunning.value) return false;
    return !workerReady.value || btsState.value === 'not-configured' || !deviceSelected.value;
});
const inputsDisabled = computed(() => btsRunning.value || osmoBusy.value);
const gainControlsDisabled = computed(() => osmoBusy.value);
const rxFrequency = computed(() => btsConfig.value.uplinkFrequency);
const txFrequency = computed(() => btsConfig.value.downlinkFrequency);

const formatFreqMhz = (khz?: number) => (khz === undefined ? '—' : `${(khz / 1000).toFixed(3)} MHz`);

const livePlmnLabel = computed(() => {
    const p = coreOverview.value?.plmn;
    return p && p.mcc && p.mnc ? `${p.mcc}-${p.mnc}` : '—';
});
const liveEncryptionLabel = computed(() => coreOverview.value?.plmn.encryption ?? '');
const liveEmergencyAllowed = computed<boolean | null>(() =>
    coreOverview.value ? coreOverview.value.plmn.emergencyCallsAllowed : null,
);

const heartbeatColor = computed(() => {
    if (osmoError.value || btsState.value === 'disconnected' || usbErrors.value > 0) return RED;
    if (btsRunning.value && linkUp.value) return GREEN;
    if (btsRunning.value) return CYAN;
    if (workerInitializing.value) return CYAN;
    return GOLD;
});

const heartbeatLabel = computed(() => {
    if (osmoError.value || btsState.value === 'disconnected') return 'FAULT // CHECK LOG';
    if (workerInitializing.value) return 'BOOTING WASM';
    if (btsRunning.value && cloudConnected.value) return `TX ACTIVE // ${livePlmnLabel.value}`;
    if (btsRunning.value) return 'BTS STARTING...';
    if (deviceSelected.value) return 'ARMED // STANDBY';
    return 'STANDBY // IDLE';
});

const viewMeta = computed(() => {
    switch (activeView.value) {
        case 'rf':
            return {
                title: 'RF & Transceiver Deck',
                subtitle: 'Wavelet uSDR WebUSB interface, GSM band/ARFCN tuner, live gain staging, and RF containment interlock.',
            };
        case 'usdr':
            return {
                title: 'Zero-RF Passive uSDR Spectrum & Deep RFIC Deck',
                subtitle: 'RX-only Wavelet uSDR wideband spectrum analyzer (0.1 MHz – 3.8 GHz), live 3-stage LNA/VGA1/VGA2 staging, antenna paths, and real-time thermal/PLL telemetry.',
            };
        case 'core':
            return {
                title: 'Osmocom Core & HLR Subscriber Ops',
                subtitle: 'Live 5-daemon VTY telemetry (osmo-bsc, msc, hlr, mgw, stp), HLR SIM/IMSI provisioning, and 1M-context core + RF RCA.',
            };
        case 'xmass':
            return {
                title: 'Wavelet xMASS · 8×8 MIMO Array',
                subtitle: 'PCIe 3.0 x2 4× LMS7002M array — Slot A master xmass_ctrl, silicon PA interlock (P1.RF_EN), SYSREF/LMK05318B clocking, and zero-RF calibration.',
            };
        case 'lte':
            return {
                title: '4G LTE eNodeB (srsENB · Wavelet SoapyUSDR)',
                subtitle: 'Managed srsRAN 4G eNodeB launcher, live SoapyUSDR thermal & LO sensors, 3GPP EARFCN/PRB tuner, per-UE MAC/PHY KPIs, and MAC/S1AP PCAP export.',
            };
        case 'spectrum':
            return {
                title: 'RF Spectrum & Thermal Waterfall',
                subtitle: 'Live 512-point Hann-windowed IQ FFT, peak hold, thermal waterfall, and 1-click Nemotron VL frame capture.',
            };
        case 'signaling':
            return {
                title: 'Live GSMTAP Signaling & PCAP Lens',
                subtitle: 'Real-time GSMTAP v2 (UDP :4729) & Abis OML/RSL protocol decoder, Wireshark .pcap exporter, and Nemotron VL call-flow debugger.',
            };
        case 'copilot':
            return {
                title: 'Nemotron 3.5 Super VL · RF Copilot',
                subtitle: '100% local, air-gap multimodal RF spectrum & Osmocom session analyst with human-approved gain diffs.',
            };
        case 'logs':
            return {
                title: 'Osmo-BTS Live Log Stream',
                subtitle: 'Real-time subsystem telemetry from osmo-bts-trx WebAssembly worker and Abis OML/RSL transport.',
            };
        case 'topology':
            return {
                title: '2G SDR Stack Topology',
                subtitle: 'Live dataflow across Wavelet uSDR, browser WASM Pthreads, hardened NestJS WebSocket bridge, and Docker Osmocom core.',
            };
        default:
            return {
                title: 'OSMOTRON Control Deck',
                subtitle: 'Valentine RF Multi-RAT Cellular & Wavelet SDR Instrument Panel — 2G GSM, 4G LTE, xMASS 8×8, Passive RFIC, and Local Nemotron VL.',
            };
    }
});

const btsStatistics = computed<StatisticsValue>(() => ({
    state: {
        bts: btsState.value,
        running: btsRunning.value,
        workerReady: workerReady.value,
        linkUp: linkUp.value,
        cloudConnected: cloudConnected.value,
        busy: osmoBusy.value,
        error: osmoError.value,
    },
    device: {
        selected: deviceSelected.value,
        name: device.value.devName || 'not selected',
        vendorId: device.value.vendorId,
        productId: device.value.productId,
    },
    radio: {
        technology: btsConfig.value.technology ?? 'not configured',
        band: btsConfig.value.band ?? 'not configured',
        arfcn: btsConfig.value.arfcn ?? null,
        rxGainDb: rxGain.value,
        txGainDb: txGain.value,
        frequencies: {
            rxKhz: rxFrequency.value ?? null,
            txKhz: txFrequency.value ?? null,
        },
    },
    traffic: {
        rx: {
            bytesReceived: rxBytesReceived.value,
        },
        tx: {
            bytesSent: txBytesSent.value,
            lagBehindRxSamples: txLagSamples.value,
        },
    },
    telemetry: {
        linkUp: linkUp.value,
        overruns: streamOverruns.value,
        dropped: streamDropped.value,
        skipped: streamSkipped.value,
        realigned: streamRealigned.value,
        usbErrors: usbErrors.value,
    },
    osmoBts: osmoBtsStats.value,
}));

const handleBtsUpdate = (config: BtsParams) => {
    btsConfig.value = config;
    saveBtsConfig(config);
    btsState.value = 'configured';
};

const handleRxGainUpdate = async (value: number) => {
    const clamped = clampGain(value, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
    rxGain.value = clamped;
    try {
        await osmoBtsTrx.setRxGain(clamped);
    } catch (error) {
        osmoError.value = `Failed to set RX gain: ${error instanceof Error ? error.message : String(error)}`;
        console.error('Failed to set RX gain:', error);
    }
};

const handleTxGainUpdate = async (value: number) => {
    const clamped = clampGain(value, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
    txGain.value = clamped;
    try {
        await osmoBtsTrx.setTxGain(clamped);
    } catch (error) {
        osmoError.value = `Failed to set TX gain: ${error instanceof Error ? error.message : String(error)}`;
        console.error('Failed to set TX gain:', error);
    }
};

const getBtsUpdatePayload = () => {
    const { technology, band, arfcn } = btsConfig.value;
    if (technology !== RadioTechnology.GSM) {
        throw new Error('Only GSM BTS configuration is supported');
    }
    if (!band || !Object.values(GSMBand).includes(band as GSMBand)) {
        throw new Error('Select a GSM band');
    }
    if (typeof arfcn !== 'number') {
        throw new Error('Select an ARFCN');
    }
    return {
        instanceId: btsInstanceId,
        band: band as GSMBand,
        arfcn,
    };
};

const releaseCurrentBts = async () => {
    try {
        await releaseBts(btsInstanceId);
    } catch (error) {
        console.warn('Failed to release BTS:', error);
    }
};

const releaseCurrentBtsKeepalive = () => {
    try {
        void fetch(apiUrl('/api/v1/osmo/bts'), {
            method: 'DELETE',
            keepalive: true,
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ instanceId: btsInstanceId }),
        }).catch(() => { /* best effort on page unload */ });
    } catch {
        // Ignore errors during tab unload
    }
};

const stopAndReleaseBts = async () => {
    await osmoBtsTrx.stop();
    await releaseCurrentBts();
    btsState.value = 'configured';
};

const handlePageHide = () => {
    if (!btsRunning.value) return;
    void osmoBtsTrx.stop().catch(error => console.warn('Failed to stop BTS on pagehide:', error));
    releaseCurrentBtsKeepalive();
};

const handleBtsToggle = async () => {
    if (btsControlDisabled.value) return;

    osmoBusy.value = true;
    osmoError.value = null;

    let btsAllocated = false;
    const wasRunning = btsRunning.value;
    try {
        if (wasRunning) {
            await stopAndReleaseBts();
        } else {
            streamMeterData.reset();
            lastTotalBytes = 0;
            throughputHistory.value = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            const bts = await updateBts(getBtsUpdatePayload());
            btsAllocated = true;
            await osmoBtsTrx.configure({
                vendorId: device.value.vendorId,
                productId: device.value.productId,
                btsConfig: bts,
                rxGain: rxGain.value,
                txGain: txGain.value,
            });
            await osmoBtsTrx.start();
            btsState.value = 'connected';
        }
    } catch (error) {
        osmoError.value = error instanceof Error ? error.message : String(error);
        btsState.value = 'disconnected';
        console.error('BTS toggle failed:', error);
        try {
            await osmoBtsTrx.stop();
        } catch (stopErr) {
            console.warn('Rollback stop failed:', stopErr);
        }
        if (btsAllocated || wasRunning) {
            await releaseCurrentBts();
        }
    } finally {
        osmoBusy.value = false;
    }
};

let num = 0;

function addSubSystem(subSystem: string) {
    if (!subSystemsSet.has(subSystem)) {
        subSystemsSet.add(subSystem);
        subSystems.value.push({ value: subSystem, label: subSystem });
    }
}

const addLineToLogArea = (log: JournalLogItem) => {
    const logkey = { key: num++, log: log };
    logCount.value = num;
    addSubSystem(log.subSystem);
    logArea.value?.addLogItem(logkey);
    const formatted = `[${log.logLevel}] ${log.subSystem}: ${log.message}`;
    recentLogLines.push(formatted);
    if (recentLogLines.length > 120) {
        recentLogLines.shift();
    }
};

const handleSpectrumFrame = (frame: SpectrumFrame) => {
    if (frame.channel === 'rx') {
        rxSpectrumFrame.value = frame;
    } else {
        txSpectrumFrame.value = frame;
    }
};

const captureWaterfallSnapshot = (): string => {
    return spectrumRef.value?.captureCompositePng() ?? '';
};

const buildAiTelemetry = () => {
    const activeSpec = spectrumRef.value?.getActiveFrame() ?? rxSpectrumFrame.value ?? txSpectrumFrame.value;
    return {
        radio: {
            technology: btsConfig.value.technology ?? 'GSM',
            band: btsConfig.value.band ?? 'EGSM_900',
            arfcn: btsConfig.value.arfcn ?? null,
            rxFrequencyKhz: rxFrequency.value ?? null,
            txFrequencyKhz: txFrequency.value ?? null,
            rxGainDb: rxGain.value,
            txGainDb: txGain.value,
            deviceSelected: deviceSelected.value,
            deviceName: device.value.devName || 'unselected',
            btsState: btsState.value,
            running: btsRunning.value,
        },
        spectrum: activeSpec
            ? {
                channel: activeSpec.channel,
                source: activeSpec.source,
                centerFreqHz: activeSpec.centerFreqHz,
                sampleRateHz: activeSpec.sampleRateHz,
                peakDbfs: Number(activeSpec.peakDbfs.toFixed(2)),
                rmsDbfs: Number(activeSpec.rmsDbfs.toFixed(2)),
                noiseFloorDbfs: Number(activeSpec.noiseFloorDbfs.toFixed(2)),
                snrDb: Number(activeSpec.snrDb.toFixed(2)),
                dcOffsetDbfs: Number(activeSpec.dcOffsetDbfs.toFixed(2)),
                clipCount: activeSpec.clipCount,
            }
            : { status: 'no_iq_frame_yet' },
        streamMeter: {
            linkUp: linkUp.value,
            cloudConnected: cloudConnected.value,
            rxBytesReceived: rxBytesReceived.value,
            txBytesSent: txBytesSent.value,
            txLagSamples: txLagSamples.value,
            overruns: streamOverruns.value,
            dropped: streamDropped.value,
            skipped: streamSkipped.value,
            realigned: streamRealigned.value,
            usbErrors: usbErrors.value,
        },
        recentLogs: recentLogLines.slice(-100),
        osmoBtsStats: (osmoBtsStats.value && typeof osmoBtsStats.value === 'object' && !Array.isArray(osmoBtsStats.value))
            ? (osmoBtsStats.value as Record<string, unknown>)
            : {},
        ...(xmassState.value ? { xmass: xmassState.value as unknown as Record<string, unknown> } : {}),
        ...(coreOverview.value ? { coreOps: coreOverview.value as unknown as Record<string, unknown> } : {}),
        ...(lteState.value ? { lte: lteState.value as unknown as Record<string, unknown> } : {}),
        ...(usdrState.value ? { usdrRfic: usdrState.value as unknown as Record<string, unknown> } : {}),
        ...(signalingSummary.value.recentEvents.length > 0
            ? {
                signaling: {
                    stats: signalingSummary.value.status?.stats ?? null,
                    recentEvents: signalingSummary.value.recentEvents.slice(-40).map((e) => ({
                        seq: e.seq,
                        source: e.source,
                        dir: e.direction,
                        ch: e.channel,
                        proto: e.protocol,
                        msg: e.messageType,
                        summary: e.summary,
                        arfcn: e.arfcn,
                        ts: e.timeslot,
                        rssi: e.signalDbm,
                        snr: e.snrDb,
                        imsi: e.imsi,
                        cause: e.cause,
                    })),
                },
            }
            : {}),
    };
};

const disconnectXmassSpectrumWs = () => {
    if (xmassSpectrumWs) {
        try {
            xmassSpectrumWs.close();
        } catch {
            // ignore
        }
        xmassSpectrumWs = null;
    }
};

const handleXmassSpectrumChange = (active: boolean) => {
    if (!active) {
        disconnectXmassSpectrumWs();
        return;
    }
    if (xmassSpectrumWs && (xmassSpectrumWs.readyState === WebSocket.OPEN || xmassSpectrumWs.readyState === WebSocket.CONNECTING)) {
        return;
    }
    const ws = new WebSocket(apiWsUrl('/wsdr/spectrum'));
    ws.onmessage = (evt) => {
        try {
            const msg = JSON.parse(String(evt.data));
            if (msg?.type === 'SPECTRUM_FRAME' && msg.frame && Array.isArray(msg.frame.binsDb)) {
                handleSpectrumFrame({
                    ...msg.frame,
                    binsDb: new Float32Array(msg.frame.binsDb),
                });
            }
        } catch {
            // ignore malformed WS frames
        }
    };
    ws.onclose = () => {
        if (xmassSpectrumWs === ws) {
            xmassSpectrumWs = null;
        }
    };
    xmassSpectrumWs = ws;
};

const handleXmassCalVlAudit = (board: XmassBoardState) => {
    xmassState.value = board;
    const snap = captureWaterfallSnapshot();
    activeView.value = 'copilot';
    copilotRef.value?.triggerCustomAnalysis(
        'Audit the Wavelet xMASS 8x8 pre-flight zero-RF calibration table, Slot A xmass_ctrl P0/P1 registers, LMK05318B/SYSREF sync, PCIe 3.0 x2 bandwidth budget, and waterfall snapshot. Flag any gain skew, phase offset anomalies, bus oversubscription, or unsafe PA/calibration combinations.',
        snap || undefined,
    );
};

const handleLteVlAudit = (lte: LteStateResponse) => {
    lteState.value = lte;
    const snap = captureWaterfallSnapshot();
    activeView.value = 'copilot';
    copilotRef.value?.triggerCustomAnalysis(
        'Perform a 4G LTE (srsRAN srsenb + Wavelet SoapyUSDR) RF & RAN Root-Cause Analysis on the attached LTE eNodeB state, Wavelet SoapyUSDR board sensors (temperature, clock/LO lock, USB/PCIe link throughput), S1-C MME/EPC connectivity, RF late/underflow/overflow counters, per-UE CQI/MCS/BLER/SNR KPIs, and recent srsenb logs.',
        snap || undefined,
    );
};

const handleUsdrRficVlAudit = (usdr: UsdrStateResponse) => {
    usdrState.value = usdr;
    const snap = captureWaterfallSnapshot();
    activeView.value = 'copilot';
    copilotRef.value?.triggerCustomAnalysis(
        'Audit the Wavelet uSDR Zero-RF Passive RX spectrum/waterfall snapshot and Deep RFIC hardware state (board temperature, CGEN/REF/LO lock, 3-stage LNA/VGA1/VGA2 gain staging, antenna path, DC removal, peak/noise-floor/SNR, ADC clips, and carrier/spur features visible in the waterfall). Recommend optimal RX gain staging or antenna path adjustments if needed.',
        snap || undefined,
    );
};

const handleCoreVlAudit = (ov: CoreOverviewResponse) => {
    coreOverview.value = ov;
    const snap = captureWaterfallSnapshot();
    activeView.value = 'copilot';
    copilotRef.value?.triggerCustomAnalysis(
        'Perform a cross-layer Osmocom Core + RF Root-Cause Analysis across osmo-bsc, osmo-msc, osmo-hlr, osmo-mgw, osmo-stp, BTS OML/NM states, provisioned HLR subscriber count/auth profiles, recent osmo-bts-trx logs, and the attached RF waterfall snapshot. Identify any core attach blockers, OML/RSL link faults, HLR auth mismatches, or RF gain issues.',
        snap || undefined,
    );
};

const handleSignalingVlAudit = (payload: { status: SignalingStatusResponse | null; events: SignalingEvent[] }) => {
    signalingSummary.value = {
        total: payload.status?.stats.totalCaptured ?? payload.events.length,
        status: payload.status,
        recentEvents: payload.events,
    };
    const snap = captureWaterfallSnapshot();
    activeView.value = 'copilot';
    copilotRef.value?.triggerCustomAnalysis(
        'Perform a 3GPP Layer 2 / Layer 3 GSMTAP & Abis Call-Flow Root-Cause Analysis on the attached signaling trace, Osmocom core state, and RF waterfall snapshot. Walk through the attach/RACH/Mobility/USSD/SMS sequence step-by-step and diagnose any Location Update rejects, auth mismatches, RACH failures, or RF gain anomalies.',
        snap || undefined,
    );
};

const handleSnapAnalyze = (payload: { imageDataUrl: string; frame: SpectrumFrame | null }) => {
    activeView.value = 'copilot';
    copilotRef.value?.triggerSnapAnalysis(payload.imageDataUrl);
};

const handleWorkerParameterChange = (param: string, value: unknown) => {
    if (param === 'worker_started') {
        workerReady.value = Boolean(value);
    } else if (param === 'rx_gain' && typeof value === 'number') {
        rxGain.value = clampGain(value, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
    } else if (param === 'tx_gain' && typeof value === 'number') {
        txGain.value = clampGain(value, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
    } else if ((param === 'last_error' || param === 'error' || param === 'usb_error') && value) {
        osmoError.value = typeof value === 'string' ? value : JSON.stringify(value);
        if (btsRunning.value) {
            btsState.value = 'disconnected';
        }
    }
};

const handleWorkerError = (error: Error) => {
    workerReady.value = false;
    osmoError.value = error.message || String(error);
    if (btsRunning.value) {
        btsState.value = 'disconnected';
        void releaseCurrentBts();
    }
};

const handleStreamMeterUpdate = (state: Readonly<StreamMeterState>) => {
    linkUp.value = state.is_up;
    cloudConnected.value = state.cloud_is_up;
    rxBytesReceived.value = state.downloaded;
    txBytesSent.value = state.uploaded;
    txLagSamples.value = state.wr_ahead_avg;
    streamOverruns.value = state.overrun;
    streamDropped.value = state.dropped;
    streamSkipped.value = state.skipped;
    streamRealigned.value = state.realigned;
    usbErrors.value = state.errors;

    const totalNow = state.downloaded + state.uploaded;
    const delta = Math.max(0, totalNow - lastTotalBytes);
    lastTotalBytes = totalNow;
    throughputHistory.value = [...throughputHistory.value.slice(-19), delta];
};

let unsubscribeStreamMeter: (() => void) | undefined;
let btsStatsInterval: ReturnType<typeof setInterval> | undefined;
let btsStatsPollingInFlight = false;

const refreshBtsStats = async () => {
    if (!btsRunning.value || btsStatsPollingInFlight) return;
    btsStatsPollingInFlight = true;
    try {
        const entries: Array<readonly [BtsStatsGroup, StatisticsValue]> = [];
        for (const group of BTS_STATS_GROUPS) {
            if (!btsRunning.value) return;
            try {
                const raw = await osmoBtsTrx.getBtsStats(group);
                if (!btsRunning.value) return;
                entries.push([group, normalizeBtsStats(group, raw)]);
            } catch (error) {
                if (!btsRunning.value) return;
                entries.push([group, error instanceof Error ? error.message : String(error)]);
            }
        }
        if (btsRunning.value) {
            osmoBtsStats.value = Object.fromEntries(entries);
        }
    } finally {
        btsStatsPollingInFlight = false;
    }
};

const stopBtsStatsPolling = () => {
    if (btsStatsInterval !== undefined) {
        clearInterval(btsStatsInterval);
        btsStatsInterval = undefined;
    }
};

const startBtsStatsPolling = () => {
    stopBtsStatsPolling();
    void refreshBtsStats();
    btsStatsInterval = setInterval(() => void refreshBtsStats(), 2000);
};

const size = ref<'small' | 'medium' | 'large'>('medium');

watch(device, (newValue) => {
    if (newValue.vendorId !== 0 && newValue.productId !== 0) {
        osmoBtsTrx.configure({
            vendorId: newValue.vendorId,
            productId: newValue.productId,
        }).catch(error => {
            osmoError.value = error instanceof Error ? error.message : String(error);
            console.error('Failed to configure WebUSB device:', error);
        });
    }
}, { deep: true });

watch(btsRunning, (running) => {
    if (running) {
        startBtsStatsPolling();
    } else {
        stopBtsStatsPolling();
        osmoBtsStats.value = {};
    }
});

async function refreshSafetyStatus() {
    try {
        safetyStatus.value = await fetchSafetyStatus();
    } catch {
        // ignore transient poll failures
    }
}

async function handleHardwareEstop() {
    if (safetyBusy.value) return;
    safetyBusy.value = true;
    try {
        if (btsRunning.value) {
            await stopAndReleaseBts();
        }
        safetyStatus.value = await triggerHardwareEstop('Operator triggered Top-Bar Hardware E-STOP');
    } catch (err) {
        osmoError.value = err instanceof Error ? err.message : String(err);
    } finally {
        safetyBusy.value = false;
    }
}

async function handleClearSafetyLatch() {
    if (safetyBusy.value) return;
    safetyBusy.value = true;
    try {
        safetyStatus.value = await clearHardwareSafetyLatch();
    } catch (err) {
        osmoError.value = err instanceof Error ? err.message : String(err);
    } finally {
        safetyBusy.value = false;
    }
}

onMounted(() => {
    void refreshSafetyStatus();
    safetyPollTimer = setInterval(() => void refreshSafetyStatus(), 5000);
    unsubscribeStreamMeter = streamMeterData.subscribe(handleStreamMeterUpdate);
    osmoBtsTrx.onLogItem = addLineToLogArea;
    osmoBtsTrx.onParameterChange = handleWorkerParameterChange;
    osmoBtsTrx.onError = handleWorkerError;
    osmoBtsTrx.onSpectrumFrame = handleSpectrumFrame;
    window.addEventListener('pagehide', handlePageHide);
    workerInitializing.value = true;
    workerReady.value = false;
    osmoBtsTrx.reinitialize()
        .then(() => {
            workerReady.value = osmoBtsTrx.workerReady;
        })
        .catch(error => {
            workerReady.value = false;
            osmoError.value = `WASM worker initialization failed: ${error instanceof Error ? error.message : String(error)}`;
            btsState.value = 'disconnected';
            console.error('Failed to initialize Osmo BTS TRX:', error);
        })
        .finally(() => {
            workerInitializing.value = false;
        });
});

onBeforeUnmount(() => {
    if (safetyPollTimer !== undefined) {
        clearInterval(safetyPollTimer);
        safetyPollTimer = undefined;
    }
    disconnectXmassSpectrumWs();
    unsubscribeStreamMeter?.();
    stopBtsStatsPolling();
    window.removeEventListener('pagehide', handlePageHide);
    osmoBtsTrx.onLogItem = undefined;
    osmoBtsTrx.onParameterChange = undefined;
    osmoBtsTrx.onError = undefined;
    osmoBtsTrx.onSpectrumFrame = undefined;
    if (btsRunning.value) {
        releaseCurrentBtsKeepalive();
    }
    void osmoBtsTrx.destroy();
});

const navBtnStyle = (view: ActiveView) =>
    activeView.value === view
        ? { background: 'oklch(0.769 0.108 85.805 / 15%)', color: GOLD }
        : { color: 'oklch(0.7 0.005 260)' };
</script>

<template>
    <div class="flex h-screen overflow-hidden" style="background: oklch(0.05 0 0)">
        <!-- Collapsible Obsidian Left Sidebar (260px <-> 64px) -->
        <aside
            class="shrink-0 flex flex-col justify-between overflow-hidden select-none"
            :style="{
                width: sidebarCollapsed ? '64px' : '260px',
                background: SURFACE_SIDEBAR,
                borderRight: '1px solid oklch(1 0 0 / 8%)',
                transition: 'width 300ms cubic-bezier(0.4, 0, 0.2, 1)',
            }"
        >
            <div class="flex flex-col min-h-0 flex-1">
                <!-- Brand Header (h-16) -->
                <div
                    class="h-16 px-3.5 flex items-center gap-3 shrink-0"
                    style="border-bottom: 1px solid oklch(1 0 0 / 8%)"
                >
                    <div
                        class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                        :style="tintStyle(GOLD, 15, 30)"
                    >
                        <Radio class="w-4 h-4" />
                    </div>
                    <div v-if="!sidebarCollapsed" class="min-w-0 overflow-hidden">
                        <div class="text-sm font-bold tracking-wider gradient-text truncate">
                            OSMOTRON
                        </div>
                        <div class="text-[10px] font-mono uppercase tracking-widest truncate" :style="{ color: MUTED }">
                            BY VALENTINE RF
                        </div>
                    </div>
                </div>

                <!-- Live Heartbeat Strip -->
                <div
                    class="px-3.5 py-2.5 flex items-center gap-2.5 shrink-0"
                    style="border-bottom: 1px solid oklch(1 0 0 / 8%)"
                >
                    <span class="relative flex h-2.5 w-2.5 shrink-0" :class="{ 'mx-auto': sidebarCollapsed }">
                        <span
                            v-if="btsRunning || workerInitializing"
                            class="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75"
                            :style="{ background: heartbeatColor }"
                        />
                        <span
                            class="relative inline-flex rounded-full h-2.5 w-2.5"
                            :style="{ background: heartbeatColor }"
                        />
                    </span>
                    <div v-if="!sidebarCollapsed" class="min-w-0 flex-1">
                        <div
                            class="text-[10px] font-mono font-semibold tracking-wider truncate"
                            :style="{ color: heartbeatColor }"
                        >
                            {{ heartbeatLabel }}
                        </div>
                        <div class="text-[10px] font-mono truncate" :style="{ color: MUTED }">
                            {{ deviceSelected ? (device.devName || 'USB 3727:1001') : 'No USB device bound' }}
                        </div>
                    </div>
                </div>

                <!-- Accordion Navigation Groups -->
                <nav class="flex-1 overflow-y-auto px-2 py-3 space-y-4" aria-label="Primary navigation">
                    <!-- Section 01: OPERATIONS -->
                    <div class="space-y-1">
                        <button
                            v-if="!sidebarCollapsed"
                            type="button"
                            class="w-full flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-widest"
                            style="color: oklch(0.5 0.01 260)"
                            @click="opsExpanded = !opsExpanded"
                        >
                            <span>Operations</span>
                            <ChevronDown
                                class="w-3 h-3 transition-transform duration-200"
                                :style="{ transform: opsExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }"
                            />
                        </button>

                        <div v-show="sidebarCollapsed || opsExpanded" class="space-y-0.5">
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'deck' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('deck')"
                                title="Control Deck"
                                @click="activeView = 'deck'"
                            >
                                <Gauge class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Control Deck</span>
                                <span
                                    v-if="!sidebarCollapsed && btsRunning"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(GREEN, 14, 30)"
                                >
                                    TX
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'rf' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('rf')"
                                title="RF & Transceiver"
                                @click="activeView = 'rf'"
                            >
                                <SlidersHorizontal class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">RF &amp; Transceiver</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full tabular-nums"
                                    :style="tintStyle(GOLD, 12, 24)"
                                >
                                    {{ btsConfig.arfcn ?? '—' }}
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'usdr' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('usdr')"
                                title="Zero-RF Passive uSDR RX & Deep RFIC Deck"
                                @click="activeView = 'usdr'"
                            >
                                <Cpu class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">uSDR RX &amp; RFIC</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(
                                        usdrState?.status === 'streaming'
                                            ? GREEN
                                            : usdrState?.status === 'error'
                                                ? RED
                                                : CYAN,
                                        12,
                                        26,
                                    )"
                                >
                                    {{ usdrState?.status === 'streaming' ? 'RX' : '0-TX' }}
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'core' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('core')"
                                title="Osmocom Core & HLR SIMs"
                                @click="activeView = 'core'"
                            >
                                <Database class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Core &amp; SIMs</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full tabular-nums"
                                    :style="tintStyle(
                                        coreOverview
                                            ? (coreOverview.onlineCount === coreOverview.totalCount ? GREEN : (coreOverview.onlineCount > 0 ? ORANGE : RED))
                                            : MUTED,
                                        12,
                                        26,
                                    )"
                                >
                                    {{ coreOverview ? `${coreOverview.onlineCount}/${coreOverview.totalCount}` : '—' }}
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'xmass' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('xmass')"
                                title="Wavelet xMASS 8×8 Array"
                                @click="activeView = 'xmass'"
                            >
                                <Layers class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">xMASS 8&times;8 Array</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(GOLD, 12, 26)"
                                >
                                    8&times;8
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'lte' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('lte')"
                                title="4G LTE eNodeB (srsenb)"
                                @click="activeView = 'lte'"
                            >
                                <RadioTower class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">4G LTE (srsENB)</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(
                                        lteState?.status === 'running'
                                            ? (lteState.rfRadiating ? GREEN : CYAN)
                                            : lteState?.status === 'error'
                                                ? RED
                                                : MUTED,
                                        12,
                                        26,
                                    )"
                                >
                                    {{ lteState?.status === 'running' ? (lteState.rfRadiating ? 'TX' : 'ZMQ') : '4G' }}
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'logs' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('logs')"
                                title="BTS Log Stream"
                                @click="activeView = 'logs'"
                            >
                                <Terminal class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">BTS Log Stream</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full tabular-nums"
                                    :style="tintStyle(CYAN, 12, 24)"
                                >
                                    {{ logCount }}
                                </span>
                            </button>
                        </div>
                    </div>

                    <!-- Section 02: TELEMETRY -->
                    <div class="space-y-1">
                        <button
                            v-if="!sidebarCollapsed"
                            type="button"
                            class="w-full flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-widest"
                            style="color: oklch(0.5 0.01 260)"
                            @click="telemetryExpanded = !telemetryExpanded"
                        >
                            <span>Telemetry</span>
                            <ChevronDown
                                class="w-3 h-3 transition-transform duration-200"
                                :style="{ transform: telemetryExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }"
                            />
                        </button>

                        <div v-show="sidebarCollapsed || telemetryExpanded" class="space-y-0.5">
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'spectrum' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('spectrum')"
                                title="Spectrum & Waterfall"
                                @click="activeView = 'spectrum'"
                            >
                                <Waves class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Spectrum &amp; Waterfall</span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'signaling' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('signaling')"
                                title="Signaling & PCAP"
                                @click="activeView = 'signaling'"
                            >
                                <FileCode2 class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Signaling &amp; PCAP</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full tabular-nums"
                                    :style="tintStyle(signalingSummary.total > 0 ? GREEN : CYAN, 12, 26)"
                                >
                                    {{ signalingSummary.total }}
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'copilot' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="activeView === 'copilot'
                                    ? { background: 'oklch(0.65 0.18 300 / 16%)', color: PURPLE }
                                    : { color: 'oklch(0.7 0.005 260)' }"
                                title="Nemotron VL RF Copilot"
                                @click="activeView = 'copilot'"
                            >
                                <Sparkles class="w-4 h-4 shrink-0" :style="{ color: PURPLE }" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">RF Copilot (VL)</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(PURPLE, 14, 30)"
                                >
                                    120B
                                </span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs"
                                :class="[activeView === 'topology' ? 'font-medium' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('topology')"
                                title="Stack Topology"
                                @click="activeView = 'topology'"
                            >
                                <Network class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Stack Topology</span>
                            </button>

                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs font-normal"
                                :class="sidebarCollapsed ? 'justify-center' : ''"
                                style="color: oklch(0.7 0.005 260)"
                                title="Inspect Statistics"
                                @click="statisticsVisible = true"
                            >
                                <BarChart3 class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Live Statistics</span>
                            </button>
                        </div>
                    </div>
                </nav>
            </div>

            <!-- Sidebar Footer Collapse Button -->
            <div class="p-2 shrink-0" style="border-top: 1px solid oklch(1 0 0 / 8%)">
                <button
                    type="button"
                    class="w-full flex items-center justify-center gap-2 py-1.5 px-2 rounded text-[11px] font-mono transition-colors hover:bg-white/[0.04]"
                    :style="{ color: MUTED }"
                    :aria-label="sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'"
                    @click="sidebarCollapsed = !sidebarCollapsed"
                >
                    <ChevronRight v-if="sidebarCollapsed" class="w-4 h-4" />
                    <template v-else>
                        <ChevronLeft class="w-4 h-4" />
                        <span>Collapse Rail</span>
                    </template>
                </button>
            </div>
        </aside>

        <!-- Right Pane: Persistent Top Telemetry Bar + Main Grid Canvas -->
        <div class="flex-1 flex flex-col min-w-0 overflow-hidden">
            <!-- Persistent Top Telemetry Header (min-h-12 / 48px) -->
            <header
                class="min-h-12 px-4 py-2 flex flex-wrap items-center justify-between gap-3 shrink-0"
                :style="{
                    background: SURFACE_TOPBAR,
                    borderBottom: '1px solid oklch(1 0 0 / 8%)',
                }"
            >
                <!-- Left Live Monospace Telemetry Counters -->
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
                    <div class="flex items-center gap-1.5">
                        <span class="uppercase tracking-wider text-[10px]" :style="{ color: MUTED }">DL</span>
                        <span class="font-mono font-semibold tabular-nums" :style="{ color: CYAN }">
                            {{ formatFreqMhz(txFrequency) }}
                        </span>
                    </div>
                    <div class="flex items-center gap-1.5">
                        <span class="uppercase tracking-wider text-[10px]" :style="{ color: MUTED }">UL</span>
                        <span class="font-mono font-semibold tabular-nums" :style="{ color: CYAN }">
                            {{ formatFreqMhz(rxFrequency) }}
                        </span>
                    </div>
                    <div class="flex items-center gap-1.5">
                        <span class="uppercase tracking-wider text-[10px]" :style="{ color: MUTED }">LINK</span>
                        <span
                            class="font-mono font-semibold tabular-nums"
                            :style="{ color: linkUp ? GREEN : MUTED }"
                        >
                            {{ linkUp ? 'UP' : 'DOWN' }}
                        </span>
                    </div>
                    <div class="flex items-center gap-1.5">
                        <span class="uppercase tracking-wider text-[10px]" :style="{ color: MUTED }">CLOUD</span>
                        <span
                            class="font-mono font-semibold tabular-nums"
                            :style="{ color: cloudConnected ? GREEN : MUTED }"
                        >
                            {{ cloudConnected ? 'ONLINE' : 'STANDBY' }}
                        </span>
                    </div>
                    <div class="flex items-center gap-1.5">
                        <span class="uppercase tracking-wider text-[10px]" :style="{ color: MUTED }">USB ERR</span>
                        <span
                            class="font-mono font-semibold tabular-nums"
                            :style="{ color: usbErrors > 0 ? RED : GREEN }"
                        >
                            {{ usbErrors }}
                        </span>
                    </div>
                </div>

                <!-- Right Scope & Compliance Micro-Badges -->
                <div class="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono tabular-nums transition-colors hover:brightness-110"
                        :style="tintStyle(
                            coreOverview
                                ? (coreOverview.onlineCount === coreOverview.totalCount ? GREEN : (coreOverview.onlineCount > 0 ? ORANGE : RED))
                                : MUTED,
                            12,
                            26,
                        )"
                        title="Open Osmocom Core & HLR Subscriber Ops"
                        @click="activeView = 'core'"
                    >
                        <span
                            class="w-1.5 h-1.5 rounded-full"
                            :style="{
                                background: coreOverview
                                    ? (coreOverview.onlineCount === coreOverview.totalCount ? GREEN : (coreOverview.onlineCount > 0 ? ORANGE : RED))
                                    : MUTED,
                            }"
                        />
                        <span>CORE {{ coreOverview ? `${coreOverview.onlineCount}/${coreOverview.totalCount}` : 'VTY' }}</span>
                    </button>
                    <button
                        type="button"
                        class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono transition-colors hover:brightness-110"
                        :style="tintStyle(aiStatus?.reachable ? PURPLE : MUTED, 12, 26)"
                        :title="aiStatus?.reachable ? `Connected: ${aiStatus.model}` : 'Click to configure Nemotron VL endpoint'"
                        @click="activeView = 'copilot'"
                    >
                        <span
                            class="w-1.5 h-1.5 rounded-full"
                            :style="{ background: aiStatus?.reachable ? GREEN : MUTED }"
                        />
                        <span>VL 120B: {{ aiStatus?.reachable ? 'ONLINE' : 'STANDBY' }}</span>
                    </button>
                    <span
                        class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono"
                        :style="tintStyle(isCrossOriginIsolated ? CYAN : ORANGE, 10, 22)"
                    >
                        <Cpu class="w-3 h-3" />
                        {{ isCrossOriginIsolated ? 'COOP/COEP' : 'NO SAB' }}
                    </span>
                    <span
                        class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono"
                        :style="tintStyle(liveEmergencyAllowed ? RED : (liveEmergencyAllowed === false ? GREEN : MUTED), 10, 22)"
                    >
                        <ShieldCheck class="w-3 h-3" />
                        RACH EMERG: {{ liveEmergencyAllowed === null ? '—' : (liveEmergencyAllowed ? '1' : '0') }}
                    </span>
                    <span
                        class="px-2.5 py-0.5 rounded text-[10px] font-mono font-semibold"
                        :style="tintStyle(GOLD, 10, 22)"
                    >
                        PLMN {{ livePlmnLabel }}
                    </span>
                    <span
                        v-if="safetyStatus?.safeRxOnly"
                        class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold"
                        :style="tintStyle(GREEN, 14, 30)"
                        title="OSMOTRON_SAFE_RX_ONLY=true — All hardware TX paths & P1.RF_EN hard-locked OFF at backend firewall"
                    >
                        <ShieldCheck class="w-3 h-3" />
                        RX-ONLY LOCK
                    </span>
                    <button
                        v-if="safetyStatus && (safetyStatus.estopLatched || safetyStatus.thermalTripped)"
                        type="button"
                        class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-[10px] font-mono font-bold pulse-critical hover:brightness-110 disabled:opacity-50"
                        :style="tintStyle(RED, 22, 48)"
                        :disabled="safetyBusy"
                        :title="safetyStatus.tripReason || 'Hardware safety latched — click to clear when safe'"
                        @click="handleClearSafetyLatch"
                    >
                        <AlertTriangle class="w-3 h-3" />
                        CLEAR E-STOP
                    </button>
                    <button
                        v-else
                        type="button"
                        class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-[10px] font-mono font-bold hover:brightness-110 disabled:opacity-50"
                        :style="tintStyle(RED, 16, 36)"
                        :disabled="safetyBusy"
                        title="Hardware E-STOP: immediately kill all RF TX/RX processes and lock xMASS P1.RF_EN = OFF"
                        @click="handleHardwareEstop"
                    >
                        <AlertTriangle class="w-3 h-3" />
                        E-STOP
                    </button>
                </div>
            </header>

            <!-- Main Scroll Canvas (.grid-pattern) -->
            <main class="flex-1 overflow-y-auto grid-pattern">
                <div class="max-w-[1920px] mx-auto p-4 lg:p-6 space-y-4">
                    <!-- Page Hero Header -->
                    <div class="glass-card gold-accent-top p-5 stagger-item">
                        <div class="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                            <div>
                                <div class="flex items-center gap-2.5 flex-wrap">
                                    <h1 class="text-2xl font-bold tracking-tight gradient-text">
                                        {{ viewMeta.title }}
                                    </h1>
                                    <span class="status-pill font-mono" :style="tintStyle(PURPLE, 12, 26)">
                                        WASM PTHREADS
                                    </span>
                                    <span class="status-pill font-mono" :style="tintStyle(CYAN, 10, 24)">
                                        OSMUX ONLY
                                    </span>
                                </div>
                                <p class="text-xs mt-1 max-w-2xl" :style="{ color: MUTED }">
                                    {{ viewMeta.subtitle }}
                                </p>
                            </div>
                            <div class="flex items-center gap-2 shrink-0">
                                <button
                                    type="button"
                                    class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-[11px] font-semibold"
                                    @click="statisticsVisible = true"
                                >
                                    <Activity class="w-3.5 h-3.5" />
                                    BTS Telemetry
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- Hardware E-STOP / Thermal Cutoff Latched Banner -->
                    <div
                        v-if="safetyStatus && (safetyStatus.estopLatched || safetyStatus.thermalTripped)"
                        class="rounded-lg px-4 py-3 flex items-center justify-between gap-3 pulse-critical"
                        role="alert"
                        :style="tintStyle(RED, 18, 44)"
                    >
                        <div class="flex items-center gap-2.5 text-xs font-mono min-w-0">
                            <AlertTriangle class="w-4 h-4 shrink-0" />
                            <span class="truncate">
                                <strong class="uppercase tracking-wider mr-1.5">
                                    {{ safetyStatus.thermalTripped ? 'THERMAL CUTOFF LATCHED:' : 'HARDWARE E-STOP LATCHED:' }}
                                </strong>
                                {{ safetyStatus.tripReason || 'All TX & PA paths disarmed.' }}
                            </span>
                        </div>
                        <button
                            type="button"
                            class="px-2.5 py-1 rounded text-[10.5px] font-mono font-bold shrink-0"
                            :style="tintStyle(GOLD, 16, 36)"
                            :disabled="safetyBusy"
                            @click="handleClearSafetyLatch"
                        >
                            Clear Latch
                        </button>
                    </div>

                    <!-- Prominent Dismissible Runtime Error Banner -->
                    <div
                        v-if="osmoError"
                        class="rounded-lg px-4 py-3 flex items-center justify-between gap-3 pulse-critical"
                        role="alert"
                        :style="tintStyle(RED, 14, 35)"
                    >
                        <div class="flex items-center gap-2.5 text-xs font-mono min-w-0">
                            <AlertTriangle class="w-4 h-4 shrink-0" />
                            <span class="truncate">
                                <strong class="uppercase tracking-wider mr-1.5">Fault:</strong>{{ osmoError }}
                            </span>
                        </div>
                        <button
                            type="button"
                            class="p-1 rounded hover:bg-white/10 transition-colors shrink-0"
                            aria-label="Dismiss error"
                            @click="osmoError = null"
                        >
                            <X class="w-4 h-4" />
                        </button>
                    </div>

                    <!-- Guided 3-Step Bench Workflow Strip (visible while standby on Control Deck) -->
                    <div
                        v-if="activeView === 'deck' && !btsRunning"
                        class="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
                        aria-label="Pre-flight bench workflow"
                    >
                        <div
                            class="rounded-md px-3 py-2 flex items-center gap-2.5 text-[11px] font-mono"
                            :style="deviceSelected
                                ? tintStyle(GREEN, 10, 25)
                                : tintStyle(GOLD, 8, 22)"
                        >
                            <CheckCircle2 v-if="deviceSelected" class="w-4 h-4 shrink-0" />
                            <span
                                v-else
                                class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[10px] font-bold shrink-0"
                                :style="tintStyle(GOLD, 16, 35)"
                            >1</span>
                            <span class="truncate">
                                {{ deviceSelected ? `uSDR Bound (${device.devName || '3727:1001'})` : 'Select Wavelet uSDR via WebUSB' }}
                            </span>
                        </div>
                        <div
                            class="rounded-md px-3 py-2 flex items-center gap-2.5 text-[11px] font-mono"
                            :style="rfSafetyConfirmed
                                ? tintStyle(GREEN, 10, 25)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: SECONDARY_INK }"
                        >
                            <CheckCircle2 v-if="rfSafetyConfirmed" class="w-4 h-4 shrink-0" />
                            <span
                                v-else
                                class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[10px] font-bold shrink-0"
                                :style="tintStyle(MUTED, 14, 28)"
                            >2</span>
                            <span class="truncate">
                                {{ rfSafetyConfirmed ? 'RF Containment Confirmed' : 'Confirm Shield / ≥30–60 dB Attenuator' }}
                            </span>
                        </div>
                        <div
                            class="rounded-md px-3 py-2 flex items-center gap-2.5 text-[11px] font-mono"
                            :style="deviceSelected && rfSafetyConfirmed
                                ? tintStyle(CYAN, 10, 26)
                                : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: MUTED }"
                        >
                            <span
                                class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[10px] font-bold shrink-0"
                                :style="tintStyle(deviceSelected && rfSafetyConfirmed ? CYAN : MUTED, 14, 28)"
                            >3</span>
                            <span class="truncate">
                                {{ deviceSelected && rfSafetyConfirmed ? 'Ready — Click Start Transceiver' : 'Start Transceiver & Snap Waterfall (VL)' }}
                            </span>
                        </div>
                    </div>

                    <!-- Deck / RF Transceiver Control Surface -->
                    <div v-show="activeView === 'deck' || activeView === 'rf'">
                        <BtsControlPanel
                            :bts-state="btsState"
                            :disabled="btsControlDisabled"
                            :initializing="workerInitializing"
                            :running="btsRunning"
                            :worker-ready="workerReady"
                            :device-selected="deviceSelected"
                            :device-name="device.devName"
                            :band-label="String(btsConfig.band ?? 'GSM')"
                            :arfcn="btsConfig.arfcn"
                            :rx-frequency="rxFrequency"
                            :tx-frequency="txFrequency"
                            :rx-gain="rxGain"
                            :tx-gain="txGain"
                            :gain-disabled="gainControlsDisabled"
                            :cloud-connected="cloudConnected"
                            :link-up="linkUp"
                            :rx-bytes-received="rxBytesReceived"
                            :tx-bytes-sent="txBytesSent"
                            :tx-lag-samples="txLagSamples"
                            :overruns="streamOverruns"
                            :dropped="streamDropped"
                            :skipped="streamSkipped"
                            :realigned="streamRealigned"
                            :usb-errors="usbErrors"
                            :throughput-history="throughputHistory"
                            :show-kpis="activeView === 'deck'"
                            :plmn-label="livePlmnLabel"
                            :emergency-calls-allowed="liveEmergencyAllowed"
                            v-model:rf-safety-confirmed="rfSafetyConfirmed"
                            @toggle-running="handleBtsToggle"
                            @update:rx-gain="handleRxGainUpdate"
                            @update:tx-gain="handleTxGainUpdate"
                            @open-statistics="statisticsVisible = true"
                        >
                            <template #sdr-input>
                                <SdrInput v-model:device="device" :size="size" :disabled="inputsDisabled" />
                            </template>
                            <template #bts-input>
                                <BtsInput
                                    :bts="btsConfig"
                                    :size="size"
                                    :bts-state="btsState"
                                    :supported-technologies="[RadioTechnology.GSM]"
                                    :disabled="inputsDisabled"
                                    searchable
                                    @update="handleBtsUpdate"
                                />
                            </template>
                        </BtsControlPanel>
                    </div>

                    <!-- Osmocom Core & HLR Subscriber Ops Deck -->
                    <div v-show="activeView === 'core'">
                        <CoreOpsDeck
                            @overview-change="(ov) => (coreOverview = ov)"
                            @audit-core-vl="handleCoreVlAudit"
                        />
                    </div>

                    <!-- Wavelet xMASS 8x8 PCIe Control Plane -->
                    <div v-show="activeView === 'xmass'">
                        <XmassControlDeck
                            @state-change="(s) => (xmassState = s)"
                            @spectrum-stream-change="handleXmassSpectrumChange"
                            @open-waterfall="activeView = 'spectrum'"
                            @audit-cal-vl="handleXmassCalVlAudit"
                        />
                    </div>

                    <!-- Phase 6: 4G LTE (srsenb) Multi-RAT Deck -->
                    <div v-show="activeView === 'lte'">
                        <LteEnbDeck
                            :gsm-bts-running="btsRunning"
                            :active-passive-rx-bus="
                                usdrState && (usdrState.status === 'streaming' || usdrState.status === 'starting')
                                    ? usdrState.config.bus
                                    : null
                            "
                            :active-xmass-bus="
                                xmassState?.spectrumStream.active
                                    ? `pci${xmassState.slots.find((s) => s.slot === xmassState!.spectrumStream.slot)?.devicePath ?? ''}`
                                    : null
                            "
                            @state-change="(s) => (lteState = s)"
                            @audit-lte-vl="handleLteVlAudit"
                        />
                    </div>

                    <!-- Phase 7: Zero-RF Passive Wavelet uSDR Spectrum & Deep RFIC Deck -->
                    <div v-show="activeView === 'usdr'">
                        <UsdrRficDeck
                            :gsm-bts-running="btsRunning"
                            :lte-active-bus="lteState?.rfRadiating ? lteState.config.waveletBus : null"
                            :active-xmass-bus="
                                xmassState?.spectrumStream.active
                                    ? `pci${xmassState.slots.find((s) => s.slot === xmassState!.spectrumStream.slot)?.devicePath ?? ''}`
                                    : null
                            "
                            @state-change="(s) => (usdrState = s)"
                            @spectrum-frame="handleSpectrumFrame"
                            @audit-rfic-vl="handleUsdrRficVlAudit"
                        />
                    </div>

                    <!-- Live RF Spectrum & Thermal Waterfall (mounted via v-show so waterfall history & snapshots persist) -->
                    <div v-show="activeView === 'deck' || activeView === 'spectrum' || activeView === 'usdr'">
                        <SpectrumWaterfall
                            ref="spectrumRef"
                            :rx-frame="rxSpectrumFrame"
                            :tx-frame="txSpectrumFrame"
                            :running="btsRunning || usdrState?.status === 'streaming' || Boolean(xmassState?.spectrumStream.active)"
                            :rx-frequency-khz="activeView === 'usdr' && usdrState ? usdrState.config.centerFreqHz / 1000 : rxFrequency"
                            :tx-frequency-khz="txFrequency"
                            :sample-rate-hz="activeView === 'usdr' && usdrState ? usdrState.config.sampleRateHz : undefined"
                            :rx-only="activeView === 'usdr'"
                            :compact="activeView === 'deck'"
                            @snap-analyze="handleSnapAnalyze"
                        />
                    </div>

                    <!-- Live GSMTAP Signaling Trace & PCAP Lens -->
                    <div v-show="activeView === 'signaling'">
                        <SignalingDeck
                            @summary-change="(s) => (signalingSummary = s)"
                            @audit-signaling-vl="handleSignalingVlAudit"
                        />
                    </div>

                    <!-- Local Nemotron 3.5 Super VL 120B RF Copilot (PURPLE AI Lane) -->
                    <div v-show="activeView === 'copilot'">
                        <NemotronCopilot
                            ref="copilotRef"
                            :rx-gain="rxGain"
                            :tx-gain="txGain"
                            :capture-snapshot="captureWaterfallSnapshot"
                            :build-telemetry="buildAiTelemetry"
                            @apply-rx-gain="handleRxGainUpdate"
                            @apply-tx-gain="handleTxGainUpdate"
                            @status-change="(s) => (aiStatus = s)"
                            @navigate-deck="activeView = 'deck'"
                        />
                    </div>

                    <!-- Full-Width Stack Topology View -->
                    <div v-show="activeView === 'topology'" class="space-y-4">
                        <section class="glass-card gold-accent-top p-5 space-y-4">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                        End-to-End 2G WebSDR Architecture
                                    </h2>
                                    <p class="text-[11px] mt-0.5" :style="{ color: MUTED }">
                                        Live link telemetry across USB hardware, browser WASM workers, NestJS router, and Osmocom Docker CNI
                                    </p>
                                </div>
                                <span class="status-pill font-mono" :style="tintStyle(GOLD, 12, 26)">
                                    INSTANCE {{ btsInstanceId.slice(0, 8) }}
                                </span>
                            </div>

                            <ObsidianTopology
                                :device-selected="deviceSelected"
                                :device-name="device.devName"
                                :worker-ready="workerReady"
                                :running="btsRunning"
                                :link-up="linkUp"
                                :cloud-connected="cloudConnected"
                                :usb-errors="usbErrors"
                                :rx-frequency-mhz="formatFreqMhz(rxFrequency)"
                                :tx-frequency-mhz="formatFreqMhz(txFrequency)"
                                :rx-gain="rxGain"
                                :tx-gain="txGain"
                                :plmn-label="livePlmnLabel"
                                :encryption-label="liveEncryptionLabel"
                                :emergency-calls-allowed="liveEmergencyAllowed"
                            />

                            <div class="grid grid-cols-1 md:grid-cols-3 gap-3.5 pt-1">
                                <div class="recessed-well p-3.5">
                                    <div class="text-[10px] font-semibold uppercase tracking-widest mb-2" :style="{ color: GOLD }">
                                        Osmocom VTY Endpoints
                                    </div>
                                    <dl class="runtime-evidence-facts">
                                        <template v-if="coreOverview">
                                            <template
                                                v-for="key in (['bsc', 'hlr', 'msc', 'mgw', 'stp'] as const)"
                                                :key="key"
                                            >
                                                <dt>osmo-{{ key }}</dt>
                                                <dd :style="{ color: coreOverview.daemons[key].online ? GREEN : RED }">
                                                    {{ coreOverview.daemons[key].host }}:{{ coreOverview.daemons[key].vtyPort }}
                                                </dd>
                                            </template>
                                        </template>
                                        <template v-else>
                                            <dt>Status</dt><dd>Awaiting core probe…</dd>
                                        </template>
                                    </dl>
                                </div>
                                <div class="recessed-well p-3.5">
                                    <div class="text-[10px] font-semibold uppercase tracking-widest mb-2" :style="{ color: CYAN }">
                                        WebSocket &amp; Media Planes
                                    </div>
                                    <dl class="runtime-evidence-facts">
                                        <dt>Abis OML</dt><dd>/wsdr/osmo/abis_oml &rarr; :3002</dd>
                                        <dt>Abis RSL</dt><dd>/wsdr/osmo/abis_rsl &rarr; :3003</dd>
                                        <dt>Osmux Media</dt><dd>/wsdr/osmo/media &rarr; :1984/udp</dd>
                                        <dt>WS Security</dt><dd>JWT + Origin + Owner Check</dd>
                                    </dl>
                                </div>
                                <div class="recessed-well p-3.5">
                                    <div class="text-[10px] font-semibold uppercase tracking-widest mb-2" :style="{ color: GREEN }">
                                        Active RF Safety Profile
                                    </div>
                                    <dl class="runtime-evidence-facts">
                                        <dt>PLMN</dt>
                                        <dd>
                                            {{
                                                coreOverview && coreOverview.plmn.mcc && coreOverview.plmn.mnc
                                                    ? `MCC ${coreOverview.plmn.mcc} / MNC ${coreOverview.plmn.mnc}${liveEncryptionLabel ? ` (${liveEncryptionLabel})` : ''}`
                                                    : '—'
                                            }}
                                        </dd>
                                        <dt>Emergency</dt>
                                        <dd>
                                            {{
                                                liveEmergencyAllowed === null
                                                    ? '—'
                                                    : liveEmergencyAllowed
                                                        ? 'rach emergency call allowed 1'
                                                        : 'rach emergency call allowed 0'
                                            }}
                                        </dd>
                                        <dt>USSD Codes</dt>
                                        <dd>
                                            {{
                                                coreOverview?.ussdCodes.length
                                                    ? coreOverview.ussdCodes.map((u) => u.code).join(' · ')
                                                    : '—'
                                            }}
                                        </dd>
                                        <dt>uSDR Rate</dt><dd>1.083333 Msps · CI16 · 500 kHz</dd>
                                    </dl>
                                </div>
                            </div>
                        </section>
                    </div>

                    <!-- Recessed Osmo-BTS Log Console (always mounted via v-show to preserve live logs!) -->
                    <section
                        v-show="activeView === 'deck' || activeView === 'logs'"
                        class="glass-card gold-accent-top p-4 flex flex-col stagger-item stagger-delay-6"
                        :style="{ height: activeView === 'logs' ? 'calc(100vh - 210px)' : '340px' }"
                        aria-label="Osmo-BTS log console"
                    >
                        <div class="flex items-center justify-between gap-2 mb-3 shrink-0">
                            <div class="flex items-center gap-2">
                                <Terminal class="w-4 h-4" :style="{ color: GOLD }" />
                                <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                    Osmo-BTS Telemetry Log
                                </h2>
                            </div>
                            <span
                                class="status-pill font-mono tabular-nums"
                                :style="tintStyle(CYAN, 10, 24)"
                            >
                                {{ logCount }} EVENTS
                            </span>
                        </div>
                        <div class="flex-1 min-h-0 flex flex-col">
                            <LogArea
                                ref="logArea"
                                class="osmo-main__log-area flex-1 min-h-0"
                                :subSystems="subSystems"
                                autoscroll
                            />
                        </div>
                    </section>
                </div>
            </main>
        </div>

        <!-- Obsidian Statistics Modal -->
        <StatisticsModal
            v-model="statisticsVisible"
            title="BTS Telemetry &amp; Rate Counters"
            :statistics="btsStatistics"
        />
    </div>
</template>

<style lang="css" src="@websdr/vue3-components/styles/variables.css" />
<style lang="css" src="@websdr/vue3-components/styles/list.css" />
<style lang="css" src="@websdr/vue3-components/styles/dropdown.css" />
<style lang="css" src="@websdr/vue3-components/styles/log-area.css" />
<style lang="css" src="@websdr/vue3-components/styles/sdr-input.css" />
<style lang="css" src="@osmoweb/vue3-components/styles/bts-input.css" />
<style lang="scss" src="@/styles/osmo-main.scss" />
