<script lang="ts">
import { defineComponent } from 'vue';
import OsmoMain from './components/OsmoMain.vue';

export default defineComponent({
    name: 'App',
    components: {
        OsmoMain,
    },
});
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Radio, RefreshCw, ShieldAlert } from 'lucide-vue-next';
import { apiFetch, login } from '@websdr/frontend-core';
import { BRIGHT, GOLD, MUTED, RED, tintStyle } from '@/lib/obsidian';

const TOKEN_REFRESH_INTERVAL_MS = 45 * 60 * 1000;

const authReady = ref(false);
const authLoading = ref(false);
const authError = ref<string | null>(null);
const sessionExpired = ref(false);
const sessionExpireReason = ref<string | null>(null);
let refreshTimer: ReturnType<typeof setInterval> | undefined;

const authErrorDisplay = computed(() => {
    if (!authError.value) return null;
    return /^login failed:/i.test(authError.value)
        ? authError.value
        : `Login failed: ${authError.value}`;
});

function stopTokenRefresh() {
    if (refreshTimer !== undefined) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
    }
}

async function refreshSession() {
    try {
        await apiFetch('/api/auth/refresh', { method: 'POST' });
        sessionExpired.value = false;
        sessionExpireReason.value = null;
    } catch (err) {
        console.warn('Background session token refresh failed, attempting re-login', err);
        try {
            await login();
            sessionExpired.value = false;
            sessionExpireReason.value = null;
        } catch (loginErr) {
            const msg = loginErr instanceof Error ? loginErr.message : String(loginErr);
            sessionExpired.value = true;
            sessionExpireReason.value = `Session expired (${msg}) — backend telemetry paused until re-authenticated.`;
            window.dispatchEvent(new CustomEvent('osmotron:auth-expired', { detail: sessionExpireReason.value }));
            console.warn('Session re-login failed', loginErr);
        }
    }
}

function startTokenRefresh() {
    stopTokenRefresh();
    refreshTimer = setInterval(() => {
        void refreshSession();
    }, TOKEN_REFRESH_INTERVAL_MS);
}

async function performLogin() {
    if (authLoading.value) return;
    authLoading.value = true;
    authError.value = null;

    try {
        await login();
        authReady.value = true;
        sessionExpired.value = false;
        sessionExpireReason.value = null;
        startTokenRefresh();
    } catch (err) {
        authReady.value = false;
        authError.value = err instanceof Error ? err.message : String(err);
        console.warn('Auto login failed', err);
    } finally {
        authLoading.value = false;
    }
}

async function handleReauthenticate(): Promise<void> {
    if (authLoading.value) return;
    authLoading.value = true;
    try {
        await login();
        sessionExpired.value = false;
        sessionExpireReason.value = null;
        window.dispatchEvent(new CustomEvent('osmotron:auth-restored'));
        startTokenRefresh();
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sessionExpired.value = true;
        sessionExpireReason.value = `Re-authentication failed: ${msg}`;
    } finally {
        authLoading.value = false;
    }
}

function handleExternalAuthExpired(evt: Event) {
    const custom = evt as CustomEvent<string | undefined>;
    sessionExpired.value = true;
    sessionExpireReason.value =
        typeof custom.detail === 'string' && custom.detail.trim()
            ? custom.detail
            : 'Session authorization expired (HTTP 401) — re-authenticate to resume backend updates.';
}

function handleBeforeUnload() {
    /*
     * Do not logout on tab close: all tabs share the same session cookie.
     */
}

onMounted(() => {
    void performLogin();
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('osmotron:auth-expired', handleExternalAuthExpired);
});

onBeforeUnmount(() => {
    stopTokenRefresh();
    window.removeEventListener('beforeunload', handleBeforeUnload);
    window.removeEventListener('osmotron:auth-expired', handleExternalAuthExpired);
});
</script>

<template>
    <div class="obsidian-shell h-screen w-screen overflow-hidden bg-background text-foreground">
        <OsmoMain
            v-if="authReady"
            :auth-expired="sessionExpired"
            :auth-expire-reason="sessionExpireReason"
            :reauth-busy="authLoading"
            @reauthenticate="handleReauthenticate"
        />
        <div
            v-else
            class="h-full w-full grid-pattern flex items-center justify-center p-6"
            role="status"
        >
            <div class="glass-card gold-accent-top w-full max-w-md p-6 space-y-4">
                <div class="flex items-center gap-3">
                    <div
                        class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                        :style="tintStyle(authErrorDisplay ? RED : GOLD, 14, 30)"
                    >
                        <ShieldAlert v-if="authErrorDisplay" class="w-5 h-5" />
                        <Radio v-else class="w-5 h-5" />
                    </div>
                    <div>
                        <h1 class="text-sm font-bold tracking-wider gradient-text">
                            OSMOTRON
                        </h1>
                        <p class="text-[10px] font-mono uppercase tracking-widest" :style="{ color: MUTED }">
                            Valentine RF · Instrument Panel
                        </p>
                    </div>
                </div>

                <div
                    class="recessed-well p-3.5 text-xs font-mono leading-relaxed"
                    :style="{ color: authErrorDisplay ? RED : BRIGHT }"
                >
                    <span v-if="!authErrorDisplay" class="inline-flex items-center gap-2">
                        <span class="relative flex h-2 w-2">
                            <span
                                class="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75"
                                :style="{ background: GOLD }"
                            />
                            <span
                                class="relative inline-flex rounded-full h-2 w-2"
                                :style="{ background: GOLD }"
                            />
                        </span>
                        Establishing authenticated session...
                    </span>
                    <span v-else>{{ authErrorDisplay }}</span>
                </div>

                <div v-if="authErrorDisplay" class="flex justify-end">
                    <button
                        type="button"
                        class="runtime-button inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-[11px] font-semibold"
                        :disabled="authLoading"
                        @click="performLogin"
                    >
                        <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': authLoading }" />
                        {{ authLoading ? 'Retrying...' : 'Retry Handshake' }}
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>

<style lang="scss" src="@/styles/app.scss" />
