import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { XmassCalPath, XmassCtrlP0, XmassCtrlP1 } from '../xmass/xmass.types';

/**
 * Exact Wavelet xMASS GPIO register bit definitions verified against
 * `/usr/share/usdr/schema/ext_xmass_ctrl.yaml` (XMASS_CTRL rev 0.0.1,
 * usdr_path: /debug/hw/xmass_ctrl/0/reg, wr_mask: 0x80000000).
 */
export const XMASS_CTRL_REG = {
    USDR_PATH: '/debug/hw/xmass_ctrl/0/reg',
    WR_MASK: 0x80000000,
    ADDR_P0: 0x00,
    ADDR_P1: 0x01,
    P0: {
        BDISTRIB: 1 << 0,
        BLOCAL: 1 << 1,
        RF_CAL_DST_SEL: 1 << 2,
        RF_CAL_SRC_SEL: 1 << 3,
        GPS_PWREN: 1 << 4,
        LMK_SYNCN: 1 << 5,
        SYSREF_1PPS_SEL: 1 << 6,
        EN_LMX: 1 << 7,
    },
    P1: {
        RF_EN: 1 << 0,           // Power Amplifiers enable — $5,000 hardware kill bit!
        RF_CAL_SW: 1 << 1,       // 0 = cal source as FB, 1 = XSDR TX as FB
        RF_LB_SW: 1 << 2,        // 0 = normal op, 1 = loopback into XSDR RX LNA!
        RF_NOISE_EN: 1 << 3,     // 14V Zener noise source generator
        SYSREF_GPSRX_SEL: 1 << 4,
    },
} as const;

export function encodeXmassP0(p0: XmassCtrlP0): number {
    return (
        (p0.bdistrib ? XMASS_CTRL_REG.P0.BDISTRIB : 0) |
        (p0.blocal ? XMASS_CTRL_REG.P0.BLOCAL : 0) |
        (p0.rfCalDstSel ? XMASS_CTRL_REG.P0.RF_CAL_DST_SEL : 0) |
        (p0.rfCalSrcSel ? XMASS_CTRL_REG.P0.RF_CAL_SRC_SEL : 0) |
        (p0.gpsPwren ? XMASS_CTRL_REG.P0.GPS_PWREN : 0) |
        (p0.lmkSyncn ? XMASS_CTRL_REG.P0.LMK_SYNCN : 0) |
        (p0.sysref1ppsSel ? XMASS_CTRL_REG.P0.SYSREF_1PPS_SEL : 0) |
        (p0.enLmx ? XMASS_CTRL_REG.P0.EN_LMX : 0)
    );
}

export function encodeXmassP1(p1: XmassCtrlP1): number {
    return (
        (p1.rfEn ? XMASS_CTRL_REG.P1.RF_EN : 0) |
        (p1.rfCalSw ? XMASS_CTRL_REG.P1.RF_CAL_SW : 0) |
        (p1.rfLbSw ? XMASS_CTRL_REG.P1.RF_LB_SW : 0) |
        (p1.rfNoiseEn ? XMASS_CTRL_REG.P1.RF_NOISE_EN : 0) |
        (p1.sysrefGpsrxSel ? XMASS_CTRL_REG.P1.SYSREF_GPSRX_SEL : 0)
    );
}

export interface XmassSafetyContext {
    safeRxOnly: boolean;
    estopLatched: boolean;
    thermalTripped: boolean;
    tripReason?: string | null;
    rfContainmentConfirmed: boolean;
}

/**
 * Hardware truth-table enforcer for Wavelet xMASS P0/P1 GPIO registers.
 * Prevents destructive RF/PA/LNA states (e.g. PA enabled into loopback, 14V noise source,
 * calibration coupler, thermal runaway, or uncontained antenna port).
 */
