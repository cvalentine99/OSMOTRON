import { ref } from 'vue';
import type {
    OperatorSourceKey,
    ReturnNavigationContext,
    SignalingInspectionState,
    WorkspaceView,
} from '@/types/console';

export interface WorkspaceMetaEntry {
    id: WorkspaceView;
    label: string;
    title: string;
    subtitle: string;
}

export const WORKSPACE_META: Record<WorkspaceView, WorkspaceMetaEntry> = {
    overview: {
        id: 'overview',
        label: 'Overview',
        title: 'OSMOTRON Operator Overview',
        subtitle: 'Source health, active radio claims, attention alerts, and direct drill-down.',
    },
    usdr: {
        id: 'usdr',
        label: 'Passive RX',
        title: 'Passive RX Spectrum & uSDR RFIC',
        subtitle: 'Zero-RF receive-only Wavelet uSDR wideband spectrum analyzer and LMS6002D RFIC controls.',
    },
    spectrum: {
        id: 'spectrum',
        label: 'Spectrum & Waterfall',
        title: 'RF Spectrum & Thermal Waterfall',
        subtitle: 'Scoped 512-point Hann-windowed IQ FFT, peak hold, and provenance-bound VL capture.',
    },
    copilot: {
        id: 'copilot',
        label: 'RF Copilot (VL)',
        title: 'Nemotron 3.5 Super VL · RF Copilot',
        subtitle: 'Local air-gap multimodal spectrum & telemetry analyst with human-approved action verification.',
    },
    gsm: {
        id: 'gsm',
        label: '2G GSM BTS',
        title: '2G GSM BTS & Transceiver Deck',
        subtitle: 'WebUSB Wavelet uSDR binding, OsmoBSC ARFCN tuner, WASM Pthreads TRX, and RF containment gate.',
    },
    lte: {
        id: 'lte',
        label: '4G LTE (srsENB)',
        title: '4G LTE eNodeB (srsENB · Wavelet SoapyUSDR)',
        subtitle: 'Managed srsRAN 4G eNodeB launcher, EARFCN/PRB tuner, UE KPIs, and MAC/S1AP PCAP export.',
    },
    xmass: {
        id: 'xmass',
        label: 'xMASS 8×8 Array',
        title: 'Wavelet xMASS · 8×8 MIMO Array',
        subtitle: 'PCIe 3.0 x2 4× LMS7002M array — xmass_ctrl P0/P1, LMK05318B clocking, and zero-RF calibration.',
    },
    core: {
        id: 'core',
        label: 'Core & SIMs',
        title: 'Osmocom Core & HLR Subscriber Ops',
        subtitle: '5-daemon VTY telemetry (osmo-bsc, msc, hlr, mgw, stp) and HLR SIM/IMSI provisioning.',
    },
    signaling: {
        id: 'signaling',
        label: 'Signaling & PCAP',
        title: 'Live GSMTAP Signaling & PCAP Lens',
        subtitle: 'Real-time GSMTAP v2 & Abis OML/RSL decoder, Wireshark PCAP export, and call-flow inspection.',
    },
    topology: {
        id: 'topology',
        label: 'Stack Topology',
        title: '2G SDR Stack Topology',
        subtitle: 'End-to-end dataflow across Wavelet uSDR, browser WASM Pthreads, NestJS bridge, and Osmocom core.',
    },
    logs: {
        id: 'logs',
        label: 'BTS Log Stream',
        title: 'Osmo-BTS Live Log Stream',
        subtitle: 'Real-time subsystem telemetry from osmo-bts-trx WebAssembly worker and Abis transport.',
    },
};

const VALID_VIEWS = new Set<string>(Object.keys(WORKSPACE_META));

export function normalizeWorkspaceView(raw: unknown): WorkspaceView {
    if (raw === 'deck' || raw === 'rf') return 'gsm';
    if (typeof raw === 'string' && VALID_VIEWS.has(raw)) {
        return raw as WorkspaceView;
    }
    return 'overview';
}

