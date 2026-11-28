<script setup lang="ts">
import { computed } from 'vue';
import { BRIGHT, CYAN, GOLD, GREEN, MUTED, ORANGE, PURPLE, RED, SD } from '@/lib/obsidian';

const props = withDefaults(defineProps<{
    deviceSelected: boolean;
    deviceName?: string;
    workerReady: boolean;
    running: boolean;
    linkUp: boolean;
    cloudConnected: boolean;
    usbErrors: number;
    rxFrequencyMhz?: string;
    txFrequencyMhz?: string;
    rxGain: number;
    txGain: number;
    plmnLabel?: string;
    encryptionLabel?: string;
    emergencyCallsAllowed?: boolean | null;
    compact?: boolean;
}>(), {
    deviceName: '',
    rxFrequencyMhz: '—',
    txFrequencyMhz: '—',
    plmnLabel: '—',
    encryptionLabel: '',
    emergencyCallsAllowed: null,
    compact: false,
});

const usbColor = computed(() => {
    if (props.usbErrors > 0) return RED;
    if (props.linkUp) return GREEN;
    if (props.deviceSelected) return GOLD;
    return MUTED;
});

const wasmColor = computed(() => {
    if (props.running && props.linkUp) return GREEN;
    if (props.workerReady) return PURPLE;
    return ORANGE;
});

const bridgeColor = computed(() => {
    if (props.cloudConnected) return GREEN;
    if (props.running) return CYAN;
    return GOLD;
});

const coreColor = computed(() => {
    if (props.cloudConnected) return GREEN;
    return CYAN;
});

const edge1Color = computed(() => (props.usbErrors > 0 ? RED : props.linkUp ? GREEN : props.deviceSelected ? GOLD : CYAN));
const edge2Color = computed(() => (props.cloudConnected ? GREEN : props.running ? GOLD : CYAN));
const edge3Color = computed(() => (props.cloudConnected ? GREEN : CYAN));
</script>