export function assertXmassCtrlSafe(
    _p0: XmassCtrlP0,
    p1: XmassCtrlP1,
    calPath: XmassCalPath,
    ctx: XmassSafetyContext,
): { p0Byte: number; p1Byte: number } {
    const p0Byte = encodeXmassP0(_p0);
    const p1Byte = encodeXmassP1(p1);

    // Never drive the 14V Zener noise source into direct RX loopback
    if (p1.rfNoiseEn && p1.rfLbSw === 1) {
        throw new BadRequestException(
            'Hardware safety interlock: cannot enable 14V Zener noise source (P1.RF_NOISE_EN=1) while internal RX loopback (P1.RF_LB_SW=1) is active.',
        );
    }

    if (p1.rfEn) {
        if (ctx.safeRxOnly) {
            throw new ForbiddenException(
                'Hardware Safety Lock (OSMOTRON_SAFE_RX_ONLY=true): P1.RF_EN (Power Amplifiers) is hard-blocked in Safe RX-Only mode.',
            );
        }
        if (ctx.estopLatched) {
            throw new ForbiddenException(
                `Hardware E-STOP latched: P1.RF_EN blocked until E-STOP is cleared${ctx.tripReason ? ` (${ctx.tripReason})` : ''}.`,
            );
        }
        if (ctx.thermalTripped) {
            throw new ForbiddenException(
                `Thermal Cutoff latched: P1.RF_EN blocked until board cools below warning threshold${ctx.tripReason ? ` (${ctx.tripReason})` : ''}.`,
            );
        }
        if (!ctx.rfContainmentConfirmed) {
            throw new BadRequestException(
                'RF safety interlock: P1.RF_EN (Power Amplifiers) cannot be armed without rfContainmentConfirmed=true.',
            );
        }
        if (p1.rfLbSw === 1) {
            throw new BadRequestException(
                'Hardware protection interlock: P1.RF_EN (Power Amplifiers) is FORBIDDEN while internal loopback (P1.RF_LB_SW=1) is active — protects RX LNA from overload.',
            );
        }
        if (p1.rfNoiseEn) {
            throw new BadRequestException(
                'Hardware protection interlock: P1.RF_EN (Power Amplifiers) is FORBIDDEN while 14V Zener noise source (P1.RF_NOISE_EN=1) is active.',
            );
        }
        if (p1.rfCalSw === 1 || calPath !== 0) {
            throw new BadRequestException(
                'Hardware protection interlock: P1.RF_EN (Power Amplifiers) is FORBIDDEN during calibration routing (P1.RF_CAL_SW=1 or calPath != 0).',
            );
        }
    }

    // Sanity bitmask check: bit 0 of P1 MUST match p1.rfEn
    if (Boolean(p1Byte & XMASS_CTRL_REG.P1.RF_EN) !== p1.rfEn) {
        throw new BadRequestException('Internal P1 bitmask invariant violation');
    }

    return { p0Byte, p1Byte };
}

/**
 * Exact valid CLI flags from host `usdr_dm_create -h` (usdr-tools).
 * Split into flags taking a value vs boolean flags so the firewall parses every argv token strictly.
 */
const USDR_DM_CREATE_VALUE_FLAGS = new Set([
    '-D', '-f', '-I', '-c', '-r', '-F', '-i', '-C', '-R', '-S', '-O',
    '-v', '-V', '-q', '-e', '-E', '-w', '-W', '-y', '-Y', '-p', '-P',
    '-u', '-U', '-a', '-x', '-B', '-s', '-A', '-H', '-d', '-g', '-b',
    '-l', '-G', '-Z', '-M',
]);
const USDR_DM_CREATE_BOOL_FLAGS = new Set([
    '-o', '-t', '-T', '-N', '-J', '-Q', '-X', '-z', '-m', '-h',
]);
const USDR_DM_CREATE_TX_FLAGS = new Set([
    '-t', '-T', '-I', '-o', '-i', '-R', '-O', '-V', '-E', '-W', '-Y', '-P', '-J', '-H', '-d', '-g', '-b', '-m', '-M',
]);

