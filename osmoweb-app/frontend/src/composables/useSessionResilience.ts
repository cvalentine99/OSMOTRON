import { ref } from 'vue';
import type { OperatorSourceKey, SignalingInspectionState, WorkspaceView } from '@/types/console';

const RELOAD_CONTEXT_KEY = 'osmotron:reload-context';

export interface ReloadRestoreContext {
    view: WorkspaceView;
    sourceKey: OperatorSourceKey;
    signalingState?: SignalingInspectionState;
    savedAtMs: number;
}

export function isAuthFailureError(err: unknown): boolean {
    const parts: string[] = [];
    if (err instanceof Error) {
        parts.push(err.message);
        const cause = (err as { cause?: unknown }).cause;
        if (cause !== undefined) {
            parts.push(typeof cause === 'string' ? cause : JSON.stringify(cause));
        }
    } else {
        parts.push(String(err));
    }
    return /\b401\b|\bunauthorized\b|session.*expired/i.test(parts.join(' '));
}

export function createSessionResilience() {
    const swUpdateReady = ref(false);
    const swUpdateDeferred = ref(false);
    const reloadReconciledNotice = ref<string | null>(null);
    const authExpired = ref(false);
    const authError = ref<string | null>(null);
    const reauthBusy = ref(false);
    const peerTabs = ref<Array<{ tabId: string; view: WorkspaceView; sourceKey: OperatorSourceKey; updatedAtMs: number }>>([]);

    const tabId = globalThis.crypto?.randomUUID?.() ?? `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let channel: BroadcastChannel | null = null;
    let isActiveCheck: (() => boolean) | null = null;

    function handleSwUpdateEvent() {
        swUpdateReady.value = true;
        if (isActiveCheck && isActiveCheck()) {
            swUpdateDeferred.value = true;
        }
    }

    function consumeReloadContext(): ReloadRestoreContext | null {
        try {
            const raw = globalThis.sessionStorage?.getItem(RELOAD_CONTEXT_KEY);
            if (!raw) return null;
            globalThis.sessionStorage?.removeItem(RELOAD_CONTEXT_KEY);
            const parsed = JSON.parse(raw) as Partial<ReloadRestoreContext>;
            if (!parsed || typeof parsed.view !== 'string' || typeof parsed.sourceKey !== 'string') {
                return null;
            }
            reloadReconciledNotice.value =
                'Application updated and reloaded. Runtime state was reconciled read-only from backend; re-confirm hardware containment before any TX.';
            return {
                view: parsed.view as WorkspaceView,
                sourceKey: parsed.sourceKey as OperatorSourceKey,
                signalingState: parsed.signalingState,
                savedAtMs: typeof parsed.savedAtMs === 'number' ? parsed.savedAtMs : Date.now(),
            };
        } catch {
            return null;
        }
    }

    function applyDeferredUpdateReload(ctx: {
        view: WorkspaceView;
        sourceKey: OperatorSourceKey;
        signalingState?: SignalingInspectionState;
    }) {
        try {
            // Save strictly non-authoritative view/source/filter context — never containment acks or auto-start flags.
            const safePayload: ReloadRestoreContext = {
                view: ctx.view,
                sourceKey: ctx.sourceKey,
                ...(ctx.signalingState ? { signalingState: ctx.signalingState } : {}),
                savedAtMs: Date.now(),
            };
            globalThis.sessionStorage?.setItem(RELOAD_CONTEXT_KEY, JSON.stringify(safePayload));
        } catch {
            // ignore storage failure
        }
        window.location.reload();
    }

    function notifyAuthExpired(reason: string) {
        authExpired.value = true;
        authError.value = reason;
    }

    function clearAuthExpired() {
        authExpired.value = false;
        authError.value = null;
    }

    function broadcastPresence(view: WorkspaceView, sourceKey: OperatorSourceKey) {
        if (!channel) return;
        try {
            channel.postMessage({
                type: 'TAB_PRESENCE',
                tabId,
                view,
                sourceKey,
                updatedAtMs: Date.now(),
            });
        } catch {
            // ignore channel errors
        }
    }

    function attach(opts: {
        hasActiveOrPendingWork: () => boolean;
        onReauthRequested?: () => Promise<void>;
    }) {
        isActiveCheck = opts.hasActiveOrPendingWork;
        if (typeof window !== 'undefined') {
            const win = window as Window & { __osmotronSwUpdatePending?: boolean };
            if (win.__osmotronSwUpdatePending) {
                win.__osmotronSwUpdatePending = false;
                handleSwUpdateEvent();
            }
            window.addEventListener('osmotron:sw-update-ready', handleSwUpdateEvent);
        }

        if (typeof BroadcastChannel !== 'undefined') {
            try {
                channel = new BroadcastChannel('osmotron-tab-presence');
                channel.onmessage = (evt) => {
                    const msg = evt.data as {
                        type?: string;
                        tabId?: string;
                        view?: WorkspaceView;
                        sourceKey?: OperatorSourceKey;
                        updatedAtMs?: number;
                    };
                    if (!msg || msg.tabId === tabId) return;
                    if (msg.type === 'TAB_PRESENCE' && msg.tabId && msg.view && msg.sourceKey) {
                        const now = Date.now();
                        const filtered = peerTabs.value.filter(
                            (p) => p.tabId !== msg.tabId && now - p.updatedAtMs < 30_000,
                        );
                        filtered.push({
                            tabId: msg.tabId,
                            view: msg.view,
                            sourceKey: msg.sourceKey,
                            updatedAtMs: msg.updatedAtMs ?? now,
                        });
                        peerTabs.value = filtered;
                    } else if (msg.type === 'TAB_CLOSED' && msg.tabId) {
                        peerTabs.value = peerTabs.value.filter((p) => p.tabId !== msg.tabId);
                    }
                };
            } catch {
                channel = null;
            }
        }
    }

    function detach() {
        if (typeof window !== 'undefined') {
            window.removeEventListener('osmotron:sw-update-ready', handleSwUpdateEvent);
        }
        if (channel) {
            try {
                channel.postMessage({ type: 'TAB_CLOSED', tabId });
                channel.close();
            } catch {
                // ignore
            }
            channel = null;
        }
    }

    return {
        tabId,
        swUpdateReady,
        swUpdateDeferred,
        reloadReconciledNotice,
        authExpired,
        authError,
        reauthBusy,
        peerTabs,
        consumeReloadContext,
        applyDeferredUpdateReload,
        notifyAuthExpired,
        clearAuthExpired,
        broadcastPresence,
        attach,
        detach,
    };
}
