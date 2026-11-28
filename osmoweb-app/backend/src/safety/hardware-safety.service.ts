import { BadRequestException, ConflictException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { sharedWaveletBusRegistry, normalizeWaveletBus } from '../common/wavelet-bus-registry';
import {
    assertXmassCtrlSafe,
    validatePassiveRxWorkerArgs,
    validateSrsenbArgs,
    validateUsdrDmCreateArgs,
} from './hardware-firewall';
import type { XmassCalPath, XmassCtrlP0, XmassCtrlP1 } from '../xmass/xmass.types';
import type {
    BusThermalRecord,
    HardwareSafetyStatus,
    SafetyAuditEvent,
    SafetyHandlerErrorRecord,
    ThermalState,
} from './hardware-safety.types';

const MAX_AUDIT_EVENTS = 60;
const DEFAULT_ESTOP_HANDLER_TIMEOUT_MS = 4000;

export type EmergencyStopHandler = (reason: string) => Promise<void> | void;

@Injectable()
export class HardwareSafetyService implements OnModuleDestroy {
    private readonly logger = new Logger(HardwareSafetyService.name);
    private readonly estopHandlers = new Map<string, EmergencyStopHandler>();
    private readonly busTemps = new Map<string, BusThermalRecord>();
    private readonly auditEvents: SafetyAuditEvent[] = [];
    private auditSeq = 0;

    private stateVersion = 1;
    private safetyEpoch = 0;
    private activeEstopCount = 0;
    private lastEstopAt: string | null = null;
    private lastHandlerErrors: SafetyHandlerErrorRecord[] = [];
    private estopHandlerTimeoutMs = DEFAULT_ESTOP_HANDLER_TIMEOUT_MS;

    private estopLatched = false;
    private thermalTripped = false;
    private tripReason: string | null = null;
    private firewallAllowedCount = 0;
    private firewallBlockedCount = 0;

    private panicHandlersInstalled = false;
    private readonly boundSigTerm = () => this.runSyncPanicCleanup('SIGTERM');
    private readonly boundSigInt = () => this.runSyncPanicCleanup('SIGINT');

    constructor() {
        this.installPanicHooks();
    }

    onModuleDestroy(): void {
        if (this.panicHandlersInstalled) {
            process.removeListener('SIGTERM', this.boundSigTerm);
            process.removeListener('SIGINT', this.boundSigInt);
            this.panicHandlersInstalled = false;
        }
    }

    private installPanicHooks(): void {
        if (this.panicHandlersInstalled) return;
        this.panicHandlersInstalled = true;
        process.once('SIGTERM', this.boundSigTerm);
        process.once('SIGINT', this.boundSigInt);
    }

    private runSyncPanicCleanup(signal: string): void {
        this.logger.warn(`Hardware safety panic hook triggered on ${signal} — disarming all RF handlers`);
        for (const [name, fn] of this.estopHandlers.entries()) {
            try {
                void fn(`Process ${signal}`);
            } catch (err) {
                this.logger.error(`Panic handler ${name} error: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    get safeRxOnly(): boolean {
        return process.env.OSMOTRON_SAFE_RX_ONLY === 'true';
    }

    get maxTxGainDb(): number {
        const raw = process.env.OSMOTRON_MAX_TX_GAIN_DB;
        if (raw !== undefined && raw.trim() !== '') {
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) {
                return Math.max(-35, Math.min(21, parsed));
            }
        }
        return 21;
    }

    get thermalWarnC(): number {
        const raw = Number(process.env.OSMOTRON_THERMAL_WARN_C ?? 68);
        return Number.isFinite(raw) && raw >= 40 && raw <= 95 ? raw : 68;
    }

    get thermalCutoffC(): number {
        const raw = Number(process.env.OSMOTRON_THERMAL_CUTOFF_C ?? 75);
        return Number.isFinite(raw) && raw >= 50 && raw <= 100 ? Math.max(this.thermalWarnC + 2, raw) : 75;
    }

    getSafetyEpoch(): number {
        return this.safetyEpoch;
    }

    isEstopInProgress(): boolean {
        return this.activeEstopCount > 0;
    }

    isLatched(): boolean {
        return this.estopLatched || this.thermalTripped;
    }

    setHandlerTimeoutForTest(timeoutMs: number): void {
        if (Number.isFinite(timeoutMs) && timeoutMs >= 20) {
            this.estopHandlerTimeoutMs = Math.round(timeoutMs);
        }
    }

    registerEmergencyStopHandler(name: string, handler: EmergencyStopHandler): () => void {
        this.estopHandlers.set(name, handler);
        return () => {
            this.estopHandlers.delete(name);
        };
    }

    private recordEvent(
        severity: SafetyAuditEvent['severity'],
        category: SafetyAuditEvent['category'],
        message: string,
    ): void {
        this.auditEvents.push({
            id: ++this.auditSeq,
            timestamp: new Date().toISOString(),
            severity,
            category,
            message,
        });
        if (this.auditEvents.length > MAX_AUDIT_EVENTS) {
            this.auditEvents.shift();
        }
    }

    recordReadbackMismatch(bus: string, detail: string): void {
        const msg = `Hardware read-back mismatch on ${normalizeWaveletBus(bus)}: ${detail}`;
        this.logger.warn(msg);
        this.recordEvent('warn', 'readback', msg);
    }

    /**
     * Ingests a real hardware board temperature sample (from SoapyUSDR `board_temp`
     * or `usdr_dm_sensors -t temp`). If `tempC >= thermalCutoffC`, immediately trips
     * the hardware thermal cutoff and invokes all registered emergency-stop handlers.
     */
    async reportTemperature(rawBus: string, tempC: number, source: string): Promise<BusThermalRecord | null> {
        if (!Number.isFinite(tempC) || tempC < -40 || tempC > 150) {
            return null;
        }
        const bus = normalizeWaveletBus(rawBus) || 'usdr';
        const rounded = Math.round(tempC * 10) / 10;
        const prev = this.busTemps.get(bus);
        const state: ThermalState =
            rounded >= this.thermalCutoffC ? 'critical' : rounded >= this.thermalWarnC ? 'warn' : 'nominal';

        const rec: BusThermalRecord = {
            bus,
            tempC: rounded,
            maxTempC: prev ? Math.max(prev.maxTempC, rounded) : rounded,
            state,
            source,
            updatedAt: new Date().toISOString(),
        };
        this.busTemps.set(bus, rec);

        if (state === 'warn' && prev?.state !== 'warn') {
            const msg = `Thermal warning on ${bus}: ${rounded.toFixed(1)} °C (threshold ${this.thermalWarnC} °C)`;
            this.logger.warn(msg);
            this.recordEvent('warn', 'thermal', msg);
        }

        if (state === 'critical' && !this.thermalTripped) {
            const reason = `THERMAL CUTOFF TRIPPED on ${bus}: ${rounded.toFixed(1)} °C >= ${this.thermalCutoffC} °C`;
            this.thermalTripped = true;
            this.tripReason = reason;
            this.safetyEpoch += 1;
            this.stateVersion += 1;
            this.lastEstopAt = new Date().toISOString();
            this.activeEstopCount += 1;
            this.logger.error(reason);
            this.recordEvent('critical', 'thermal', reason);
            try {
                await this.invokeAllEstopHandlers(reason);
            } finally {
                this.activeEstopCount = Math.max(0, this.activeEstopCount - 1);
                this.stateVersion += 1;
            }
        }

        return rec;
    }

    async triggerEmergencyStop(reason = 'Operator triggered Hardware E-STOP'): Promise<HardwareSafetyStatus> {
        this.estopLatched = true;
        this.tripReason = reason;
        this.safetyEpoch += 1;
        this.stateVersion += 1;
        this.lastEstopAt = new Date().toISOString();
        this.lastHandlerErrors = [];
        this.activeEstopCount += 1;
        this.logger.error(`HARDWARE E-STOP ACTIVATED (epoch ${this.safetyEpoch}): ${reason}`);
        this.recordEvent('critical', 'estop', reason);
        try {
            await this.invokeAllEstopHandlers(reason);
        } finally {
            this.activeEstopCount = Math.max(0, this.activeEstopCount - 1);
            this.stateVersion += 1;
        }
        return this.getStatus();
    }

    clearSafetyLatch(): HardwareSafetyStatus {
        if (this.activeEstopCount > 0) {
            throw new ConflictException(
                'Cannot clear safety latch while emergency-stop hardware teardown is still in progress',
            );
        }
        const hotBuses = Array.from(this.busTemps.values()).filter((b) => b.tempC >= this.thermalWarnC);
        if (hotBuses.length > 0) {
            const detail = hotBuses.map((b) => `${b.bus} (${b.tempC.toFixed(1)} °C)`).join(', ');
            throw new BadRequestException(
                `Cannot clear safety latch while hardware temperature is at/above ${this.thermalWarnC} °C: ${detail}`,
            );
        }
        this.estopLatched = false;
        this.thermalTripped = false;
        this.tripReason = null;
        this.stateVersion += 1;
        this.recordEvent('info', 'estop', 'Safety latch cleared (all bus temperatures nominal)');
        return this.getStatus();
    }

    private async invokeAllEstopHandlers(reason: string): Promise<void> {
        const tasks: Array<Promise<void>> = [];
        const timeoutMs = this.estopHandlerTimeoutMs;
        for (const [name, fn] of this.estopHandlers.entries()) {
            tasks.push(
                new Promise<void>((resolveTask) => {
                    let settled = false;
                    const timer = setTimeout(() => {
                        if (settled) return;
                        settled = true;
                        const errText = `timed out after ${timeoutMs}ms`;
                        this.lastHandlerErrors.push({ handler: name, error: errText });
                        this.logger.error(`Emergency stop handler "${name}" ${errText}`);
                        this.recordEvent('critical', 'estop', `E-STOP handler "${name}" ${errText}`);
                        resolveTask();
                    }, timeoutMs);
                    if (typeof timer.unref === 'function') timer.unref();

                    Promise.resolve()
                        .then(() => fn(reason))
                        .catch((err) => {
                            const errText = err instanceof Error ? err.message : String(err);
                            this.lastHandlerErrors.push({ handler: name, error: errText });
                            this.logger.error(`Emergency stop handler "${name}" failed: ${errText}`);
                            this.recordEvent('critical', 'estop', `E-STOP handler "${name}" failed: ${errText}`);
                        })
                        .finally(() => {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timer);
                            resolveTask();
                        });
                }),
            );
        }
        await Promise.all(tasks);
    }

    checkXmassCtrl(
        p0: XmassCtrlP0,
        p1: XmassCtrlP1,
        calPath: XmassCalPath,
        rfContainmentConfirmed: boolean,
    ): { p0Byte: number; p1Byte: number } {
        try {
            const res = assertXmassCtrlSafe(p0, p1, calPath, {
                safeRxOnly: this.safeRxOnly,
                estopLatched: this.estopLatched,
                thermalTripped: this.thermalTripped,
                tripReason: this.tripReason,
                rfContainmentConfirmed,
            });
            this.firewallAllowedCount++;
            return res;
        } catch (err) {
            this.firewallBlockedCount++;
            this.recordEvent('warn', 'interlock', err instanceof Error ? err.message : String(err));
            throw err;
        }
    }

    auditUsdrDmCreateSpawn(args: string[], mode: 'rx-only' | 'tx-capable'): void {
        try {
            validateUsdrDmCreateArgs(args, {
                mode,
                safeRxOnly: this.safeRxOnly,
                estopLatched: this.estopLatched,
                thermalTripped: this.thermalTripped,
                maxTxGainDb: this.maxTxGainDb,
            });
            this.firewallAllowedCount++;
        } catch (err) {
            this.firewallBlockedCount++;
            this.recordEvent('warn', 'firewall', err instanceof Error ? err.message : String(err));
            throw err;
        }
    }

    auditSrsenbSpawn(args: string[], backend: 'zmq-loopback' | 'soapy-usdr'): void {
        try {
            validateSrsenbArgs(args, backend, {
                mode: backend === 'soapy-usdr' ? 'tx-capable' : 'rx-only',
                safeRxOnly: this.safeRxOnly,
                estopLatched: this.estopLatched,
                thermalTripped: this.thermalTripped,
                maxTxGainDb: this.maxTxGainDb,
            });
            this.firewallAllowedCount++;
        } catch (err) {
            this.firewallBlockedCount++;
            this.recordEvent('warn', 'firewall', err instanceof Error ? err.message : String(err));
            throw err;
        }
    }

    auditPassiveRxSpawn(args: string[]): void {
        if (this.estopLatched) {
            this.firewallBlockedCount++;
            const msg = 'Hardware E-STOP latched: clear E-STOP before starting passive RX.';
            this.recordEvent('warn', 'estop', msg);
            throw new BadRequestException(msg);
        }
        try {
            validatePassiveRxWorkerArgs(args);
            this.firewallAllowedCount++;
        } catch (err) {
            this.firewallBlockedCount++;
            this.recordEvent('warn', 'firewall', err instanceof Error ? err.message : String(err));
            throw err;
        }
    }

    getStatus(): HardwareSafetyStatus {
        return {
            stateVersion: this.stateVersion,
            safetyEpoch: this.safetyEpoch,
            estopInProgress: this.activeEstopCount > 0,
            lastEstopAt: this.lastEstopAt,
            lastHandlerErrors: this.lastHandlerErrors.map((e) => ({ ...e })),
            safeRxOnly: this.safeRxOnly,
            maxTxGainDb: this.maxTxGainDb,
            thermalWarnC: this.thermalWarnC,
            thermalCutoffC: this.thermalCutoffC,
            estopLatched: this.estopLatched,
            thermalTripped: this.thermalTripped,
            tripReason: this.tripReason,
            txAllowed: !this.safeRxOnly && !this.estopLatched && !this.thermalTripped,
            busTemps: Array.from(this.busTemps.values()).map((b) => ({ ...b })),
            activeBusClaims: sharedWaveletBusRegistry.listClaims(),
            firewallAllowedCount: this.firewallAllowedCount,
            firewallBlockedCount: this.firewallBlockedCount,
            recentEvents: this.auditEvents.slice(-20).reverse(),
        };
    }

    /** Test-only helper for isolated unit/verifier resets */
    resetForTest(): void {
        this.stateVersion = 1;
        this.safetyEpoch = 0;
        this.activeEstopCount = 0;
        this.lastEstopAt = null;
        this.lastHandlerErrors = [];
        this.estopHandlerTimeoutMs = DEFAULT_ESTOP_HANDLER_TIMEOUT_MS;
        this.estopLatched = false;
        this.thermalTripped = false;
        this.tripReason = null;
        this.busTemps.clear();
        this.auditEvents.length = 0;
        this.firewallAllowedCount = 0;
        this.firewallBlockedCount = 0;
    }
}

export const sharedHardwareSafetyService = new HardwareSafetyService();