const WAVELET_DEVICE_ARG_RE = /^bus=(?:usb@[0-9/]+|pci\/dev\/usdr[0-3])$/;
const WAVELET_BUS_RE = /^(?:usb@[0-9/]+|pci\/dev\/usdr[0-3])$/;
const SHELL_META_RE = /[;&|`$<>()\r\n\0]/;

export interface FirewallCheckOptions {
    mode: 'rx-only' | 'tx-capable';
    safeRxOnly: boolean;
    estopLatched: boolean;
    thermalTripped: boolean;
    maxTxGainDb: number;
}

/**
 * Validates every argv element passed to `usdr_dm_create` before `spawn`/`execFile`.
 */
export function validateUsdrDmCreateArgs(args: string[], opts: FirewallCheckOptions): void {
    let sawWaveletDevice = false;
    for (let i = 0; i < args.length; i++) {
        const tok = args[i]!;
        if (SHELL_META_RE.test(tok)) {
            throw new BadRequestException(`Hardware firewall blocked shell metacharacters in usdr_dm_create arg: ${tok}`);
        }
        if (USDR_DM_CREATE_TX_FLAGS.has(tok)) {
            if (opts.mode === 'rx-only') {
                throw new ForbiddenException(`Hardware firewall blocked TX flag "${tok}" in strictly RX-only usdr_dm_create path.`);
            }
            if (opts.safeRxOnly || opts.estopLatched || opts.thermalTripped) {
                throw new ForbiddenException(`Hardware firewall blocked TX flag "${tok}" while safety lock/E-STOP/thermal cutoff is active.`);
            }
        }
        if (USDR_DM_CREATE_BOOL_FLAGS.has(tok)) {
            continue;
        }
        if (USDR_DM_CREATE_VALUE_FLAGS.has(tok)) {
            const val = args[i + 1];
            if (val === undefined || SHELL_META_RE.test(val)) {
                throw new BadRequestException(`Hardware firewall rejected missing or unsafe value for flag ${tok}`);
            }
            if (tok === '-D') {
                if (!WAVELET_DEVICE_ARG_RE.test(val)) {
                    throw new BadRequestException(
                        `Hardware firewall rejected non-Wavelet device "${val}" (expected bus=usb@... or bus=pci/dev/usdr0..3)`,
                    );
                }
                sawWaveletDevice = true;
            } else if (tok === '-Y') {
                const g = Number(val);
                if (!Number.isFinite(g) || g > opts.maxTxGainDb) {
                    throw new ForbiddenException(
                        `Hardware firewall blocked TX gain ${val} dB exceeding OSMOTRON_MAX_TX_GAIN_DB (${opts.maxTxGainDb} dB).`,
                    );
                }
            }
            i++;
            continue;
        }
        throw new BadRequestException(`Hardware firewall rejected unknown usdr_dm_create flag/token: ${tok}`);
    }
    if (!sawWaveletDevice) {
        throw new BadRequestException('Hardware firewall requires explicit Wavelet -D bus=... target for usdr_dm_create');
    }
}

/**
 * Validates every argv element passed to `srsenb` before `spawn`.
 */
export function validateSrsenbArgs(
    args: string[],
    backend: 'zmq-loopback' | 'soapy-usdr',
    opts: FirewallCheckOptions,
): void {
    if (backend === 'soapy-usdr') {
        if (opts.safeRxOnly) {
            throw new ForbiddenException(
                'Hardware Safety Lock (OSMOTRON_SAFE_RX_ONLY=true): 4G LTE physical RF (soapy-usdr) is hard-blocked. Use Zero-RF ZMQ Loopback or explicitly set OSMOTRON_SAFE_RX_ONLY=false.',
            );
        }
        if (opts.estopLatched) {
            throw new ForbiddenException('Hardware E-STOP latched: 4G LTE physical RF start is blocked until E-STOP is cleared.');
        }
        if (opts.thermalTripped) {
            throw new ForbiddenException('Thermal Cutoff latched: 4G LTE physical RF start is blocked until hardware cools.');
        }
    }

    let sawSoapyUsdrBus = false;
    let sawZmqDevice = false;

    for (const tok of args) {
        if (SHELL_META_RE.test(tok)) {
            throw new BadRequestException(`Hardware firewall blocked unsafe srsenb arg: ${tok}`);
        }
        if (tok.startsWith('--rf.device_name=')) {
            const dev = tok.slice('--rf.device_name='.length);
            if (backend === 'zmq-loopback' && dev !== 'zmq') {
                throw new BadRequestException(`Hardware firewall expected --rf.device_name=zmq, got "${dev}"`);
            }
            if (backend === 'soapy-usdr' && dev !== 'soapy') {
                throw new BadRequestException(`Hardware firewall expected --rf.device_name=soapy, got "${dev}"`);
            }
            if (dev === 'zmq') sawZmqDevice = true;
        }
        if (tok.startsWith('--rf.device_args=')) {
            const devArgs = tok.slice('--rf.device_args='.length);
            if (backend === 'soapy-usdr') {
                const m = /^driver=usdr,bus=([^,]+)(?:,linkFormat=CS12)?$/.exec(devArgs);
                if (!m || !WAVELET_BUS_RE.test(m[1]!)) {
                    throw new BadRequestException(
                        `Hardware firewall rejected non-Wavelet SoapySDR device_args: "${devArgs}"`,
                    );
                }
                sawSoapyUsdrBus = true;
            }
        }
        if (tok.startsWith('--rf.tx_gain=')) {
            const g = Number(tok.slice('--rf.tx_gain='.length));
            if (!Number.isFinite(g) || g < -35 || g > 21) {
                throw new BadRequestException(`Hardware firewall rejected out-of-range Wavelet TX gain: ${g} dB`);
            }
            if (backend === 'soapy-usdr' && g > opts.maxTxGainDb) {
                throw new ForbiddenException(
                    `Hardware firewall blocked LTE TX gain ${g} dB exceeding OSMOTRON_MAX_TX_GAIN_DB (${opts.maxTxGainDb} dB).`,
                );
            }
        }
    }

    if (backend === 'soapy-usdr' && !sawSoapyUsdrBus) {
        throw new BadRequestException('Hardware firewall requires explicit Wavelet driver=usdr,bus=... for soapy-usdr srsenb');
    }
    if (backend === 'zmq-loopback' && !sawZmqDevice) {
        throw new BadRequestException('Hardware firewall requires --rf.device_name=zmq for Zero-RF ZMQ srsenb');
    }
}

/**
 * Validates argv passed to strictly RX-only `usdr_passive_rx.py`.
 */
export function validatePassiveRxWorkerArgs(args: string[]): void {
    const ALLOWED_FLAGS = new Set([
        '--bus', '--freq', '--rate', '--bw', '--lna', '--vga1', '--vga2',
        '--antenna', '--clock', '--format', '--dc-removal', '--fps',
    ]);
    let sawBus = false;
    // args[0] is script path
    if (!args[0] || !args[0].endsWith('usdr_passive_rx.py')) {
        throw new BadRequestException('Hardware firewall rejected unexpected passive RX worker script path');
    }
    for (let i = 1; i < args.length; i += 2) {
        const flag = args[i]!;
        const val = args[i + 1];
        if (!ALLOWED_FLAGS.has(flag) || val === undefined || SHELL_META_RE.test(val)) {
            throw new BadRequestException(`Hardware firewall rejected passive RX arg: ${flag} ${val ?? ''}`);
        }
        if (flag === '--bus') {
            if (!WAVELET_BUS_RE.test(val)) {
                throw new BadRequestException(`Hardware firewall rejected non-Wavelet bus: "${val}"`);
            }
            sawBus = true;
        }
    }
    if (!sawBus) {
        throw new BadRequestException('Hardware firewall requires explicit Wavelet --bus for passive RX worker');
    }
}

/**
 * Parses `usdr_dm_sensors -D bus=... -t temp` output (`Sensor 0: Temp = 46.3 C (...)`).
 */
export function parseUsdrDmSensorsTemp(stdout: string): number | null {
    const m = /Temp\s*=\s*(-?[0-9]+(?:\.[0-9]+)?)\s*C/i.exec(stdout);
    if (!m?.[1]) return null;
    const v = Number(m[1]);
    return Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
}