export function createNavigationHistory(initialView: WorkspaceView = 'overview', initialSource: OperatorSourceKey = 'usdr-passive') {
    const activeView = ref<WorkspaceView>(initialView);
    const selectedSourceKey = ref<OperatorSourceKey>(initialSource);
    const returnContext = ref<ReturnNavigationContext | null>(null);
    const signalingInspection = ref<SignalingInspectionState>({
        activeFilter: 'all',
        searchQuery: '',
        selectedSeq: null,
        newestFirst: false,
    });

    function syncUrlHash(view: WorkspaceView, sourceKey: OperatorSourceKey, replace = false) {
        if (typeof window === 'undefined' || !window.history) return;
        try {
            const hash = `#${view}`;
            const state = { view, sourceKey };
            if (replace) {
                window.history.replaceState(state, '', hash);
            } else if (window.location.hash !== hash) {
                window.history.pushState(state, '', hash);
            }
        } catch {
            // ignore history errors in restricted frames
        }
    }

    function navigateTo(
        view: WorkspaceView,
        opts?: { sourceKey?: OperatorSourceKey; pushHistory?: boolean },
    ) {
        const nextView = normalizeWorkspaceView(view);
        if (opts?.sourceKey) {
            selectedSourceKey.value = opts.sourceKey;
        }
        activeView.value = nextView;
        syncUrlHash(nextView, selectedSourceKey.value, opts?.pushHistory === false);
    }

    function captureReturnContext(
        sourceLabel: string,
        opts?: {
            workspace?: WorkspaceView;
            sourceKey?: OperatorSourceKey;
            signalingState?: SignalingInspectionState;
        },
    ): ReturnNavigationContext {
        const ws = opts?.workspace ?? activeView.value;
        const src = opts?.sourceKey ?? selectedSourceKey.value;
        const ctx: ReturnNavigationContext = {
            workspace: ws,
            workspaceLabel: WORKSPACE_META[ws].label,
            sourceKey: src,
            sourceLabel,
            ...(opts?.signalingState ? { signalingState: { ...opts.signalingState } } : {}),
            capturedAtMs: Date.now(),
        };
        returnContext.value = ctx;
        return ctx;
    }

    function returnFromCopilot(): ReturnNavigationContext | null {
        const ctx = returnContext.value;
        if (!ctx) {
            navigateTo('overview');
            return null;
        }
        selectedSourceKey.value = ctx.sourceKey;
        if (ctx.signalingState) {
            signalingInspection.value = { ...ctx.signalingState };
        }
        activeView.value = ctx.workspace;
        syncUrlHash(ctx.workspace, ctx.sourceKey, false);
        return ctx;
    }

    function handlePopState(event: PopStateEvent) {
        const st = event.state as { view?: unknown; sourceKey?: OperatorSourceKey } | null;
        const hashRaw = typeof window !== 'undefined' ? window.location.hash.replace(/^#/, '') : '';
        const targetView = st?.view !== undefined ? normalizeWorkspaceView(st.view) : normalizeWorkspaceView(hashRaw);
        activeView.value = targetView;
        if (st?.sourceKey) {
            selectedSourceKey.value = st.sourceKey;
        }
    }

    function attachListeners() {
        if (typeof window === 'undefined') return;
        const hashRaw = window.location.hash.replace(/^#/, '');
        if (hashRaw) {
            activeView.value = normalizeWorkspaceView(hashRaw);
        }
        syncUrlHash(activeView.value, selectedSourceKey.value, true);
        window.addEventListener('popstate', handlePopState);
    }

    function detachListeners() {
        if (typeof window === 'undefined') return;
        window.removeEventListener('popstate', handlePopState);
    }

    return {
        activeView,
        selectedSourceKey,
        returnContext,
        signalingInspection,
        navigateTo,
        captureReturnContext,
        returnFromCopilot,
        attachListeners,
        detachListeners,
    };
}
