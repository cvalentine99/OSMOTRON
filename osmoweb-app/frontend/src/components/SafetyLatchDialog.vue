<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { AlertTriangle, ShieldCheck, X } from 'lucide-vue-next';
import { formatAge, formatClockTime, formatTemperatureC } from '@/lib/telemetryFormat';
import type { HardwareSafetyStatus } from '@/services/safety';
import type { SafetyFreshness } from '@/composables/useSafetyController';
import {
    AMBER,
    BRIGHT,
    GOLD,
    GREEN,
    MUTED,
    RED,
    SD,
    SECONDARY_INK,
    tintStyle,
} from '@/lib/obsidian';

const props = defineProps<{
    modelValue: boolean;
    safetyStatus: HardwareSafetyStatus | null;
    safetyFreshness: SafetyFreshness;
    latchTimestampMs: number | null;
    busy: boolean;
    clearError: string | null;
}>();

const emit = defineEmits<{
    (event: 'update:modelValue', open: boolean): void;
    (event: 'confirm-clear'): void;
}>();

const dialogRef = ref<HTMLElement | null>(null);
const closeBtnRef = ref<HTMLButtonElement | null>(null);
const confirmed = ref(false);
let previouslyFocused: HTMLElement | null = null;

function close() {
    confirmed.value = false;
    emit('update:modelValue', false);
}

function handleKeydown(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
    }
    if (event.key !== 'Tab' || !dialogRef.value) return;
    const focusables = Array.from(
        dialogRef.value.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
    }
}

watch(
    () => props.modelValue,
    async (open) => {
        if (open) {
            confirmed.value = false;
            previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            await nextTick();
            closeBtnRef.value?.focus();
        } else {
            previouslyFocused?.focus();
            previouslyFocused = null;
        }
    },
);

onBeforeUnmount(() => {
    previouslyFocused?.focus();
});
</script>

<template>
    <Teleport to="body">
        <div
            v-if="modelValue"
            ref="dialogRef"
            data-testid="safety-latch-dialog"
            class="fixed inset-0 z-50 flex items-center justify-center p-4"
            style="background: oklch(0 0 0 / 72%)"
            role="dialog"
            aria-modal="true"
            aria-labelledby="latch-recovery-title"
            @click.self="close"
            @keydown="handleKeydown"
        >
            <section class="glass-card gold-accent-top w-full max-w-lg p-5 space-y-4" style="background: oklch(0.09 0.006 260)">
                <header class="flex items-start justify-between gap-3">
                    <div class="flex items-center gap-2.5">
                        <AlertTriangle class="w-5 h-5 shrink-0" :style="{ color: RED }" />
                        <div>
                            <h2 id="latch-recovery-title" class="text-sm font-bold" :style="{ color: BRIGHT }">
                                Safety Latch Recovery
                            </h2>
                            <p class="text-[11px] font-mono" :style="{ color: MUTED }">
                                Deliberate backend interlock clear — separate from E-STOP trigger
                            </p>
                        </div>
                    </div>
                    <button
                        ref="closeBtnRef"
                        type="button"
                        class="p-1 rounded hover:bg-white/10"
                        aria-label="Close safety latch recovery dialog"
                        @click="close"
                    >
                        <X class="w-4 h-4" />
                    </button>
                </header>

                <dl class="runtime-evidence-facts recessed-well p-3.5">
                    <dt>Latch State</dt>
                    <dd :style="{ color: RED }">
                        {{ safetyStatus?.thermalTripped ? 'THERMAL CUTOFF LATCHED' : 'HARDWARE E-STOP LATCHED' }}
                    </dd>
                    <dt>Trip Reason</dt>
                    <dd>{{ safetyStatus?.tripReason || 'Unavailable' }}</dd>
                    <dt>Latched At</dt>
                    <dd>{{ formatClockTime(latchTimestampMs) }} ({{ formatAge(latchTimestampMs) }})</dd>
                    <dt>Safety Poll</dt>
                    <dd :style="{ color: safetyFreshness === 'current' ? GREEN : AMBER }">
                        {{ safetyFreshness.toUpperCase() }}
                    </dd>
                    <dt>Bus Thermal</dt>
                    <dd>
                        <template v-if="safetyStatus?.busTemps.length">
                            {{ safetyStatus.busTemps.map((b) => `${b.bus}: ${formatTemperatureC(b.tempC)}`).join(' · ') }}
                        </template>
                        <template v-else>No active thermal readings</template>
                    </dd>
                    <template v-if="safetyStatus?.estopInProgress">
                        <dt>Teardown</dt>
                        <dd :style="{ color: AMBER }">
                            In progress{{ safetyStatus.pendingTeardownHandlers?.length ? ` (${safetyStatus.pendingTeardownHandlers.join(', ')})` : '' }} — clear locked until settled
                        </dd>
                    </template>
                </dl>

                <div v-if="clearError" class="rounded p-3 text-xs font-mono" role="alert" :style="tintStyle(RED, 14, 34)">
                    {{ clearError }}
                </div>

                <label
                    class="flex items-start gap-2.5 rounded p-3 text-xs font-mono select-none"
                    :style="{ background: SD, border: '1px solid oklch(1 0 0 / 10%)', color: SECONDARY_INK }"
                >
                    <input
                        data-testid="latch-confirm-checkbox"
                        v-model="confirmed"
                        type="checkbox"
                        class="mt-0.5 h-4 w-4 rounded accent-amber-400 shrink-0"
                    />
                    <span>
                        I have verified that all RF containment, thermal limits, and bench wiring are safe before requesting backend latch clear.
                    </span>
                </label>

                <div class="flex items-center justify-end gap-2">
                    <button
                        type="button"
                        class="px-3 py-1.5 rounded text-xs font-mono"
                        :style="{ background: SD, border: '1px solid oklch(1 0 0 / 10%)', color: SECONDARY_INK }"
                        @click="close"
                    >
                        Cancel
                    </button>
                    <button
                        data-testid="latch-confirm-clear-btn"
                        type="button"
                        class="runtime-button inline-flex items-center gap-1.5 rounded px-3.5 py-1.5 text-xs font-bold uppercase tracking-wider"
                        :style="tintStyle(GOLD, 16, 36)"
                        :disabled="!confirmed || busy || Boolean(safetyStatus?.estopInProgress)"
                        @click="emit('confirm-clear')"
                    >
                        <ShieldCheck class="w-4 h-4" />
                        {{ safetyStatus?.estopInProgress ? 'Teardown Active...' : (busy ? 'Clearing...' : 'Request Latch Clear') }}
                    </button>
                </div>
            </section>
        </div>
    </Teleport>
</template>
