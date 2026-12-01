<script lang="ts">
import { defineComponent } from 'vue';

export default defineComponent({
    name: 'OsmoMain',
});
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
    Activity,
    AlertTriangle,
    BarChart3,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    Cpu,
    Database,
    FileCode2,
    Gauge,
    Layers,
    LayoutDashboard,
    Menu,
    Network,
    Radio,
    RadioTower,
    RefreshCw,
    ShieldAlert,
    ShieldCheck,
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
import type { RequestDeviceInfo } from '@websdr/frontend-core/webusb';
import { StreamMeter } from '@websdr/frontend-core/telemetry';
import type { StreamMeterState } from '@websdr/frontend-core/telemetry';
import BtsControlPanel from '@/components/BtsControlPanel.vue';
import CoreOpsDeck from '@/components/CoreOpsDeck.vue';
import LteEnbDeck from '@/components/LteEnbDeck.vue';
import NemotronCopilot from '@/components/NemotronCopilot.vue';
import ObsidianTopology from '@/components/ObsidianTopology.vue';
import OperatorOverview from '@/components/OperatorOverview.vue';
import SafetyLatchDialog from '@/components/SafetyLatchDialog.vue';
import SignalingDeck from '@/components/SignalingDeck.vue';
import SpectrumWaterfall from '@/components/SpectrumWaterfall.vue';
import StatisticsModal from '@/components/StatisticsModal.vue';
import UsdrRficDeck from '@/components/UsdrRficDeck.vue';
import XmassControlDeck from '@/components/XmassControlDeck.vue';
import type { StatisticsValue } from '@/components/StatisticsModal.vue';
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
import { createCommandController } from '@/composables/useCommandController';
import { WORKSPACE_META, createNavigationHistory } from '@/composables/useNavigationHistory';
import { createSafetyController } from '@/composables/useSafetyController';
import { createSessionResilience } from '@/composables/useSessionResilience';
import { createSpectrumStore } from '@/composables/useSpectrumStore';
import type { SpectrumWsState } from '@/composables/useSpectrumStore';
import { computeGsmReadiness } from '@/lib/readiness';
import { canonicalWaveletDeviceId, canonicalWebUsbDeviceId } from '@/lib/hardwareIdentity';
import {
    formatAge,
    formatClockTime,
    formatFreqFromKhz,
    formatFreqMhz,
    formatSampleRate,
    redactCopilotTelemetry,
} from '@/lib/telemetryFormat';
import type {
    AttentionAlert,
    CopilotActionExecutionRequest,
    CopilotActionOutcome,
    EvidenceAttachment,
    OperatorSourceDescriptor,
    OperatorSourceKey,
    PendingTuningState,
    RedactedCopilotTelemetry,
    SpectrumDisplayStatus,
    WorkspaceView,
} from '@/types/console';
import type { AiStatusResult } from '@/services/aiCopilot';
import type { CoreOverviewResponse } from '@/services/coreOps';
import type { LteStateResponse } from '@/services/lte';
import type { SignalingEvent, SignalingStatusResponse } from '@/services/signaling';
import type { UsdrStateResponse } from '@/services/usdr';
import type { XmassBoardState, XmassSlotId } from '@/services/xmass';
import { normalizeBtsStats } from '@/osmoBtsStats';
import {
    AMBER,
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

const props = withDefaults(defineProps<{
    authExpired?: boolean;
    authExpireReason?: string | null;
    reauthBusy?: boolean;
}>(), {
    authExpired: false,
    authExpireReason: null,
    reauthBusy: false,
});

const emit = defineEmits<{
    (event: 'reauthenticate'): void;
}>();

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

// Composables (Single Source of Truth for Shared Contracts)
const spectrumStore = createSpectrumStore();
const nav = createNavigationHistory('overview', 'usdr-passive');
const commandController = createCommandController();
const safety = createSafetyController();
const resilience = createSessionResilience();

const { activeView, selectedSourceKey, returnContext } = nav;
const explicitSpectrumSource = ref<OperatorSourceKey>('usdr-passive');

// Shell & Dialog State
const sidebarCollapsed = ref(false);
const mobileDrawerOpen = ref(false);
const mobileMenuToggleRef = ref<HTMLButtonElement | null>(null);
const mobileCloseBtnRef = ref<HTMLButtonElement | null>(null);
const mobileDrawerRef = ref<HTMLElement | null>(null);
const mainHeadingRef = ref<HTMLElement | null>(null);

const investigateExpanded = ref(true);
const radiosExpanded = ref(true);
const diagnosticsExpanded = ref(false); // Collapsed by default for calm Overview hierarchy
const statisticsVisible = ref(false);
const latchDialogOpen = ref(false);
const rfSafetyConfirmed = ref(false);
const isCrossOriginIsolated = computed(() => Boolean(globalThis.crossOriginIsolated));

// Child Refs
const logArea = ref<InstanceType<typeof LogArea> | null>(null);
const spectrumRef = ref<InstanceType<typeof SpectrumWaterfall> | null>(null);
const copilotRef = ref<InstanceType<typeof NemotronCopilot> | null>(null);
const usdrDeckRef = ref<InstanceType<typeof UsdrRficDeck> | null>(null);
const lteDeckRef = ref<InstanceType<typeof LteEnbDeck> | null>(null);
const xmassDeckRef = ref<InstanceType<typeof XmassControlDeck> | null>(null);
const coreDeckRef = ref<InstanceType<typeof CoreOpsDeck> | null>(null);
const signalingRef = ref<InstanceType<typeof SignalingDeck> | null>(null);

// Subsystem & Telemetry State
const subSystems = ref<Array<DropdownOptionProps>>([]);
const subSystemsSet = new Set<string>();
const logCount = ref(0);
const recentLogLines: string[] = [];

const aiStatus = ref<AiStatusResult | null>(null);
const copilotAnalyzing = ref(false);
const stagedCopilotEvidence = ref<EvidenceAttachment | null>(null);

const coreOverview = ref<CoreOverviewResponse | null>(null);
const coreError = ref<string | null>(null);
const signalingSummary = ref<{
    total: number;
    status: SignalingStatusResponse | null;
    recentEvents: SignalingEvent[];
}>({ total: 0, status: null, recentEvents: [] });
const signalingError = ref<string | null>(null);
const xmassState = ref<XmassBoardState | null>(null);
const xmassError = ref<string | null>(null);
const lteState = ref<LteStateResponse | null>(null);
const lteError = ref<string | null>(null);
const usdrState = ref<UsdrStateResponse | null>(null);
const usdrError = ref<string | null>(null);

let xmassSpectrumWs: WebSocket | null = null;
let xmassReconnectTimer: ReturnType<typeof setTimeout> | undefined;
let xmassWsWanted = false;

// GSM WebUSB BTS State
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
const gsmLastObservationMs = ref<number | null>(null);

// Rolling throughput delta history for GSM KPI sparkline
const throughputHistory = ref<number[]>([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
let lastTotalBytes = 0;

// Readback event tracking for async Copilot actions
let lastWorkerParamEvent: { param: string; value: unknown; atMs: number } | null = null;

const deviceSelected = computed(() => device.value.vendorId !== 0 && device.value.productId !== 0);
const btsRunning = computed(() => btsState.value === 'connected');
const rxFrequency = computed(() => btsConfig.value.uplinkFrequency);
const txFrequency = computed(() => btsConfig.value.downlinkFrequency);

// Single authoritative readiness object shared between GSM helper and BtsControlPanel
const gsmReadiness = computed(() =>
    computeGsmReadiness({
        running: btsRunning.value,
        busy: osmoBusy.value,
        workerInitializing: workerInitializing.value,
        workerReady: workerReady.value,
        workerError: osmoError.value,
        deviceSelected: deviceSelected.value,
        deviceName: device.value.devName,
        btsState: btsState.value,
        rfSafetyConfirmed: rfSafetyConfirmed.value,
        safetyStatus: safety.effectiveStatus.value,
    }),
);

const btsControlDisabled = computed(() => !gsmReadiness.value.ready);
const inputsDisabled = computed(() => btsRunning.value || osmoBusy.value);
const gainControlsDisabled = computed(() => osmoBusy.value);

const livePlmnLabel = computed(() => {
    const p = coreOverview.value?.plmn;
    return p && p.mcc && p.mnc ? `${p.mcc}-${p.mnc}` : '—';
});
const liveEncryptionLabel = computed(() => coreOverview.value?.plmn.encryption ?? '');
const liveEmergencyAllowed = computed<boolean | null>(() =>
    coreOverview.value ? coreOverview.value.plmn.emergencyCallsAllowed : null,
);

const activeSpectrumSourceKey = computed<OperatorSourceKey>(() => {
    if (activeView.value === 'usdr') return 'usdr-passive';
    if (activeView.value === 'gsm') return 'gsm-bts';
    if (activeView.value === 'spectrum') return explicitSpectrumSource.value;
    return selectedSourceKey.value;
});

const activeSpectrumSession = computed(() => spectrumStore.getSession(activeSpectrumSourceKey.value));

const spectrumSourceOptions = computed<Array<{ key: OperatorSourceKey; label: string }>>(() => [
    { key: 'usdr-passive', label: 'Passive RX (Wavelet uSDR)' },
    { key: 'gsm-bts', label: '2G GSM BTS (WebUSB)' },
    { key: 'xmass:A', label: 'xMASS Slot A' },
    { key: 'xmass:B', label: 'xMASS Slot B' },
    { key: 'xmass:C', label: 'xMASS Slot C' },
    { key: 'xmass:D', label: 'xMASS Slot D' },
]);

const authoritativeBusClaims = computed(() => safety.effectiveStatus.value?.activeBusClaims ?? []);

function findClaimOwner(bus: string | null): string | null {
    if (!bus) return null;
    const match = authoritativeBusClaims.value.find((c) => c.bus === bus);
    return match ? match.owner : null;
}

const sourceDescriptors = computed<OperatorSourceDescriptor[]>(() => {
    const usdrSess = spectrumStore.getSession('usdr-passive');
    const usdrDev = usdrState.value?.devices.find((d) => d.bus === usdrState.value?.config.bus) ?? usdrState.value?.devices[0] ?? null;
    const usdrBus = usdrState.value?.config.bus || usdrDev?.bus || null;
    const usdrClaim = findClaimOwner(usdrBus);
    const usdrRun = usdrState.value?.status ?? 'idle';
    const usdrFreshness: OperatorSourceDescriptor['freshness'] = usdrError.value
        ? 'error'
        : usdrState.value === null
            ? 'loading'
            : usdrRun === 'streaming'
                ? (usdrSess.wsState === 'stale' || usdrSess.wsState === 'disconnected' ? 'stale' : 'live')
                : usdrSess.latestRxFrame
                    ? 'idle'
                    : (usdrDev ? 'idle' : 'unavailable');
    const usdrObsMs = usdrSess.latestRxFrame?.acquisitionTimestampMs
        ?? usdrState.value?.lastFrameSummary?.timestampMs
        ?? (usdrState.value?.liveSensors?.updatedAt ? Date.parse(usdrState.value.liveSensors.updatedAt) : null);

    const gsmSess = spectrumStore.getSession('gsm-bts');
    const gsmFreshness: OperatorSourceDescriptor['freshness'] = osmoError.value || btsState.value === 'disconnected'
        ? 'error'
        : workerInitializing.value
            ? 'loading'
            : btsRunning.value
                ? 'live'
                : (deviceSelected.value ? 'idle' : 'unavailable');

    const lteBus = lteState.value?.config.backend === 'soapy-usdr' ? lteState.value.config.waveletBus : 'zmq://127.0.0.1:2000';
    const lteHardwareDev = lteState.value?.config.backend === 'soapy-usdr'
        ? (lteState.value?.waveletDevices.find((d) => d.bus === lteState.value?.config.waveletBus) ?? null)
        : null;
    const lteDev = lteState.value?.config.backend === 'zmq-loopback'
        ? 'ZMQ Bench Loopback (0-RF)'
        : (lteHardwareDev?.label ?? null);
    const lteHardwareBacked = Boolean(lteState.value?.hardwareBacked ?? Boolean(lteHardwareDev));
    const lteCanonicalId = lteState.value?.canonicalDeviceId
        ?? (lteHardwareDev ? canonicalWaveletDeviceId(lteHardwareDev.bus, lteHardwareDev.serial) : null);
    const lteFreshness: OperatorSourceDescriptor['freshness'] = lteError.value || lteState.value?.status === 'error'
        ? 'error'
        : lteState.value === null
            ? 'loading'
            : lteState.value.status === 'running'
                ? 'live'
                : (lteDev ? 'idle' : 'unavailable');

    const xmassDet = xmassState.value?.hardwareDetectedCount ?? 0;
    const xmassSlot = xmassState.value?.spectrumStream.slot ?? 'B';
    const xmassSlotCfg = xmassState.value?.slots.find((s) => s.slot === xmassSlot) ?? null;
    const xmassSess = spectrumStore.getSession(`xmass:${xmassSlot}` as OperatorSourceKey);
    const xmassFreshness: OperatorSourceDescriptor['freshness'] = xmassError.value
        ? 'error'
        : xmassState.value === null
            ? 'loading'
            : xmassState.value.spectrumStream.active
                ? (xmassSess.wsState === 'stale' ? 'stale' : 'live')
                : (xmassDet > 0 ? 'idle' : 'unavailable');

    return [
        {
            sourceKey: 'usdr-passive',
            label: 'Passive RX (Wavelet uSDR)',
            shortLabel: 'Passive RX',
            workspace: 'usdr',
            rxOnly: true,
            hardwareBacked: Boolean(usdrDev),
            canonicalDeviceId: usdrState.value?.canonicalDeviceId ?? (usdrDev ? canonicalWaveletDeviceId(usdrDev.bus, usdrDev.serial) : null),
            deviceIdentity: usdrDev ? `${usdrDev.label} (${usdrDev.serial || usdrDev.bus})` : null,
            bus: usdrBus,
            sessionId: usdrState.value?.sessionId ?? usdrState.value?.startedAt ?? null,
            connectionState: usdrDev ? 'connected' : (usdrState.value ? 'unavailable' : 'unknown'),
            claimState: usdrClaim ? (/usdr.*passive/i.test(usdrClaim) ? 'claimed_local' : 'claimed_peer') : 'unclaimed',
            claimOwner: usdrClaim,
            runState: usdrRun === 'streaming' ? 'running' : usdrRun === 'starting' ? 'starting' : usdrRun === 'stopping' ? 'stopping' : usdrRun === 'error' ? 'error' : 'idle',
            verifiedState: usdrState.value?.readbackMismatch ? 'mismatch' : usdrState.value?.liveSensors ? 'verified' : 'unavailable',
            freshness: usdrFreshness,
            centerFreqHz: usdrState.value?.config.centerFreqHz ?? null,
            sampleRateHz: usdrState.value?.config.sampleRateHz ?? null,
            lastObservationMs: Number.isFinite(usdrObsMs as number) ? (usdrObsMs as number) : null,
            lastReceiptMs: usdrSess.lastFrameReceiptMs,
            summaryLine: usdrState.value
                ? `${formatFreqMhz(usdrState.value.config.centerFreqHz)} · ${formatSampleRate(usdrState.value.config.sampleRateHz)}`
                : (usdrError.value || 'Awaiting backend probe'),
            needsAttention: Boolean(usdrError.value || usdrState.value?.lastError || usdrState.value?.readbackMismatch),
            attentionReason: usdrError.value || usdrState.value?.lastError || usdrState.value?.readbackMismatch || null,
        },
        {
            sourceKey: 'gsm-bts',
            label: '2G GSM WebUSB BTS',
            shortLabel: '2G GSM BTS',
            workspace: 'gsm',
            rxOnly: false,
            hardwareBacked: deviceSelected.value,
            canonicalDeviceId: canonicalWebUsbDeviceId(device.value.vendorId, device.value.productId),
            deviceIdentity: deviceSelected.value ? (device.value.devName || 'WebUSB 3727:1001') : null,
            bus: deviceSelected.value ? 'webusb' : null,
            sessionId: btsInstanceId,
            connectionState: deviceSelected.value ? 'connected' : 'unavailable',
            claimState: btsRunning.value ? 'claimed_local' : 'unclaimed',
            claimOwner: btsRunning.value ? '2G GSM WebUSB BTS' : null,
            runState: btsRunning.value ? 'running' : osmoError.value ? 'error' : 'idle',
            verifiedState: deviceSelected.value && workerReady.value && btsRunning.value ? 'verified' : 'unavailable',
            freshness: gsmFreshness,
            centerFreqHz: rxFrequency.value !== undefined ? rxFrequency.value * 1000 : null,
            sampleRateHz: 1_083_333,
            lastObservationMs: gsmSess.latestRxFrame?.acquisitionTimestampMs ?? gsmLastObservationMs.value,
            lastReceiptMs: gsmSess.lastFrameReceiptMs,
            summaryLine: osmoError.value
                ? `GSM worker fault: ${osmoError.value}`
                : `${btsConfig.value.band ?? 'GSM'} ARFCN ${btsConfig.value.arfcn ?? '—'} · UL ${formatFreqFromKhz(rxFrequency.value)}`,
            needsAttention: Boolean(osmoError.value || btsState.value === 'disconnected'),
            attentionReason: osmoError.value,
        },
        {
            sourceKey: `xmass:${xmassSlot}` as OperatorSourceKey,
            label: `Wavelet xMASS 8×8 (Slot ${xmassSlot})`,
            shortLabel: `xMASS ${xmassSlot}`,
            workspace: 'xmass',
            rxOnly: !(xmassState.value?.p1.rfEn),
            hardwareBacked: xmassDet > 0,
            canonicalDeviceId: xmassSlotCfg?.detected ? canonicalWaveletDeviceId(xmassSlotCfg.devicePath) : null,
            deviceIdentity: xmassDet > 0 ? `${xmassDet}/4 PCIe /dev/usdr*` : null,
            bus: xmassState.value ? `pci/dev/usdr${xmassSlot === 'A' ? 0 : xmassSlot === 'B' ? 1 : xmassSlot === 'C' ? 2 : 3}` : null,
            sessionId: xmassState.value?.spectrumStream.sessionId ?? null,
            connectionState: xmassDet > 0 ? 'connected' : (xmassState.value ? 'unavailable' : 'unknown'),
            claimState: xmassState.value?.spectrumStream.active ? 'claimed_local' : 'unclaimed',
            claimOwner: xmassState.value?.spectrumStream.active ? `xMASS Slot ${xmassSlot}` : null,
            runState: xmassState.value?.spectrumStream.active ? 'running' : 'idle',
            verifiedState: xmassState.value?.lastCalAudit ? 'verified' : 'unavailable',
            freshness: xmassFreshness,
            centerFreqHz: xmassSlotCfg?.rxFreqHz ?? null,
            sampleRateHz: xmassSlotCfg?.sampleRateHz ?? null,
            lastObservationMs: xmassSess.latestRxFrame?.acquisitionTimestampMs ?? null,
            lastReceiptMs: xmassSess.lastFrameReceiptMs,
            summaryLine: xmassState.value
                ? `${xmassState.value.bifurcation.toUpperCase()} · PA ${xmassState.value.p1.rfEn ? 'ARMED' : 'LOCKED OFF'}`
                : (xmassError.value || 'Awaiting PCIe probe'),
            needsAttention: Boolean(xmassError.value || xmassState.value?.pcieBudget.status === 'oversubscribed'),
            attentionReason: xmassError.value || null,
        },
        {
            sourceKey: 'lte-enb',
            label: '4G LTE eNodeB (srsENB)',
            shortLabel: '4G LTE',
            workspace: 'lte',
            rxOnly: lteState.value?.config.backend === 'zmq-loopback',
            hardwareBacked: lteHardwareBacked,
            canonicalDeviceId: lteCanonicalId,
            deviceIdentity: lteDev,
            bus: lteBus ?? null,
            sessionId: lteState.value?.sessionId ?? lteState.value?.startedAt ?? null,
            connectionState: lteDev ? 'connected' : (lteState.value ? 'unavailable' : 'unknown'),
            claimState: lteState.value?.status === 'running' ? 'claimed_local' : 'unclaimed',
            claimOwner: lteState.value?.status === 'running' ? '4G LTE srsENB' : null,
            runState: lteState.value?.status === 'running' ? 'running' : lteState.value?.status === 'error' ? 'error' : 'idle',
            verifiedState: lteState.value?.waveletTelemetry ? 'verified' : 'unavailable',
            freshness: lteFreshness,
            centerFreqHz: lteState.value ? lteState.value.band.ulFreqMhz * 1_000_000 : null,
            sampleRateHz: lteState.value ? lteState.value.bandwidthBudget.sampleRateMsps * 1_000_000 : null,
            lastObservationMs: lteState.value?.cellMetrics?.timestamp ?? null,
            lastReceiptMs: null,
            summaryLine: lteState.value
                ? `${lteState.value.config.backend} · ${lteState.value.band.bandName}`
                : (lteError.value || 'Awaiting LTE state'),
            needsAttention: Boolean(lteError.value || lteState.value?.lastError),
            attentionReason: lteError.value || lteState.value?.lastError || null,
        },
    ];
});

const selectedSourceDescriptor = computed<OperatorSourceDescriptor>(
    () => sourceDescriptors.value.find((s) => s.sourceKey === selectedSourceKey.value) ?? sourceDescriptors.value[0]!,
);

const attentionAlerts = computed<AttentionAlert[]>(() => {
    const list: AttentionAlert[] = [];
    if (safety.safetyFreshness.value === 'unknown') {
        list.push({
            id: 'safety-unknown',
            severity: 'critical',
            scope: 'Global Safety',
            title: 'Safety status unknown — initial poll has not succeeded',
            detail: safety.lastPollError.value || 'Do not assume TX or hardware state is safe until /api/v1/safety/status succeeds.',
            targetWorkspace: 'overview',
        });
    } else if (safety.safetyFreshness.value === 'stale') {
        list.push({
            id: 'safety-stale',
            severity: 'warn',
            scope: 'Global Safety',
            title: 'Safety telemetry is stale',
            detail: `Last fresh update ${formatAge(safety.lastSuccessMs.value)} (${safety.lastPollError.value || 'poll failed'}).`,
            targetWorkspace: 'overview',
        });
    }
    if (safety.isLatched.value) {
        list.push({
            id: 'safety-latched',
            severity: 'critical',
            scope: 'Global Safety',
            title: safety.effectiveStatus.value?.thermalTripped ? 'Thermal cutoff latched' : 'Hardware E-STOP latched',
            detail: `${safety.effectiveStatus.value?.tripReason || 'All TX/PA disarmed'} (at ${formatClockTime(safety.latchTimestampMs.value)}).`,
            targetWorkspace: 'overview',
        });
    }
    if (osmoError.value) {
        list.push({
            id: 'gsm-worker-fault',
            severity: 'warn',
            scope: '2G GSM BTS',
            title: '2G GSM WASM worker initialization / runtime fault',
            detail: `${osmoError.value}. Scoped strictly to 2G GSM WebUSB BTS — Passive RX and backend decks remain available.`,
            targetWorkspace: 'gsm',
            targetSourceKey: 'gsm-bts',
        });
    }
    if (usdrError.value || usdrState.value?.readbackMismatch) {
        list.push({
            id: 'usdr-fault',
            severity: 'warn',
            scope: 'Passive RX',
            title: usdrState.value?.readbackMismatch ? 'uSDR hardware readback mismatch' : 'Passive RX service error',
            detail: usdrState.value?.readbackMismatch || usdrError.value || '',
            targetWorkspace: 'usdr',
            targetSourceKey: 'usdr-passive',
        });
    }
    if (coreOverview.value && coreOverview.value.onlineCount < coreOverview.value.totalCount) {
        list.push({
            id: 'core-offline',
            severity: 'info',
            scope: 'Osmocom Core',
            title: `${coreOverview.value.onlineCount}/${coreOverview.value.totalCount} Osmocom core daemons online`,
            detail: 'Inspect Core & SIMs to check osmo-bsc, msc, hlr, mgw, and stp VTY reachability (required for 2G GSM BTS only).',
            targetWorkspace: 'core',
        });
    }
    if (coreError.value) {
        list.push({
            id: 'core-error',
            severity: 'warn',
            scope: 'Osmocom Core',
            title: 'Osmocom Core VTY probe failed',
            detail: coreError.value,
            targetWorkspace: 'core',
        });
    }
    return list;
});

const viewMeta = computed(() => WORKSPACE_META[activeView.value] ?? WORKSPACE_META.overview);

const safetyPillDisplay = computed(() => {
    const fresh = safety.safetyFreshness.value;
    const eff = safety.effectiveStatus.value;
    if (fresh === 'unknown' || !eff) {
        return {
            label: 'SAFETY UNKNOWN',
            color: AMBER,
            title: safety.lastPollError.value || 'Waiting for initial /api/v1/safety/status response',
        };
    }
    const stalePrefix = fresh === 'stale' ? 'STALE · ' : '';
    if (eff.estopLatched || eff.thermalTripped) {
        return {
            label: `${stalePrefix}LATCHED`,
            color: RED,
            title: `${eff.tripReason || 'Latched'} at ${formatClockTime(safety.latchTimestampMs.value)}`,
        };
    }
    if (eff.safeRxOnly) {
        return {
            label: `${stalePrefix}RX-ONLY LOCK`,
            color: fresh === 'stale' ? AMBER : GREEN,
            title: `Updated ${formatClockTime(safety.lastSuccessMs.value)} — OSMOTRON_SAFE_RX_ONLY=true`,
        };
    }
    return {
        label: `${stalePrefix}TX AUTHORIZED`,
        color: fresh === 'stale' ? AMBER : GOLD,
        title: `Updated ${formatClockTime(safety.lastSuccessMs.value)} — Backend containment gates enforced`,
    };
});

const heartbeatColor = computed(() => {
    if (osmoError.value || btsState.value === 'disconnected' || usbErrors.value > 0) return RED;
    if (btsRunning.value && linkUp.value) return GREEN;
    if (btsRunning.value) return CYAN;
    if (workerInitializing.value) return CYAN;
    return GOLD;
});

const heartbeatLabel = computed(() => {
    if (osmoError.value || btsState.value === 'disconnected') return 'GSM FAULT';
    if (workerInitializing.value) return 'GSM WASM INIT';
    if (btsRunning.value && cloudConnected.value) return `GSM TX // ${livePlmnLabel.value}`;
    if (btsRunning.value) return 'GSM STARTING';
    if (deviceSelected.value) return 'GSM USB BOUND';
    return 'GSM STANDBY';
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
        rx: { bytesReceived: rxBytesReceived.value },
        tx: { bytesSent: txBytesSent.value, lagBehindRxSamples: txLagSamples.value },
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

function selectView(view: WorkspaceView, sourceOverride?: OperatorSourceKey) {
    if (sourceOverride) {
        if (sourceOverride.startsWith('xmass:') || sourceOverride === 'usdr-passive' || sourceOverride === 'gsm-bts') {
            explicitSpectrumSource.value = sourceOverride;
        }
    }
    nav.navigateTo(view, sourceOverride ? { sourceKey: sourceOverride } : undefined);
    resilience.broadcastPresence(activeView.value, selectedSourceKey.value);
    if (mobileDrawerOpen.value) {
        closeMobileDrawer();
    }
}

function handleOverviewInspect(sourceKey: OperatorSourceKey, workspace: WorkspaceView) {
    selectView(workspace, sourceKey);
}

async function openMobileDrawer() {
    mobileDrawerOpen.value = true;
    await nextTick();
    mobileCloseBtnRef.value?.focus();
}

function closeMobileDrawer() {
    if (!mobileDrawerOpen.value) return;
    mobileDrawerOpen.value = false;
    void nextTick(() => {
        mobileMenuToggleRef.value?.focus();
    });
}

function handleMobileDrawerKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
        event.preventDefault();
        closeMobileDrawer();
    }
}

const handleBtsUpdate = (config: BtsParams) => {
    btsConfig.value = config;
    saveBtsConfig(config);
    btsState.value = 'configured';
    spectrumStore.updateSourceConfig('gsm-bts', {
        configuredCenterFreqHz: config.uplinkFrequency !== undefined ? config.uplinkFrequency * 1000 : null,
        configuredTxFreqHz: config.downlinkFrequency !== undefined ? config.downlinkFrequency * 1000 : null,
        configuredSampleRateHz: 1_083_333,
    });
};

const handleRxGainUpdate = async (value: number) => {
    const clamped = clampGain(value, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
    rxGain.value = clamped;
    try {
        await osmoBtsTrx.setRxGain(clamped);
    } catch (error) {
        osmoError.value = `Failed to set RX gain: ${error instanceof Error ? error.message : String(error)}`;
    }
};

const handleTxGainUpdate = async (value: number) => {
    const clamped = clampGain(value, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
    txGain.value = clamped;
    try {
        await osmoBtsTrx.setTxGain(clamped);
    } catch (error) {
        osmoError.value = `Failed to set TX gain: ${error instanceof Error ? error.message : String(error)}`;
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
        }).catch(() => {});
    } catch {
        // Ignore errors during tab unload
    }
};

const stopAndReleaseBts = async () => {
    await osmoBtsTrx.stop();
    await releaseCurrentBts();
    btsState.value = 'configured';
    spectrumStore.setSourceRunning('gsm-bts', false);
};

const handlePageHide = () => {
    if (!btsRunning.value) return;
    void osmoBtsTrx.stop().catch((error) => console.warn('Failed to stop BTS on pagehide:', error));
    releaseCurrentBtsKeepalive();
};

const handleBtsToggle = async () => {
    if (btsControlDisabled.value) return;

    osmoBusy.value = true;
    osmoError.value = null;

    let btsAllocated = false;
    const wasRunning = btsRunning.value;
    const startSafetyEpoch = safety.localSafetyEpoch.value;
    try {
        if (wasRunning) {
            await stopAndReleaseBts();
        } else {
            streamMeterData.reset();
            lastTotalBytes = 0;
            throughputHistory.value = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            const bts = await updateBts(getBtsUpdatePayload());
            btsAllocated = true;
            if (safety.localSafetyEpoch.value !== startSafetyEpoch || safety.isLatched.value) {
                throw new Error('GSM transceiver start aborted: Hardware E-STOP fired during allocation.');
            }
            await osmoBtsTrx.configure({
                vendorId: device.value.vendorId,
                productId: device.value.productId,
                btsConfig: bts,
                rxGain: rxGain.value,
                txGain: txGain.value,
            });
            if (safety.localSafetyEpoch.value !== startSafetyEpoch || safety.isLatched.value) {
                throw new Error('GSM transceiver start aborted: Hardware E-STOP fired during configuration.');
            }
            await osmoBtsTrx.start();
            if (safety.localSafetyEpoch.value !== startSafetyEpoch || safety.isLatched.value) {
                throw new Error('GSM transceiver start torn down: Hardware E-STOP fired while starting.');
            }
            btsState.value = 'connected';
            spectrumStore.setSourceRunning('gsm-bts', true);
        }
    } catch (error) {
        osmoError.value = error instanceof Error ? error.message : String(error);
        btsState.value = 'disconnected';
        spectrumStore.setSourceRunning('gsm-bts', false);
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
    const logkey = { key: num++, log };
    logCount.value = num;
    addSubSystem(log.subSystem);
    logArea.value?.addLogItem(logkey);
    const formatted = `[${log.logLevel}] ${log.subSystem}: ${log.message}`;
    recentLogLines.push(formatted);
    if (recentLogLines.length > 120) {
        recentLogLines.shift();
    }
};

const handleGsmSpectrumFrame = (frame: SpectrumFrame) => {
    spectrumStore.ingestFrame('gsm-bts', frame, {
        sourceLabel: '2G GSM WebUSB BTS',
        canonicalDeviceId: canonicalWebUsbDeviceId(device.value.vendorId, device.value.productId),
        deviceIdentity: deviceSelected.value ? (device.value.devName || 'WebUSB 3727:1001') : null,
        bus: deviceSelected.value ? 'webusb' : null,
        sessionId: btsInstanceId,
        amplitudeUnit: 'dBFS',
        calibrated: false,
    });
};

const handleUsdrSpectrumFrame = (frame: SpectrumFrame, meta?: { deviceIdentity: string | null }) => {
    const dev = usdrState.value?.devices.find((d) => d.bus === usdrState.value?.config.bus) ?? usdrState.value?.devices[0] ?? null;
    spectrumStore.ingestFrame('usdr-passive', frame, {
        sourceLabel: 'Wavelet uSDR Passive RX',
        canonicalDeviceId: usdrState.value?.canonicalDeviceId ?? (dev ? canonicalWaveletDeviceId(dev.bus, dev.serial) : null),
        deviceIdentity: meta?.deviceIdentity ?? selectedSourceDescriptor.value.deviceIdentity,
        bus: usdrState.value?.config.bus || dev?.bus || null,
        sessionId: usdrState.value?.sessionId ?? usdrState.value?.startedAt ?? null,
        amplitudeUnit: 'dBFS',
        calibrated: false,
    });
};

const handleUsdrStateChange = (next: UsdrStateResponse) => {
    usdrState.value = next;
    usdrError.value = next.lastError;
    const dev = next.devices.find((d) => d.bus === next.config.bus) ?? next.devices[0] ?? null;
    spectrumStore.updateSourceConfig('usdr-passive', {
        sourceLabel: 'Wavelet uSDR Passive RX',
        canonicalDeviceId: next.canonicalDeviceId ?? (dev ? canonicalWaveletDeviceId(dev.bus, dev.serial) : null),
        deviceIdentity: dev ? `${dev.label} (${dev.serial || dev.bus})` : null,
        bus: next.config.bus || dev?.bus || null,
        sessionId: next.sessionId ?? next.startedAt,
        configuredCenterFreqHz: next.config.centerFreqHz,
        configuredSampleRateHz: next.config.sampleRateHz,
        rxOnly: true,
    });
    spectrumStore.setSourceRunning('usdr-passive', next.status === 'streaming' || next.status === 'starting');
};

const handleXmassStateChange = (next: XmassBoardState) => {
    xmassState.value = next;
    const slotId: XmassSlotId = next.spectrumStream.slot ?? 'B';
    const srcKey: OperatorSourceKey = `xmass:${slotId}`;
    const slotCfg = next.slots.find((s) => s.slot === slotId);
    spectrumStore.updateSourceConfig(srcKey, {
        sourceLabel: `xMASS Slot ${slotId}`,
        canonicalDeviceId: slotCfg?.detected ? canonicalWaveletDeviceId(slotCfg.devicePath) : null,
        deviceIdentity: slotCfg?.detected ? slotCfg.devicePath : null,
        bus: slotCfg?.detected ? `pci${slotCfg.devicePath}` : null,
        sessionId: next.spectrumStream.sessionId ?? null,
        configuredCenterFreqHz: slotCfg?.rxFreqHz ?? null,
        configuredTxFreqHz: slotCfg?.txFreqHz ?? null,
        configuredSampleRateHz: slotCfg?.sampleRateHz ?? null,
        rxOnly: !next.p1.rfEn,
    });
    spectrumStore.setSourceRunning(srcKey, Boolean(next.spectrumStream.active));
};

function buildScopedRawTelemetry(
    originSourceKey: OperatorSourceKey,
    capturedFrame: EvidenceAttachment['capturedFrame'],
): RedactedCopilotTelemetry {
    const srcDesc = sourceDescriptors.value.find((s) => s.sourceKey === originSourceKey) ?? selectedSourceDescriptor.value;
    const isGsm = originSourceKey === 'gsm-bts';
    return {
        radio: isGsm
            ? {
                technology: btsConfig.value.technology ?? 'GSM',
                band: btsConfig.value.band ?? 'EGSM_900',
                arfcn: btsConfig.value.arfcn ?? null,
                rxFrequencyKhz: rxFrequency.value ?? null,
                txFrequencyKhz: txFrequency.value ?? null,
                rxGainDb: rxGain.value,
                txGainDb: txGain.value,
                deviceSelected: deviceSelected.value,
                deviceName: device.value.devName || 'Unavailable',
                btsState: btsState.value,
                running: btsRunning.value,
            }
            : {
                sourceKey: originSourceKey,
                sourceLabel: srcDesc.label,
                deviceIdentity: srcDesc.deviceIdentity ?? 'Unavailable',
                rxOnly: srcDesc.rxOnly,
                runState: srcDesc.runState,
                centerFreqHz: srcDesc.centerFreqHz,
                sampleRateHz: srcDesc.sampleRateHz,
            },
        spectrum: capturedFrame
            ? {
                sourceKey: capturedFrame.sourceKey,
                canonicalDeviceId: capturedFrame.canonicalDeviceId ?? 'Unavailable',
                deviceIdentity: capturedFrame.deviceIdentity ?? 'Unavailable',
                bus: capturedFrame.bus ?? 'Unavailable',
                sessionId: capturedFrame.sessionId ?? 'Unavailable',
                frameSeq: capturedFrame.frameSeq,
                amplitudeUnit: capturedFrame.amplitudeUnit,
                calibrated: capturedFrame.calibrated,
                channel: capturedFrame.channel,
                direction: capturedFrame.direction,
                source: capturedFrame.source,
                centerFreqHz: capturedFrame.centerFreqHz,
                sampleRateHz: capturedFrame.sampleRateHz,
                acquisitionTimestampMs: capturedFrame.acquisitionTimestampMs,
                serverEmitTimestampMs: capturedFrame.serverEmitTimestampMs,
                uiReceiptTimestampMs: capturedFrame.uiReceiptTimestampMs,
                peakDbfs: Number(capturedFrame.frame.peakDbfs.toFixed(2)),
                rmsDbfs: Number(capturedFrame.frame.rmsDbfs.toFixed(2)),
                noiseFloorDbfs: Number(capturedFrame.frame.noiseFloorDbfs.toFixed(2)),
                snrDb: Number(capturedFrame.frame.snrDb.toFixed(2)),
                dcOffsetDbfs: Number(capturedFrame.frame.dcOffsetDbfs.toFixed(2)),
                clipCount: capturedFrame.frame.clipCount,
            }
            : { status: 'no_iq_frame_yet', sourceKey: originSourceKey },
        streamMeter: isGsm
            ? {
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
            }
            : { sourceKey: originSourceKey, status: srcDesc.runState },
        recentLogs: isGsm ? recentLogLines.slice(-100) : [],
        osmoBtsStats: isGsm && osmoBtsStats.value && typeof osmoBtsStats.value === 'object' && !Array.isArray(osmoBtsStats.value)
            ? (osmoBtsStats.value as Record<string, unknown>)
            : {},
        ...(xmassState.value && originSourceKey.startsWith('xmass:') ? { xmass: xmassState.value as unknown as Record<string, unknown> } : {}),
        ...(coreOverview.value ? { coreOps: coreOverview.value as unknown as Record<string, unknown> } : {}),
        ...(lteState.value && originSourceKey === 'lte-enb' ? { lte: lteState.value as unknown as Record<string, unknown> } : {}),
        ...(usdrState.value && originSourceKey === 'usdr-passive' ? { usdrRfic: usdrState.value as unknown as Record<string, unknown> } : {}),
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
}

function buildImmutableEvidence(
    originWorkspace: WorkspaceView,
    originSourceKey: OperatorSourceKey,
    snapOverride?: {
        imageDataUrl: string;
        capturedFrame: EvidenceAttachment['capturedFrame'];
        displayStatus: SpectrumDisplayStatus;
        pendingTuning: PendingTuningState;
        headerText: string;
    },
): EvidenceAttachment {
    const sess = spectrumStore.getSession(originSourceKey);
    const snap = snapOverride ?? (
        spectrumRef.value && activeSpectrumSourceKey.value === originSourceKey
            ? spectrumRef.value.captureEvidenceSnapshot()
            : {
                imageDataUrl: spectrumRef.value?.captureCompositePng() ?? '',
                capturedFrame: sess.latestRxFrame ?? sess.latestTxFrame,
                displayStatus: (sess.latestRxFrame ? (sess.running ? 'live' : 'last_frame') : 'idle') as SpectrumDisplayStatus,
                pendingTuning: {
                    centerFreqHz: sess.configuredCenterFreqHz,
                    sampleRateHz: sess.configuredSampleRateHz,
                    differsFromDisplayed: false,
                    reason: null,
                },
                headerText: null,
            }
    );

    const srcDesc = sourceDescriptors.value.find((s) => s.sourceKey === originSourceKey) ?? selectedSourceDescriptor.value;
    const rawTelemetry = buildScopedRawTelemetry(originSourceKey, snap.capturedFrame);
    const { redacted, report } = redactCopilotTelemetry(rawTelemetry);

    return {
        id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        capturedAtMs: Date.now(),
        originWorkspace,
        originSourceKey,
        originSourceLabel: srcDesc.label,
        originSessionId: srcDesc.sessionId,
        originDeviceIdentity: snap.capturedFrame?.deviceIdentity ?? srcDesc.deviceIdentity,
        originRxOnly: srcDesc.rxOnly,
        displayStatusAtCapture: snap.displayStatus,
        imageDataUrl: snap.imageDataUrl || null,
        headerText: snap.headerText,
        capturedFrame: snap.capturedFrame,
        pendingTuningAtCapture: snap.pendingTuning,
        telemetry: redacted,
        redactionReport: report,
    };
}

function captureCurrentCopilotEvidence(): EvidenceAttachment {
    return buildImmutableEvidence(
        returnContext.value?.workspace ?? activeView.value,
        returnContext.value?.sourceKey ?? selectedSourceKey.value,
    );
}

const handleSnapAnalyze = (payload: {
    imageDataUrl: string;
    capturedFrame: EvidenceAttachment['capturedFrame'];
    displayStatus: SpectrumDisplayStatus;
    pendingTuning: PendingTuningState;
    headerText: string;
}) => {
    const originWs = activeView.value;
    const originSrc = activeSpectrumSourceKey.value;
    const srcDesc = sourceDescriptors.value.find((s) => s.sourceKey === originSrc) ?? selectedSourceDescriptor.value;
    nav.captureReturnContext(srcDesc.shortLabel, {
        workspace: originWs,
        sourceKey: originSrc,
    });
    const evidence = buildImmutableEvidence(originWs, originSrc, payload);
    stagedCopilotEvidence.value = evidence;
    selectView('copilot', originSrc);
    void nextTick(() => {
        copilotRef.value?.triggerSnapAnalysis(evidence);
    });
};

const handleAuditLaunch = (
    originWs: WorkspaceView,
    originSrc: OperatorSourceKey,
    promptText: string,
    extra?: { signalingState?: ReturnType<NonNullable<typeof signalingRef.value>['getInspectionState']> },
) => {
    const srcDesc = sourceDescriptors.value.find((s) => s.sourceKey === originSrc) ?? selectedSourceDescriptor.value;
    nav.captureReturnContext(srcDesc.shortLabel, {
        workspace: originWs,
        sourceKey: originSrc,
        ...(extra?.signalingState ? { signalingState: extra.signalingState } : {}),
    });
    const evidence = buildImmutableEvidence(originWs, originSrc);
    stagedCopilotEvidence.value = evidence;
    selectView('copilot', originSrc);
    void nextTick(() => {
        copilotRef.value?.triggerCustomAnalysis(promptText, evidence);
    });
};

const handleXmassCalVlAudit = (board: XmassBoardState) => {
    handleXmassStateChange(board);
    const slotKey = `xmass:${board.spectrumStream.slot}` as OperatorSourceKey;
    handleAuditLaunch(
        'xmass',
        slotKey,
        'Audit the Wavelet xMASS 8x8 pre-flight zero-RF calibration table, Slot A xmass_ctrl P0/P1 registers, LMK05318B/SYSREF sync, PCIe 3.0 x2 bandwidth budget, and waterfall snapshot. Flag any gain skew, phase offset anomalies, bus oversubscription, or unsafe PA/calibration combinations.',
    );
};

const handleLteVlAudit = (lte: LteStateResponse) => {
    lteState.value = lte;
    handleAuditLaunch(
        'lte',
        'lte-enb',
        'Perform a 4G LTE (srsRAN srsenb + Wavelet SoapyUSDR) RF & RAN Root-Cause Analysis on the attached LTE eNodeB state, Wavelet SoapyUSDR board sensors, S1-C MME/EPC connectivity, RF late/underflow/overflow counters, per-UE CQI/MCS/BLER/SNR KPIs, and recent srsenb logs.',
    );
};

const handleUsdrRficVlAudit = (usdr: UsdrStateResponse) => {
    handleUsdrStateChange(usdr);
    handleAuditLaunch(
        'usdr',
        'usdr-passive',
        'Audit the Wavelet uSDR Zero-RF Passive RX spectrum/waterfall snapshot and Deep RFIC hardware state (board temperature, CGEN/REF/LO lock, 3-stage LNA/VGA1/VGA2 gain staging, antenna path, DC removal, peak/noise-floor/SNR, ADC clips). Recommend optimal RX gain staging or antenna path adjustments if needed.',
    );
};

const handleCoreVlAudit = (ov: CoreOverviewResponse) => {
    coreOverview.value = ov;
    handleAuditLaunch(
        'core',
        selectedSourceKey.value,
        'Perform a cross-layer Osmocom Core + RF Root-Cause Analysis across osmo-bsc, osmo-msc, osmo-hlr, osmo-mgw, osmo-stp, BTS OML/NM states, provisioned HLR subscriber count/auth profiles, recent osmo-bts-trx logs, and the attached RF waterfall snapshot.',
    );
};

const handleSignalingVlAudit = (payload: { status: SignalingStatusResponse | null; events: SignalingEvent[] }) => {
    signalingSummary.value = {
        total: payload.status?.stats.totalCaptured ?? payload.events.length,
        status: payload.status,
        recentEvents: payload.events,
    };
    const sigState = signalingRef.value?.getInspectionState();
    handleAuditLaunch(
        'signaling',
        selectedSourceKey.value,
        'Perform a 3GPP Layer 2 / Layer 3 GSMTAP & Abis Call-Flow Root-Cause Analysis on the attached signaling trace, Osmocom core state, and RF waterfall snapshot.',
        { signalingState: sigState },
    );
};

const handleCopilotReturn = () => {
    const restored = nav.returnFromCopilot();
    if (restored?.workspace === 'signaling' && restored.signalingState) {
        void nextTick(() => {
            signalingRef.value?.restoreInspectionState(restored.signalingState);
        });
    }
    void nextTick(() => {
        mainHeadingRef.value?.focus();
    });
};

async function executeCopilotAction(req: CopilotActionExecutionRequest): Promise<CopilotActionOutcome> {
    const now = Date.now();
    if (safety.isLatched.value) {
        return {
            status: 'rejected',
            message: 'Hardware safety latch active — all mutations blocked until latch recovery.',
            timestampMs: now,
        };
    }

    const srcDesc = sourceDescriptors.value.find((s) => s.sourceKey === req.originSourceKey);
    if (req.originSourceKey !== selectedSourceKey.value || req.originSessionId !== (srcDesc?.sessionId ?? null)) {
        return {
            status: 'rejected',
            message: 'Originating session/source changed — recommendation cannot act on a different target.',
            timestampMs: now,
        };
    }

    if (req.action.kind === 'set_tx_gain' && (srcDesc?.rxOnly ?? true)) {
        return {
            status: 'rejected',
            message: 'Blocked: Passive RX source is strictly RX-only; TX gain is not applicable.',
            timestampMs: now,
        };
    }

    if (req.action.kind === 'set_rx_gain' && typeof req.action.params?.rxGainDb === 'number') {
        const targetDb = clampGain(req.action.params.rxGainDb, RX_GAIN_MIN_DB, RX_GAIN_MAX_DB);
        if (req.originSourceKey === 'usdr-passive') {
            return {
                status: 'rejected',
                message: 'Passive RX uses 3-stage LNA/VGA1/VGA2 staging inside the RFIC Inspector rather than single-stage GSM TRX gain.',
                timestampMs: now,
            };
        }
        if (req.originSourceKey !== 'gsm-bts') {
            return {
                status: 'rejected',
                message: `Blocked: Copilot RX gain auto-apply only targets the 2G GSM WebUSB BTS worker (origin was ${req.originSourceKey}); apply gain changes directly in the ${srcDesc?.label ?? req.originSourceKey} workspace.`,
                timestampMs: now,
            };
        }
        if (!workerReady.value) {
            return {
                status: 'rejected',
                message: 'GSM WASM TRX worker is not ready to accept gain changes.',
                timestampMs: now,
            };
        }
        return await executeWorkerGainMutation('rx_gain', targetDb, () => osmoBtsTrx.setRxGain(targetDb));
    }

    if (req.action.kind === 'set_tx_gain' && typeof req.action.params?.txGainDb === 'number') {
        const targetDb = clampGain(req.action.params.txGainDb, TX_GAIN_MIN_DB, TX_GAIN_MAX_DB);
        if (req.originSourceKey !== 'gsm-bts') {
            return {
                status: 'rejected',
                message: `Blocked: Copilot TX gain auto-apply only targets the 2G GSM WebUSB BTS worker (origin was ${req.originSourceKey}); apply TX gain changes directly in the ${srcDesc?.label ?? req.originSourceKey} workspace.`,
                timestampMs: now,
            };
        }
        if (safety.effectiveStatus.value?.safeRxOnly) {
            return {
                status: 'rejected',
                message: 'Blocked by OSMOTRON_SAFE_RX_ONLY=true hardware lock.',
                timestampMs: now,
            };
        }
        if (!workerReady.value) {
            return {
                status: 'rejected',
                message: 'GSM WASM TRX worker is not ready to accept TX gain changes.',
                timestampMs: now,
            };
        }
        return await executeWorkerGainMutation('tx_gain', targetDb, () => osmoBtsTrx.setTxGain(targetDb));
    }

    return {
        status: 'rejected',
        message: 'Advisory recommendation has no executable mutation.',
        timestampMs: now,
    };
}

async function executeWorkerGainMutation(
    param: 'rx_gain' | 'tx_gain',
    targetDb: number,
    fn: () => Promise<void>,
): Promise<CopilotActionOutcome> {
    const startAt = Date.now();
    const startSafetyEpoch = safety.localSafetyEpoch.value;
    lastWorkerParamEvent = null;
    const timeoutMs = 2500;
    let didTimeout = false;

    try {
        await Promise.race([
            fn(),
            new Promise<never>((_, reject) =>
                setTimeout(() => {
                    didTimeout = true;
                    reject(new Error(`Worker ${param} timed out after ${timeoutMs}ms — hardware state unconfirmed`));
                }, timeoutMs),
            ),
        ]);

        if (safety.localSafetyEpoch.value !== startSafetyEpoch || safety.isLatched.value) {
            return {
                status: 'rejected',
                message: 'Aborted: Hardware E-STOP fired while gain mutation was in flight.',
                requestedValue: targetDb,
                timestampMs: Date.now(),
            };
        }

        if (param === 'rx_gain') rxGain.value = targetDb;
        else txGain.value = targetDb;

        // Check if authoritative PARAM_CHANGED readback arrived for this command
        const readback = lastWorkerParamEvent as { param: string; value: unknown; atMs: number } | null;
        if (readback && readback.param === param && readback.atMs >= startAt) {
            const observed = Number(readback.value);
            if (observed === targetDb) {
                return {
                    status: 'verified',
                    message: `${param === 'rx_gain' ? 'RX' : 'TX'} gain verified at ${observed} dB via worker readback.`,
                    requestedValue: targetDb,
                    acceptedValue: targetDb,
                    verifiedValue: observed,
                    timestampMs: Date.now(),
                };
            }
            return {
                status: 'readback_mismatch',
                message: `Requested ${targetDb} dB, but worker readback reported ${observed} dB.`,
                requestedValue: targetDb,
                acceptedValue: targetDb,
                verifiedValue: observed,
                timestampMs: Date.now(),
            };
        }

        return {
            status: 'acknowledged',
            message: `${param === 'rx_gain' ? 'RX' : 'TX'} gain (${targetDb} dB) acknowledged by worker without readback confirmation.`,
            requestedValue: targetDb,
            acceptedValue: targetDb,
            timestampMs: Date.now(),
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
            status: didTimeout ? 'timed_out' : 'rejected',
            message: msg,
            requestedValue: targetDb,
            timestampMs: Date.now(),
        };
    }
}

const disconnectXmassSpectrumWs = () => {
    if (xmassReconnectTimer !== undefined) {
        clearTimeout(xmassReconnectTimer);
        xmassReconnectTimer = undefined;
    }
    if (xmassSpectrumWs) {
        const prev = xmassSpectrumWs;
        xmassSpectrumWs = null;
        try {
            prev.onopen = null;
            prev.onmessage = null;
            prev.onclose = null;
            prev.onerror = null;
            prev.close();
        } catch {
            // ignore
        }
    }
};

const connectXmassSpectrumWs = () => {
    disconnectXmassSpectrumWs();
    if (!xmassWsWanted) return;
    const slotKey = `xmass:${xmassState.value?.spectrumStream.slot ?? 'B'}` as OperatorSourceKey;
    spectrumStore.setSourceWsState(slotKey, 'connecting');
    const sock = new WebSocket(apiWsUrl('/wsdr/spectrum'));
    xmassSpectrumWs = sock;

    sock.onopen = () => {
        if (xmassSpectrumWs !== sock) return;
        spectrumStore.setSourceWsState(slotKey, 'connected');
    };

    sock.onmessage = (evt) => {
        if (xmassSpectrumWs !== sock) return;
        try {
            const msg = JSON.parse(String(evt.data));
            if (msg?.type === 'SPECTRUM_FRAME' && msg.frame && Array.isArray(msg.frame.binsDb)) {
                const slot = xmassState.value?.spectrumStream.slot ?? 'B';
                const targetKey = `xmass:${slot}` as OperatorSourceKey;
                const slotCfg = xmassState.value?.slots.find((s) => s.slot === slot);
                spectrumStore.ingestFrame(
                    targetKey,
                    {
                        ...msg.frame,
                        binsDb: new Float32Array(msg.frame.binsDb),
                    },
                    {
                        sourceLabel: `xMASS Slot ${slot}`,
                        canonicalDeviceId: slotCfg?.detected ? canonicalWaveletDeviceId(slotCfg.devicePath) : null,
                        deviceIdentity: slotCfg?.devicePath ?? null,
                        bus: slotCfg?.devicePath ? `pci${slotCfg.devicePath}` : null,
                        sessionId: xmassState.value?.spectrumStream.sessionId ?? null,
                        amplitudeUnit: 'dBFS',
                        calibrated: false,
                    },
                );
            }
        } catch {
            // ignore malformed WS frames
        }
    };

    sock.onclose = () => {
        if (xmassSpectrumWs !== sock) return;
        xmassSpectrumWs = null;
        const sKey = `xmass:${xmassState.value?.spectrumStream.slot ?? 'B'}` as OperatorSourceKey;
        const nextWsState: SpectrumWsState = spectrumStore.getSession(sKey).latestRxFrame ? 'stale' : 'disconnected';
        spectrumStore.setSourceWsState(sKey, nextWsState);
        if (xmassWsWanted && xmassReconnectTimer === undefined) {
            xmassReconnectTimer = setTimeout(() => {
                xmassReconnectTimer = undefined;
                connectXmassSpectrumWs();
            }, 3000);
        }
    };
};

const handleXmassSpectrumChange = (active: boolean) => {
    xmassWsWanted = active;
    if (!active) {
        disconnectXmassSpectrumWs();
        return;
    }
    if (xmassSpectrumWs && (xmassSpectrumWs.readyState === WebSocket.OPEN || xmassSpectrumWs.readyState === WebSocket.CONNECTING)) {
        return;
    }
    connectXmassSpectrumWs();
};

const handleWorkerParameterChange = (param: string, value: unknown) => {
    lastWorkerParamEvent = { param, value, atMs: Date.now() };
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
            spectrumStore.setSourceRunning('gsm-bts', false);
        }
    }
};

const handleWorkerError = (error: Error) => {
    workerReady.value = false;
    osmoError.value = error.message || String(error);
    if (btsRunning.value) {
        btsState.value = 'disconnected';
        spectrumStore.setSourceRunning('gsm-bts', false);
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
    if (deviceSelected.value && btsRunning.value && (state.is_up || state.downloaded > 0 || state.uploaded > 0)) {
        gsmLastObservationMs.value = Date.now();
    } else if (!deviceSelected.value) {
        gsmLastObservationMs.value = null;
    }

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
        }).catch((error) => {
            osmoError.value = error instanceof Error ? error.message : String(error);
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

// Independent backend-first Hardware E-STOP dispatch (Case D & T10)
async function handleHardwareEstop() {
    const localStop = btsRunning.value || osmoBusy.value
        ? () => stopAndReleaseBts()
        : undefined;
    await safety.dispatchEmergencyStop('Operator triggered Top-Bar Hardware E-STOP', localStop);
    // Reconcile backend RF deck states read-only after E-STOP settles
    void usdrDeckRef.value?.refreshState();
    void lteDeckRef.value?.refreshState();
    void xmassDeckRef.value?.refreshState();
}

async function handleConfirmLatchClear() {
    const res = await safety.requestLatchClear(true);
    if (res.ok) {
        latchDialogOpen.value = false;
    }
}

function handleApplySwReload() {
    resilience.applyDeferredUpdateReload({
        view: activeView.value,
        sourceKey: selectedSourceKey.value,
        signalingState: signalingRef.value?.getInspectionState(),
    });
}

function handleAuthRestored() {
    void safety.refreshSafetyStatus();
    void usdrDeckRef.value?.refreshState();
    void lteDeckRef.value?.refreshState();
    void xmassDeckRef.value?.refreshState();
    void coreDeckRef.value?.refreshOverview();
    void signalingRef.value?.refreshSnapshot();
}

function forwardAuthExpired(reason: string) {
    resilience.notifyAuthExpired(reason);
    window.dispatchEvent(new CustomEvent('osmotron:auth-expired', { detail: reason }));
}

onMounted(() => {
    // Initialize GSM spectrum session metadata
    spectrumStore.updateSourceConfig('gsm-bts', {
        sourceLabel: '2G GSM WebUSB BTS',
        configuredCenterFreqHz: rxFrequency.value !== undefined ? rxFrequency.value * 1000 : null,
        configuredTxFreqHz: txFrequency.value !== undefined ? txFrequency.value * 1000 : null,
        configuredSampleRateHz: 1_083_333,
        rxOnly: false,
    });

    nav.attachListeners();
    const restored = resilience.consumeReloadContext();
    if (restored) {
        selectView(restored.view, restored.sourceKey);
        if (restored.signalingState) {
            void nextTick(() => signalingRef.value?.restoreInspectionState(restored.signalingState));
        }
    }

    resilience.attach({
        hasActiveOrPendingWork: () =>
            btsRunning.value
            || usdrState.value?.status === 'streaming'
            || lteState.value?.status === 'running'
            || Boolean(xmassState.value?.spectrumStream.active)
            || commandController.hasPendingCommands.value
            || copilotAnalyzing.value,
    });

    window.addEventListener('osmotron:auth-restored', handleAuthRestored);

    safety.startPolling(5000);
    unsubscribeStreamMeter = streamMeterData.subscribe(handleStreamMeterUpdate);
    osmoBtsTrx.onLogItem = addLineToLogArea;
    osmoBtsTrx.onParameterChange = handleWorkerParameterChange;
    osmoBtsTrx.onError = handleWorkerError;
    osmoBtsTrx.onSpectrumFrame = handleGsmSpectrumFrame;
    window.addEventListener('pagehide', handlePageHide);

    workerInitializing.value = true;
    workerReady.value = false;
    osmoBtsTrx.reinitialize()
        .then(() => {
            workerReady.value = osmoBtsTrx.workerReady;
        })
        .catch((error) => {
            workerReady.value = false;
            osmoError.value = `WASM worker initialization failed: ${error instanceof Error ? error.message : String(error)}`;
            btsState.value = 'disconnected';
        })
        .finally(() => {
            workerInitializing.value = false;
        });
});

onBeforeUnmount(() => {
    safety.stopPolling();
    resilience.detach();
    nav.detachListeners();
    window.removeEventListener('osmotron:auth-restored', handleAuthRestored);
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

const navBtnStyle = (view: WorkspaceView) =>
    activeView.value === view
        ? { background: 'oklch(0.769 0.108 85.805 / 15%)', color: GOLD }
        : { color: 'oklch(0.76 0.005 260)' };
</script>

<template>
    <div class="flex h-screen overflow-hidden" style="background: oklch(0.05 0 0)">
        <!-- Desktop Collapsible Obsidian Left Sidebar (216px <-> 56px; hidden below lg so mobile uses closed drawer) -->
        <aside
            class="hidden lg:flex shrink-0 flex-col justify-between overflow-hidden select-none"
            :style="{
                width: sidebarCollapsed ? '56px' : '216px',
                background: SURFACE_SIDEBAR,
                borderRight: '1px solid oklch(1 0 0 / 8%)',
                transition: 'width 240ms cubic-bezier(0.4, 0, 0.2, 1)',
            }"
        >
            <div class="flex flex-col min-h-0 flex-1">
                <!-- Brand Header -->
                <div
                    class="h-14 px-3 flex items-center gap-2.5 shrink-0"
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
                        <div class="text-[9.5px] font-mono uppercase tracking-widest truncate" :style="{ color: MUTED }">
                            VALENTINE RF
                        </div>
                    </div>
                </div>

                <!-- Navigation Groups -->
                <nav class="flex-1 overflow-y-auto px-2 py-2.5 space-y-3" aria-label="Primary navigation">
                    <!-- Group 1: Investigate -->
                    <div class="space-y-0.5">
                        <button
                            v-if="!sidebarCollapsed"
                            type="button"
                            class="w-full flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-widest"
                            :style="{ color: MUTED }"
                            :aria-expanded="investigateExpanded"
                            @click="investigateExpanded = !investigateExpanded"
                        >
                            <span>Investigate</span>
                            <ChevronDown class="w-3 h-3 transition-transform" :style="{ transform: investigateExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }" />
                        </button>
                        <div v-show="sidebarCollapsed || investigateExpanded" class="space-y-0.5">
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'overview' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('overview')"
                                aria-label="Overview"
                                @click="selectView('overview')"
                            >
                                <LayoutDashboard class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Overview</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'usdr' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('usdr')"
                                aria-label="Passive RX"
                                @click="selectView('usdr', 'usdr-passive')"
                            >
                                <Cpu class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Passive RX</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(usdrState?.status === 'streaming' ? GREEN : CYAN, 12, 26)"
                                >
                                    {{ usdrState?.status === 'streaming' ? 'RX' : '0-TX' }}
                                </span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'spectrum' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('spectrum')"
                                aria-label="Spectrum & Waterfall"
                                @click="selectView('spectrum')"
                            >
                                <Waves class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Spectrum &amp; Waterfall</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'copilot' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="activeView === 'copilot'
                                    ? { background: 'oklch(0.65 0.18 300 / 16%)', color: PURPLE }
                                    : { color: 'oklch(0.76 0.005 260)' }"
                                aria-label="RF Copilot (VL)"
                                @click="selectView('copilot')"
                            >
                                <Sparkles class="w-4 h-4 shrink-0" :style="{ color: PURPLE }" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">RF Copilot</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(aiStatus?.reachable ? GREEN : PURPLE, 12, 28)"
                                >
                                    VL
                                </span>
                            </button>
                        </div>
                    </div>

                    <!-- Group 2: Radios & Core -->
                    <div class="space-y-0.5">
                        <button
                            v-if="!sidebarCollapsed"
                            type="button"
                            class="w-full flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-widest"
                            :style="{ color: MUTED }"
                            :aria-expanded="radiosExpanded"
                            @click="radiosExpanded = !radiosExpanded"
                        >
                            <span>Radios &amp; Core</span>
                            <ChevronDown class="w-3 h-3 transition-transform" :style="{ transform: radiosExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }" />
                        </button>
                        <div v-show="sidebarCollapsed || radiosExpanded" class="space-y-0.5">
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'gsm' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('gsm')"
                                aria-label="2G GSM BTS"
                                @click="selectView('gsm', 'gsm-bts')"
                            >
                                <Gauge class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">2G GSM BTS</span>
                                <span
                                    v-if="!sidebarCollapsed"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full"
                                    :style="tintStyle(osmoError ? RED : btsRunning ? GREEN : GOLD, 12, 26)"
                                >
                                    {{ btsRunning ? 'TX' : osmoError ? 'ERR' : (btsConfig.arfcn ?? '—') }}
                                </span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'lte' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('lte')"
                                aria-label="4G LTE (srsENB)"
                                @click="selectView('lte', 'lte-enb')"
                            >
                                <RadioTower class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">4G LTE (srsENB)</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'xmass' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('xmass')"
                                aria-label="xMASS 8×8 Array"
                                @click="selectView('xmass', `xmass:${xmassState?.spectrumStream.slot ?? 'B'}` as OperatorSourceKey)"
                            >
                                <Layers class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">xMASS 8&times;8</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'core' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('core')"
                                aria-label="Core & SIMs"
                                @click="selectView('core')"
                            >
                                <Database class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Core &amp; SIMs</span>
                                <span
                                    v-if="!sidebarCollapsed && coreOverview"
                                    class="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full tabular-nums"
                                    :style="tintStyle(coreOverview.onlineCount === coreOverview.totalCount ? GREEN : AMBER, 12, 26)"
                                >
                                    {{ coreOverview.onlineCount }}/{{ coreOverview.totalCount }}
                                </span>
                            </button>
                        </div>
                    </div>

                    <!-- Group 3: Diagnostics (collapsed by default) -->
                    <div class="space-y-0.5">
                        <button
                            v-if="!sidebarCollapsed"
                            type="button"
                            class="w-full flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-widest"
                            :style="{ color: MUTED }"
                            :aria-expanded="diagnosticsExpanded"
                            @click="diagnosticsExpanded = !diagnosticsExpanded"
                        >
                            <span>Diagnostics</span>
                            <ChevronDown class="w-3 h-3 transition-transform" :style="{ transform: diagnosticsExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }" />
                        </button>
                        <div v-show="sidebarCollapsed || diagnosticsExpanded" class="space-y-0.5">
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'signaling' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('signaling')"
                                aria-label="Signaling & PCAP"
                                @click="selectView('signaling')"
                            >
                                <FileCode2 class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Signaling &amp; PCAP</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'topology' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('topology')"
                                aria-label="Stack Topology"
                                @click="selectView('topology')"
                            >
                                <Network class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">Stack Topology</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs"
                                :class="[activeView === 'logs' ? 'font-semibold' : 'font-normal', sidebarCollapsed ? 'justify-center' : '']"
                                :style="navBtnStyle('logs')"
                                aria-label="BTS Log Stream"
                                @click="selectView('logs')"
                            >
                                <Terminal class="w-4 h-4 shrink-0" />
                                <span v-if="!sidebarCollapsed" class="truncate flex-1 text-left">BTS Log Stream</span>
                            </button>
                            <button
                                type="button"
                                class="nav-item-nudge w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs font-normal"
                                :class="sidebarCollapsed ? 'justify-center' : ''"
                                style="color: oklch(0.76 0.005 260)"
                                aria-label="Live Statistics"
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
                    :aria-label="sidebarCollapsed ? 'Expand navigation rail' : 'Collapse navigation rail'"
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

        <!-- Mobile Closed Slide-Over Drawer (< lg viewports, including 390x844) -->
        <div
            data-testid="mobile-nav-drawer"
            :data-open="String(mobileDrawerOpen)"
            class="lg:hidden fixed inset-0 z-50"
            :class="mobileDrawerOpen ? 'pointer-events-auto' : 'pointer-events-none'"
            :aria-hidden="!mobileDrawerOpen"
            @keydown="handleMobileDrawerKeydown"
        >
            <div
                v-if="mobileDrawerOpen"
                class="fixed inset-0 bg-black/70"
                @click="closeMobileDrawer"
            />
            <aside
                v-show="mobileDrawerOpen"
                ref="mobileDrawerRef"
                role="dialog"
                aria-modal="true"
                aria-label="Mobile navigation drawer"
                class="fixed inset-y-0 left-0 w-64 flex flex-col justify-between z-10 overflow-y-auto"
                :style="{ background: SURFACE_SIDEBAR, borderRight: '1px solid oklch(1 0 0 / 12%)' }"
            >
                <div class="p-3 space-y-3">
                    <div class="flex items-center justify-between pb-2" style="border-bottom: 1px solid oklch(1 0 0 / 8%)">
                        <span class="text-sm font-bold tracking-wider gradient-text">OSMOTRON</span>
                        <button
                            ref="mobileCloseBtnRef"
                            type="button"
                            class="p-1.5 rounded hover:bg-white/10"
                            aria-label="Close navigation drawer"
                            @click="closeMobileDrawer"
                        >
                            <X class="w-4 h-4" />
                        </button>
                    </div>

                    <nav class="space-y-1" aria-label="Mobile workspace navigation">
                        <button
                            v-for="item in [
                                { id: 'overview', label: 'Overview' },
                                { id: 'usdr', label: 'Passive RX', src: 'usdr-passive' },
                                { id: 'spectrum', label: 'Spectrum & Waterfall' },
                                { id: 'copilot', label: 'RF Copilot (VL)' },
                                { id: 'gsm', label: '2G GSM BTS', src: 'gsm-bts' },
                                { id: 'lte', label: '4G LTE (srsENB)', src: 'lte-enb' },
                                { id: 'xmass', label: 'xMASS 8×8 Array' },
                                { id: 'core', label: 'Core & SIMs' },
                                { id: 'signaling', label: 'Signaling & PCAP' },
                                { id: 'topology', label: 'Stack Topology' },
                                { id: 'logs', label: 'BTS Log Stream' },
                            ] as Array<{ id: WorkspaceView; label: string; src?: OperatorSourceKey }>"
                            :key="item.id"
                            type="button"
                            class="w-full text-left px-3 py-2 rounded text-xs font-medium"
                            :style="navBtnStyle(item.id)"
                            @click="selectView(item.id, item.src)"
                        >
                            {{ item.label }}
                        </button>
                        <button
                            type="button"
                            class="w-full text-left px-3 py-2 rounded text-xs"
                            style="color: oklch(0.76 0.005 260)"
                            @click="closeMobileDrawer(); statisticsVisible = true"
                        >
                            Live Statistics
                        </button>
                    </nav>
                </div>
            </aside>
        </div>

        <!-- Right Pane: Scoped Top Safety/Context Bar + Main Workspace -->
        <div class="flex-1 flex flex-col min-w-0 overflow-hidden">
            <!-- Global Safety & Context Bar (NO GSM-only telemetry on non-GSM screens!) -->
            <header
                class="min-h-12 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 shrink-0"
                :style="{
                    background: SURFACE_TOPBAR,
                    borderBottom: '1px solid oklch(1 0 0 / 8%)',
                }"
            >
                <div class="flex items-center gap-2 min-w-0">
                    <button
                        ref="mobileMenuToggleRef"
                        data-testid="mobile-menu-toggle"
                        type="button"
                        class="lg:hidden p-1.5 rounded hover:bg-white/10 shrink-0"
                        aria-label="Open navigation menu"
                        :aria-expanded="mobileDrawerOpen"
                        @click="openMobileDrawer"
                    >
                        <Menu class="w-4 h-4" />
                    </button>

                    <span class="text-xs font-semibold truncate" :style="{ color: BRIGHT }">
                        {{ viewMeta.label }}
                    </span>

                    <span
                        class="hidden sm:inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono truncate max-w-[260px]"
                        :style="tintStyle(selectedSourceDescriptor.rxOnly ? CYAN : GOLD, 10, 24)"
                    >
                        {{ selectedSourceDescriptor.shortLabel }}: {{ selectedSourceDescriptor.deviceIdentity || 'No HW' }}
                    </span>

                    <span
                        v-if="resilience.peerTabs.value.length > 0"
                        class="hidden md:inline-flex items-center px-2 py-0.5 rounded text-[10px] font-mono"
                        :style="tintStyle(AMBER, 10, 24)"
                    >
                        {{ resilience.peerTabs.value.length + 1 }} TABS
                    </span>
                </div>

                <!-- Right Global Safety Status + Fixed Emergency Stop (NEVER morphs to Clear) -->
                <div class="flex items-center gap-2 shrink-0">
                    <button
                        type="button"
                        class="hidden sm:inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-mono transition-colors hover:brightness-110"
                        :style="tintStyle(aiStatus?.reachable ? PURPLE : MUTED, 12, 26)"
                        aria-label="Open RF Copilot"
                        @click="selectView('copilot')"
                    >
                        <span class="w-1.5 h-1.5 rounded-full" :style="{ background: aiStatus?.reachable ? GREEN : MUTED }" />
                        <span>VL: {{ aiStatus?.reachable ? 'ONLINE' : 'STANDBY' }}</span>
                    </button>

                    <span
                        data-testid="safety-status-pill"
                        class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold whitespace-nowrap"
                        :style="tintStyle(safetyPillDisplay.color, 14, 32)"
                        :title="safetyPillDisplay.title"
                    >
                        <ShieldAlert v-if="safety.safetyFreshness.value !== 'current' || safety.isLatched.value" class="w-3 h-3" />
                        <ShieldCheck v-else class="w-3 h-3" />
                        {{ safetyPillDisplay.label }}
                    </span>

                    <button
                        data-testid="global-estop-btn"
                        type="button"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[10.5px] font-mono font-bold hover:brightness-110 disabled:opacity-50 shrink-0"
                        :style="tintStyle(RED, 18, 42)"
                        :disabled="safety.estopInFlight.value"
                        title="Hardware E-STOP: immediately kill all RF TX/RX processes and lock PA OFF"
                        @click="handleHardwareEstop"
                    >
                        <AlertTriangle class="w-3 h-3" />
                        E-STOP
                    </button>
                </div>
            </header>

            <!-- Main Scroll Canvas -->
            <main class="flex-1 overflow-y-auto overflow-x-hidden grid-pattern">
                <div class="max-w-[1920px] mx-auto p-3 sm:p-4 lg:p-5 space-y-4">
                    <!-- Workspace Header (Focused & Scoped) -->
                    <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-1">
                        <div class="min-w-0">
                            <div class="flex items-center gap-2 flex-wrap">
                                <h1
                                    ref="mainHeadingRef"
                                    tabindex="-1"
                                    class="text-xl sm:text-2xl font-bold tracking-tight gradient-text outline-none"
                                >
                                    {{ viewMeta.title }}
                                </h1>
                                <template v-if="activeView === 'gsm'">
                                    <span class="status-pill font-mono" :style="tintStyle(PURPLE, 12, 26)">
                                        WASM PTHREADS
                                    </span>
                                    <span class="status-pill font-mono" :style="tintStyle(CYAN, 10, 24)">
                                        OSMUX ONLY
                                    </span>
                                </template>
                            </div>
                            <p class="text-xs mt-0.5" :style="{ color: MUTED }">
                                {{ viewMeta.subtitle }}
                            </p>
                        </div>

                        <!-- GSM-Only Header Telemetry & Statistics Shortcut -->
                        <div v-if="activeView === 'gsm'" class="flex flex-wrap items-center gap-2 shrink-0">
                            <span class="status-pill font-mono" :style="tintStyle(heartbeatColor, 12, 26)">
                                {{ heartbeatLabel }}
                            </span>
                            <span class="status-pill font-mono" :style="tintStyle(isCrossOriginIsolated ? CYAN : ORANGE, 10, 22)">
                                {{ isCrossOriginIsolated ? 'COOP/COEP' : 'NO SAB' }}
                            </span>
                            <span class="status-pill font-mono" :style="tintStyle(GOLD, 10, 22)">
                                PLMN {{ livePlmnLabel }}
                            </span>
                            <span class="status-pill font-mono" :style="tintStyle(liveEmergencyAllowed ? RED : GREEN, 10, 22)">
                                RACH EMERG: {{ liveEmergencyAllowed === null ? '—' : (liveEmergencyAllowed ? '1' : '0') }}
                            </span>
                            <button
                                type="button"
                                class="runtime-button inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[11px] font-semibold"
                                @click="statisticsVisible = true"
                            >
                                <Activity class="w-3.5 h-3.5" />
                                BTS Telemetry
                            </button>
                        </div>
                    </div>

                    <!-- Auth Expired Banner -->
                    <div
                        v-if="props.authExpired"
                        data-testid="auth-expired-banner"
                        role="alert"
                        class="rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs font-mono"
                        :style="tintStyle(RED, 16, 38)"
                    >
                        <span class="flex items-center gap-2 min-w-0">
                            <ShieldAlert class="w-4 h-4 shrink-0" />
                            <span>{{ props.authExpireReason || 'Session expired — re-authenticate to resume backend telemetry.' }}</span>
                        </span>
                        <button
                            data-testid="reauth-btn"
                            type="button"
                            class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1 text-[11px] font-semibold shrink-0"
                            :disabled="props.reauthBusy"
                            @click="emit('reauthenticate')"
                        >
                            <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': props.reauthBusy }" />
                            {{ props.reauthBusy ? 'Authenticating...' : 'Re-authenticate & Reconcile' }}
                        </button>
                    </div>

                    <!-- Deferred Service Worker Update Banner -->
                    <div
                        v-if="resilience.swUpdateReady.value"
                        data-testid="sw-update-banner"
                        role="status"
                        class="rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs font-mono"
                        :style="tintStyle(AMBER, 14, 34)"
                    >
                        <span>
                            <strong>Update available (deferred):</strong> Service worker update is ready. Active sessions and context are preserved until you reload.
                        </span>
                        <button
                            data-testid="sw-reload-btn"
                            type="button"
                            class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1 text-[11px] font-semibold shrink-0"
                            @click="handleApplySwReload"
                        >
                            <RefreshCw class="w-3.5 h-3.5" />
                            Reload &amp; Reconcile
                        </button>
                    </div>

                    <!-- Post-Reload Reconciliation Banner -->
                    <div
                        v-if="resilience.reloadReconciledNotice.value"
                        class="rounded-lg px-4 py-2 flex items-center justify-between gap-3 text-xs font-mono"
                        :style="tintStyle(CYAN, 12, 28)"
                    >
                        <span>{{ resilience.reloadReconciledNotice.value }}</span>
                        <button
                            type="button"
                            class="p-1 rounded hover:bg-white/10"
                            aria-label="Dismiss reload notice"
                            @click="resilience.reloadReconciledNotice.value = null"
                        >
                            <X class="w-4 h-4" />
                        </button>
                    </div>

                    <!-- Hardware E-STOP / Thermal Cutoff Latched Banner (with timestamp & distinct Recover Latch trigger) -->
                    <div
                        v-if="safety.isLatched.value"
                        data-testid="safety-latch-banner"
                        class="rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                        role="alert"
                        :style="tintStyle(RED, 18, 44)"
                    >
                        <div class="flex items-start gap-2.5 text-xs font-mono min-w-0">
                            <AlertTriangle class="w-4 h-4 shrink-0 mt-0.5" />
                            <div class="space-y-0.5">
                                <div>
                                    <strong class="uppercase tracking-wider mr-1.5">
                                        {{ safety.effectiveStatus.value?.thermalTripped ? 'THERMAL CUTOFF LATCHED:' : 'HARDWARE E-STOP LATCHED:' }}
                                    </strong>
                                    <span>{{ safety.effectiveStatus.value?.tripReason || 'All TX & PA paths disarmed.' }}</span>
                                </div>
                                <div class="text-[10.5px]" :style="{ color: SECONDARY_INK }">
                                    Latched at {{ formatClockTime(safety.latchTimestampMs.value) }}
                                    <template v-if="safety.safetyFreshness.value === 'stale'">
                                        · <strong :style="{ color: AMBER }">SAFETY POLL STALE</strong>
                                    </template>
                                </div>
                            </div>
                        </div>
                        <button
                            data-testid="open-latch-recovery-btn"
                            type="button"
                            class="px-3 py-1.5 rounded text-[11px] font-mono font-bold shrink-0"
                            :style="tintStyle(GOLD, 16, 36)"
                            @click="latchDialogOpen = true"
                        >
                            Recover Latch&hellip;
                        </button>
                    </div>

                    <!-- E-STOP Dispatch Outcome & Local Worker Stop Status -->
                    <div
                        v-if="safety.estopOutcome.value !== 'idle'"
                        class="rounded-lg px-4 py-2 text-xs font-mono flex flex-wrap items-center justify-between gap-2"
                        role="status"
                        :style="tintStyle(safety.estopOutcome.value === 'failed' ? RED : safety.estopOutcome.value === 'acknowledged' ? GREEN : CYAN, 12, 28)"
                    >
                        <span>
                            {{ safety.estopOutcomeMessage.value }}
                            <template v-if="safety.localStopState.value === 'failed' || safety.localStopState.value === 'timed_out'">
                                · Local worker stop {{ safety.localStopState.value }} ({{ safety.localStopError.value }})
                            </template>
                        </span>
                        <span class="text-[10px]" :style="{ color: MUTED }">
                            {{ formatClockTime(safety.estopOutcomeAtMs.value) }}
                        </span>
                    </div>

                    <!-- WORKSPACE 1: Operator Overview -->
                    <div v-show="activeView === 'overview'">
                        <OperatorOverview
                            :sources="sourceDescriptors"
                            :selected-source-key="selectedSourceKey"
                            :alerts="attentionAlerts"
                            :core-overview="coreOverview"
                            :core-error="coreError"
                            :signaling-status="signalingSummary.status"
                            :signaling-total="signalingSummary.total"
                            @inspect-source="handleOverviewInspect"
                            @navigate-workspace="(ws) => selectView(ws)"
                        />
                    </div>

                    <!-- Scoped GSM Error & Pre-Flight Readiness Helper (ONLY inside 2G GSM BTS workspace) -->
                    <div v-show="activeView === 'gsm'" class="space-y-3">
                        <div
                            v-if="osmoError"
                            class="rounded-lg px-4 py-2.5 flex items-center justify-between gap-3 text-xs font-mono"
                            role="alert"
                            :style="tintStyle(RED, 14, 35)"
                        >
                            <span class="flex items-center gap-2 min-w-0">
                                <AlertTriangle class="w-4 h-4 shrink-0" />
                                <span class="break-words"><strong>GSM Worker Fault:</strong> {{ osmoError }}</span>
                            </span>
                            <button
                                type="button"
                                class="p-1 rounded hover:bg-white/10 shrink-0"
                                aria-label="Dismiss GSM error"
                                @click="osmoError = null"
                            >
                                <X class="w-4 h-4" />
                            </button>
                        </div>

                        <div
                            v-if="!btsRunning"
                            class="space-y-2"
                            aria-label="GSM pre-flight bench readiness"
                        >
                            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                <div
                                    v-for="(step, idx) in gsmReadiness.steps"
                                    :key="step.id"
                                    class="rounded-md px-3 py-2 flex items-center gap-2 text-[11px] font-mono"
                                    :style="step.complete
                                        ? tintStyle(GREEN, 10, 25)
                                        : step.blocked
                                            ? tintStyle(AMBER, 12, 28)
                                            : { background: SD, border: '1px solid oklch(1 0 0 / 8%)', color: SECONDARY_INK }"
                                >
                                    <span
                                        class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[10px] font-bold shrink-0"
                                        :style="tintStyle(step.complete ? GREEN : step.blocked ? AMBER : GOLD, 16, 35)"
                                    >
                                        {{ idx + 1 }}
                                    </span>
                                    <span class="truncate">{{ step.detail }}</span>
                                </div>
                            </div>
                            <div
                                v-if="gsmReadiness.primaryBlocker"
                                data-testid="gsm-readiness-blocker"
                                class="text-[11px] font-mono px-1"
                                :style="{ color: AMBER }"
                            >
                                {{ gsmReadiness.primaryBlocker }}
                            </div>
                        </div>
                    </div>

                    <!-- Combined Flex Container for Passive RX (order-1 controls + order-2 Spectrum + order-3 RFIC Inspector), Dedicated Spectrum, and GSM -->
                    <div
                        v-show="activeView === 'usdr' || activeView === 'spectrum' || activeView === 'gsm'"
                        class="flex flex-col gap-4"
                    >
                        <!-- 2G GSM BTS Control Panel (order-1 when in gsm) -->
                        <div v-show="activeView === 'gsm'" class="order-1">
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
                                :show-kpis="true"
                                :plmn-label="livePlmnLabel"
                                :emergency-calls-allowed="liveEmergencyAllowed"
                                :readiness="gsmReadiness"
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

                        <!-- Passive RX Primary Bar (order-1) + Deep RFIC Inspector (order-3) via display:contents -->
                        <div v-show="activeView === 'usdr'" class="contents">
                            <UsdrRficDeck
                                ref="usdrDeckRef"
                                :gsm-bts-running="btsRunning"
                                :lte-active-bus="lteState?.rfRadiating ? lteState.config.waveletBus : null"
                                :active-xmass-bus="
                                    xmassState?.spectrumStream.active
                                        ? `pci${xmassState.slots.find((s) => s.slot === xmassState!.spectrumStream.slot)?.devicePath ?? ''}`
                                        : null
                                "
                                :authoritative-bus-claims="authoritativeBusClaims"
                                :safety-latched="safety.isLatched.value"
                                :command-controller="commandController"
                                @state-change="handleUsdrStateChange"
                                @spectrum-frame="handleUsdrSpectrumFrame"
                                @ws-state-change="(st) => spectrumStore.setSourceWsState('usdr-passive', st)"
                                @poll-error="(err) => (usdrError = err)"
                                @auth-expired="forwardAuthExpired"
                                @audit-rfic-vl="handleUsdrRficVlAudit"
                            />
                        </div>

                        <!-- Persistent Single-Instance Scoped Spectrum & Waterfall (order-2 right below Passive RX bar!) -->
                        <div class="order-2">
                            <SpectrumWaterfall
                                ref="spectrumRef"
                                :session="activeSpectrumSession"
                                :visible="activeView === 'usdr' || activeView === 'spectrum' || activeView === 'gsm'"
                                :compact="activeView === 'gsm'"
                                :show-source-selector="activeView === 'spectrum'"
                                :available-sources="spectrumSourceOptions"
                                @select-source="(k) => (explicitSpectrumSource = k)"
                                @reset-peak="(ch) => spectrumStore.resetPeakHold(activeSpectrumSourceKey, ch)"
                                @snap-analyze="handleSnapAnalyze"
                            />
                        </div>
                    </div>

                    <!-- Osmocom Core & HLR Subscriber Ops Deck -->
                    <div v-show="activeView === 'core'">
                        <CoreOpsDeck
                            ref="coreDeckRef"
                            @overview-change="(ov) => { coreOverview = ov; coreError = null; }"
                            @poll-error="(err) => (coreError = err)"
                            @auth-expired="forwardAuthExpired"
                            @audit-core-vl="handleCoreVlAudit"
                        />
                    </div>

                    <!-- Wavelet xMASS 8x8 PCIe Control Plane -->
                    <div v-show="activeView === 'xmass'">
                        <XmassControlDeck
                            ref="xmassDeckRef"
                            @state-change="handleXmassStateChange"
                            @spectrum-stream-change="handleXmassSpectrumChange"
                            @open-waterfall="selectView('spectrum', `xmass:${xmassState?.spectrumStream.slot ?? 'B'}` as OperatorSourceKey)"
                            @poll-error="(err) => (xmassError = err)"
                            @auth-expired="forwardAuthExpired"
                            @audit-cal-vl="handleXmassCalVlAudit"
                        />
                    </div>

                    <!-- 4G LTE (srsENB) Multi-RAT Deck -->
                    <div v-show="activeView === 'lte'">
                        <LteEnbDeck
                            ref="lteDeckRef"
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
                            :authoritative-bus-claims="authoritativeBusClaims"
                            @state-change="(s) => { lteState = s; lteError = s.lastError; }"
                            @poll-error="(err) => (lteError = err)"
                            @auth-expired="forwardAuthExpired"
                            @audit-lte-vl="handleLteVlAudit"
                        />
                    </div>

                    <!-- Live GSMTAP Signaling Trace & PCAP Lens -->
                    <div v-show="activeView === 'signaling'">
                        <SignalingDeck
                            ref="signalingRef"
                            @summary-change="(s) => { signalingSummary = s; signalingError = null; }"
                            @poll-error="(err) => (signalingError = err)"
                            @auth-expired="forwardAuthExpired"
                            @audit-signaling-vl="handleSignalingVlAudit"
                        />
                    </div>

                    <!-- Local Nemotron 3.5 Super VL RF Copilot -->
                    <div v-show="activeView === 'copilot'">
                        <NemotronCopilot
                            ref="copilotRef"
                            :rx-gain="rxGain"
                            :tx-gain="txGain"
                            :active-source-key="selectedSourceKey"
                            :active-source-label="selectedSourceDescriptor.label"
                            :active-session-id="selectedSourceDescriptor.sessionId"
                            :active-source-rx-only="selectedSourceDescriptor.rxOnly"
                            :return-context="returnContext"
                            :staged-evidence="stagedCopilotEvidence"
                            :capture-evidence="captureCurrentCopilotEvidence"
                            :execute-action="executeCopilotAction"
                            @status-change="(s) => (aiStatus = s)"
                            @analyzing-change="(v) => (copilotAnalyzing = v)"
                            @return-to-origin="handleCopilotReturn"
                        />
                    </div>

                    <!-- Stack Topology View -->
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
                                :rx-frequency-mhz="formatFreqFromKhz(rxFrequency)"
                                :tx-frequency-mhz="formatFreqFromKhz(txFrequency)"
                                :rx-gain="rxGain"
                                :tx-gain="txGain"
                                :plmn-label="livePlmnLabel"
                                :encryption-label="liveEncryptionLabel"
                                :emergency-calls-allowed="liveEmergencyAllowed"
                            />
                        </section>
                    </div>

                    <!-- Osmo-BTS Log Console (mounted via v-show to preserve live logs) -->
                    <section
                        v-show="activeView === 'gsm' || activeView === 'logs'"
                        class="glass-card gold-accent-top p-4 flex flex-col"
                        :style="{ height: activeView === 'logs' ? 'calc(100vh - 200px)' : '320px' }"
                        aria-label="Osmo-BTS log console"
                    >
                        <div class="flex items-center justify-between gap-2 mb-3 shrink-0">
                            <div class="flex items-center gap-2">
                                <Terminal class="w-4 h-4" :style="{ color: GOLD }" />
                                <h2 class="text-sm font-semibold" :style="{ color: BRIGHT }">
                                    Osmo-BTS Telemetry Log
                                </h2>
                            </div>
                            <span class="status-pill font-mono tabular-nums" :style="tintStyle(CYAN, 10, 24)">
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

        <!-- Deliberate Safety Latch Recovery Dialog -->
        <SafetyLatchDialog
            v-model="latchDialogOpen"
            :safety-status="safety.effectiveStatus.value"
            :safety-freshness="safety.safetyFreshness.value"
            :latch-timestamp-ms="safety.latchTimestampMs.value"
            :busy="safety.safetyBusy.value"
            :clear-error="safety.clearError.value"
            @confirm-clear="handleConfirmLatchClear"
        />
    </div>
</template>

<style lang="scss" src="@websdr/vue3-components/styles/variables.css" />
<style lang="css" src="@websdr/vue3-components/styles/list.css" />
<style lang="css" src="@websdr/vue3-components/styles/dropdown.css" />
<style lang="css" src="@websdr/vue3-components/styles/log-area.css" />
<style lang="css" src="@websdr/vue3-components/styles/sdr-input.css" />
<style lang="css" src="@osmoweb/vue3-components/styles/bts-input.css" />
<style lang="scss" src="@/styles/osmo-main.scss" />