<template>
    <div
        class="rounded-lg overflow-hidden"
        :style="{ background: SD, border: '1px solid oklch(1 0 0 / 8%)' }"
    >
        <!-- Compact 4-stage Obsidian swimlane for narrow right inspector column -->
        <div
            v-if="compact"
            class="p-2.5 space-y-2"
            role="list"
            aria-label="Live signal pipeline topology"
        >
            <div
                role="listitem"
                class="rounded px-3 py-2 flex items-center justify-between gap-2"
                :style="{
                    background: 'oklch(0.08 0.005 260)',
                    border: '1px solid oklch(1 0 0 / 7%)',
                    borderLeft: `3px solid ${usbColor}`,
                }"
            >
                <div class="min-w-0">
                    <div class="text-[10.5px] font-semibold truncate" :style="{ color: BRIGHT }">
                        01 · Wavelet uSDR
                    </div>
                    <div class="text-[10px] font-mono truncate" :style="{ color: MUTED }">
                        {{ deviceSelected ? (deviceName || 'USB 3727:1001') : 'USB 3727:1001 · Idle' }}
                    </div>
                </div>
                <span class="text-[9.5px] font-mono font-semibold whitespace-nowrap shrink-0" :style="{ color: GOLD }">
                    {{ rxGain }}/{{ txGain }} dB
                </span>
            </div>

            <div
                role="listitem"
                class="rounded px-3 py-2 flex items-center justify-between gap-2"
                :style="{
                    background: 'oklch(0.08 0.005 260)',
                    border: '1px solid oklch(1 0 0 / 7%)',
                    borderLeft: `3px solid ${wasmColor}`,
                }"
            >
                <div class="min-w-0">
                    <div class="text-[10.5px] font-semibold truncate" :style="{ color: BRIGHT }">
                        02 · WASM BTS Engine
                    </div>
                    <div class="text-[10px] font-mono truncate" :style="{ color: MUTED }">
                        osmo-bts-trx · control.wasm
                    </div>
                </div>
                <span
                    class="text-[9.5px] font-mono font-semibold whitespace-nowrap shrink-0"
                    :style="{ color: workerReady ? GREEN : ORANGE }"
                >
                    {{ workerReady ? 'READY' : 'INIT' }}
                </span>
            </div>

            <div
                role="listitem"
                class="rounded px-3 py-2 flex items-center justify-between gap-2"
                :style="{
                    background: 'oklch(0.08 0.005 260)',
                    border: '1px solid oklch(1 0 0 / 7%)',
                    borderLeft: `3px solid ${bridgeColor}`,
                }"
            >
                <div class="min-w-0">
                    <div class="text-[10.5px] font-semibold truncate" :style="{ color: BRIGHT }">
                        03 · NestJS WS Bridge
                    </div>
                    <div class="text-[10px] font-mono truncate" :style="{ color: MUTED }">
                        :4000 · JWT + Origin Auth
                    </div>
                </div>
                <span class="text-[9.5px] font-mono font-semibold whitespace-nowrap shrink-0" :style="{ color: CYAN }">
                    OML/RSL
                </span>
            </div>

            <div
                role="listitem"
                class="rounded px-3 py-2 flex items-center justify-between gap-2"
                :style="{
                    background: 'oklch(0.08 0.005 260)',
                    border: '1px solid oklch(1 0 0 / 7%)',
                    borderLeft: `3px solid ${coreColor}`,
                }"
            >
                <div class="min-w-0">
                    <div class="text-[10.5px] font-semibold truncate" :style="{ color: BRIGHT }">
                        04 · Osmocom Core
                    </div>
                    <div class="text-[10px] font-mono truncate" :style="{ color: MUTED }">
                        BSC · MSC · HLR · MGW · STP
                    </div>
                </div>
                <span
                    class="text-[9.5px] font-mono font-semibold whitespace-nowrap shrink-0"
                    :style="{ color: cloudConnected ? GREEN : MUTED }"
                >
                    {{ cloudConnected ? 'ONLINE' : 'STANDBY' }}
                </span>
            </div>
        </div>

        <!-- Full-width architectural topology for Stack Topology tab -->
        <svg
            v-else
            viewBox="0 0 960 280"
            class="w-full h-auto block select-none"
            role="img"
            aria-label="OSMOTRON by Valentine RF — SDR architecture topology"
        >
            <defs>
                <pattern id="obsidian-dots-full" width="20" height="20" patternUnits="userSpaceOnUse">
                    <circle cx="1" cy="1" r="0.7" fill="oklch(1 0 0 / 6%)" />
                </pattern>
            </defs>
            <rect width="960" height="280" fill="url(#obsidian-dots-full)" />

            <!-- Zone 1: RF Hardware -->
            <rect
                x="22" y="34" width="200" height="210" rx="14"
                :fill="usbErrors > 0 ? 'oklch(0.628 0.258 29.234 / 7%)' : 'oklch(0.11 0.008 260 / 70%)'"
                :stroke="usbColor"
                :stroke-opacity="usbErrors > 0 ? 0.78 : 0.35"
                :stroke-width="usbErrors > 0 ? 1.8 : 1"
            />
            <text x="38" y="58" :fill="MUTED" font-size="9" font-weight="600" letter-spacing="1.2" font-family="var(--font-sans)">
                ZONE 01 · RF HARDWARE
            </text>
            <circle cx="42" cy="82" r="4" :fill="usbColor" />
            <text x="54" y="86" :fill="BRIGHT" font-size="12" font-weight="700" font-family="var(--font-sans)">
                Wavelet uSDR
            </text>
            <text x="38" y="112" :fill="GOLD" font-size="10.5" font-family="var(--font-mono)">
                {{ deviceSelected ? (deviceName || 'USB 3727:1001') : 'ID 3727:1001 (Idle)' }}
            </text>
            <text x="38" y="136" :fill="CYAN" font-size="10" font-family="var(--font-mono)">
                DL: {{ txFrequencyMhz }}
            </text>
            <text x="38" y="154" :fill="CYAN" font-size="10" font-family="var(--font-mono)">
                UL: {{ rxFrequencyMhz }}
            </text>
            <text x="38" y="178" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                RX Gain: {{ rxGain }} dB
            </text>
            <text x="38" y="196" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                TX Gain: {{ txGain }} dB
            </text>
            <text x="38" y="222" :fill="MUTED" font-size="9.5" font-family="var(--font-mono)">
                WebUSB Bulk EP1/2/3 · CI16
            </text>

            <!-- Zone 2: Browser WASM -->
            <rect
                x="262" y="34" width="204" height="210" rx="14"
                fill="oklch(0.11 0.008 260 / 70%)"
                :stroke="wasmColor"
                stroke-opacity="0.4"
                stroke-width="1"
            />
            <text x="278" y="58" :fill="MUTED" font-size="9" font-weight="600" letter-spacing="1.2" font-family="var(--font-sans)">
                ZONE 02 · BROWSER WORKER
            </text>
            <circle cx="282" cy="82" r="4" :fill="wasmColor" />
            <text x="294" y="86" :fill="BRIGHT" font-size="12" font-weight="700" font-family="var(--font-sans)">
                WASM BTS + TRX
            </text>
            <text x="278" y="112" :fill="PURPLE" font-size="10" font-family="var(--font-mono)">
                osmo-bts-trx-websdr.wasm
            </text>
            <text x="278" y="132" :fill="GOLD" font-size="10" font-family="var(--font-mono)">
                control.wasm (usdr-lib)
            </text>
            <text x="278" y="158" :fill="workerReady ? GREEN : ORANGE" font-size="10" font-family="var(--font-mono)">
                {{ workerReady ? '● Pthreads + SAB Ready' : '○ Loading WASM...' }}
            </text>
            <text x="278" y="178" :fill="MUTED" font-size="9.5" font-family="var(--font-mono)">
                Asyncify Mutex: Active
            </text>
            <text x="278" y="198" :fill="MUTED" font-size="9.5" font-family="var(--font-mono)">
                Rate: 1.083333 Msps · 500 kHz
            </text>
            <text x="278" y="222" :fill="CYAN" font-size="9.5" font-family="var(--font-mono)">
                COOP/COEP Isolated Context
            </text>

            <!-- Zone 3: NestJS Hardened Bridge -->
            <rect
                x="506" y="34" width="204" height="210" rx="14"
                fill="oklch(0.11 0.008 260 / 70%)"
                :stroke="bridgeColor"
                stroke-opacity="0.4"
                stroke-width="1"
            />
            <text x="522" y="58" :fill="MUTED" font-size="9" font-weight="600" letter-spacing="1.2" font-family="var(--font-sans)">
                ZONE 03 · NESTJS GATEWAY
            </text>
            <circle cx="526" cy="82" r="4" :fill="bridgeColor" />
            <text x="538" y="86" :fill="BRIGHT" font-size="12" font-weight="700" font-family="var(--font-sans)">
                OSMOTRON Router
            </text>
            <text x="522" y="112" :fill="CYAN" font-size="10" font-family="var(--font-mono)">
                HTTP :4000 · JWT + Revoke
            </text>
            <text x="522" y="132" :fill="CYAN" font-size="10" font-family="var(--font-mono)">
                WS /wsdr/osmo/abis_oml
            </text>
            <text x="522" y="150" :fill="CYAN" font-size="10" font-family="var(--font-mono)">
                WS /wsdr/osmo/abis_rsl
            </text>
            <text x="522" y="168" :fill="CYAN" font-size="10" font-family="var(--font-mono)">
                WS /wsdr/osmo/media
            </text>
            <text x="522" y="196" :fill="GREEN" font-size="9.5" font-family="var(--font-mono)">
                ● Origin + BTS Owner Auth
            </text>
            <text x="522" y="216" :fill="GREEN" font-size="9.5" font-family="var(--font-mono)">
                ● VTY Sanitized + Mutexed
            </text>

            <!-- Zone 4: Docker Osmocom Core -->
            <rect
                x="750" y="34" width="188" height="210" rx="14"
                fill="oklch(0.11 0.008 260 / 70%)"
                :stroke="coreColor"
                stroke-opacity="0.45"
                stroke-width="1"
                stroke-dasharray="5 4"
            />
            <text x="766" y="58" :fill="MUTED" font-size="9" font-weight="600" letter-spacing="1.2" font-family="var(--font-sans)">
                ZONE 04 · DOCKER CORE
            </text>
            <circle cx="770" cy="82" r="4" :fill="coreColor" />
            <text x="782" y="86" :fill="BRIGHT" font-size="12" font-weight="700" font-family="var(--font-sans)">
                Osmocom CNI
            </text>
            <text x="766" y="112" :fill="GOLD" font-size="10.5" font-family="var(--font-mono)">
                PLMN {{ plmnLabel }}{{ encryptionLabel ? ` (${encryptionLabel})` : '' }}
            </text>
            <text x="766" y="134" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                osmo-bsc :3002/:3003
            </text>
            <text x="766" y="152" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                osmo-mgw :1984 (Osmux)
            </text>
            <text x="766" y="170" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                osmo-msc :4254 (VTY)
            </text>
            <text x="766" y="188" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                osmo-hlr :4258 (VTY)
            </text>
            <text x="766" y="206" :fill="BRIGHT" font-size="10" font-family="var(--font-mono)">
                osmo-stp :4239 (VTY)
            </text>
            <text x="766" y="226" :fill="emergencyCallsAllowed ? RED : GREEN" font-size="9.5" font-family="var(--font-mono)">
                rach emergency: {{ emergencyCallsAllowed === null ? '—' : (emergencyCallsAllowed ? '1' : '0') }}
            </text>

            <!-- Directed quadratic flow arcs -->
            <path
                d="M 222 138 Q 242 120 262 138"
                fill="none"
                :stroke="edge1Color"
                :stroke-opacity="linkUp ? 0.9 : 0.5"
                :stroke-width="linkUp ? 2.2 : 1.4"
            />
            <text x="228" y="116" :fill="edge1Color" font-size="8.5" font-family="var(--font-mono)">
                IQ
            </text>

            <path
                d="M 466 138 Q 486 120 506 138"
                fill="none"
                :stroke="edge2Color"
                :stroke-opacity="cloudConnected ? 0.9 : 0.5"
                :stroke-width="cloudConnected ? 2.2 : 1.4"
            />
            <text x="476" y="116" :fill="edge2Color" font-size="8.5" font-family="var(--font-mono)">
                WS
            </text>

            <path
                d="M 710 138 Q 730 120 750 138"
                fill="none"
                :stroke="edge3Color"
                :stroke-opacity="cloudConnected ? 0.9 : 0.55"
                :stroke-width="cloudConnected ? 2.2 : 1.4"
            />
            <text x="717" y="116" :fill="edge3Color" font-size="8.5" font-family="var(--font-mono)">
                IPA
            </text>
        </svg>
    </div>
</template>
