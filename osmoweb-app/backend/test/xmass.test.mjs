import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotImplementedException } from '@nestjs/common';
import { XmassService } from '../dist/xmass/xmass.service.js';

describe('XmassService Safety Interlock, PCIe Budget & Atomicity Guards', () => {
    it('initializes with hardware PA P1.RF_EN locked OFF, paHardwareControlImplemented=false, and Slot A master enabled', () => {
        const svc = new XmassService();
        try {
            const state = svc.getState();
            assert.equal(state.p1.rfEn, false);
            assert.equal(state.paHardwareControlImplemented, false);
            assert.equal(state.p1.rfLbSw, 0);
            assert.equal(state.calPath, 0);
            assert.equal(state.slots[0].slot, 'A');
            assert.equal(state.slots[0].isMaster, true);
            assert.equal(state.slots[0].enabled, true);
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('blocks arming P1.RF_EN fail-closed when SAFE_RX_ONLY is unset (403), without rfContainmentConfirmed (400), and when unimplemented (501) atomically', async () => {
        const prevRxOnly = process.env.OSMOTRON_SAFE_RX_ONLY;
        const operatorActor = { sub: 'xmass-test-op', roles: ['operator'] };
        const svc = new XmassService();
        try {
            const before = svc.getState();
            // Fail-closed default when OSMOTRON_SAFE_RX_ONLY is unset
            delete process.env.OSMOTRON_SAFE_RX_ONLY;
            await assert.rejects(
                () => svc.updateBoard({ bifurcation: '8x8', p1: { rfEn: true }, rfContainmentConfirmed: true }, operatorActor),
                (err) => err instanceof ForbiddenException && /SAFE_RX_ONLY/i.test(err.message),
            );
            assert.equal(svc.getState().bifurcation, before.bifurcation);

            // With SAFE_RX_ONLY=false, missing containment rejects with 400 atomically
            process.env.OSMOTRON_SAFE_RX_ONLY = 'false';
            await assert.rejects(
                () => svc.updateBoard({ bifurcation: '8x8', p1: { rfEn: true } }, operatorActor),
                (err) => err instanceof BadRequestException && /rfContainmentConfirmed/i.test(err.message),
            );
            const after = svc.getState();
            assert.equal(after.p1.rfEn, false);
            assert.equal(after.bifurcation, before.bifurcation, 'rejected updateBoard must not partially mutate bifurcation');
            assert.equal(after.slots[1].role, before.slots[1].role, 'rejected updateBoard must not partially mutate slot roles');

            // Even with containment confirmed, unimplemented hardware GPIO actuation fails closed with 501 atomically
            await assert.rejects(
                () => svc.updateBoard({ bifurcation: '8x8', p1: { rfEn: true }, rfContainmentConfirmed: true }, operatorActor),
                (err) => err instanceof NotImplementedException && /not implemented/i.test(err.message),
            );
            assert.equal(svc.getState().p1.rfEn, false);
            assert.equal(svc.getState().bifurcation, before.bifurcation);
        } finally {
            svc.onModuleDestroy();
            if (prevRxOnly === undefined) delete process.env.OSMOTRON_SAFE_RX_ONLY;
            else process.env.OSMOTRON_SAFE_RX_ONLY = prevRxOnly;
        }
    });

    it('blocks arming PA during loopback/calibration/noise and keeps PA locked OFF when entering zero-RF calibration without faking data', async () => {
        const prevRxOnly = process.env.OSMOTRON_SAFE_RX_ONLY;
        process.env.OSMOTRON_SAFE_RX_ONLY = 'false';
        const operatorActor = { sub: 'xmass-test-op', roles: ['operator'] };
        const svc = new XmassService();
        try {
            // Attempting simultaneous loopback + PA arm must fail atomically with 400
            await assert.rejects(
                () => svc.updateBoard({ rfContainmentConfirmed: true, p1: { rfLbSw: 1, rfEn: true } }, operatorActor),
                (err) => err instanceof BadRequestException && /loopback/i.test(err.message),
            );
            assert.equal(svc.getState().p1.rfLbSw, 0);
            assert.equal(svc.getState().p1.rfEn, false);

            // Running zero-RF LO calibration without PCIe /dev/usdr* hardware MUST keep PA locked OFF, stage calPath=3,
            // refuse with 400 BadRequestException, and NEVER fabricate fake lastCalAudit numbers
            if (svc.getState().hardwareDetectedCount === 0) {
                await assert.rejects(
                    () => svc.runZeroRfCalibration('LO'),
                    (err) => err instanceof BadRequestException && /PCIe hardware/i.test(err.message),
                );
                const afterLo = svc.getState();
                assert.equal(afterLo.p1.rfEn, false);
                assert.equal(afterLo.calPath, 3);
                assert.equal(afterLo.lastCalAudit, null, 'Must never fabricate calibration results without hardware');
            }

            // Arming PA while calPath=3 must be rejected with 400
            await assert.rejects(
                () => svc.updateBoard({ rfContainmentConfirmed: true, p1: { rfEn: true } }, operatorActor),
                (err) => err instanceof BadRequestException,
            );
            assert.equal(svc.getState().p1.rfEn, false);

            // Zero-RF NOISE and LOOPBACK modes also keep PA locked OFF and reject cleanly when hardware absent
            if (svc.getState().hardwareDetectedCount === 0) {
                await assert.rejects(
                    () => svc.runZeroRfCalibration('NOISE'),
                    (err) => err instanceof BadRequestException,
                );
                assert.equal(svc.getState().p1.rfEn, false);
                assert.equal(svc.getState().p1.rfNoiseEn, true);
                assert.equal(svc.getState().lastCalAudit, null);

                await assert.rejects(
                    () => svc.runZeroRfCalibration('LOOPBACK'),
                    (err) => err instanceof BadRequestException,
                );
                assert.equal(svc.getState().p1.rfEn, false);
                assert.equal(svc.getState().p1.rfLbSw, 1);
                assert.equal(svc.getState().p1.rfNoiseEn, false);
                assert.equal(svc.getState().lastCalAudit, null);
            }
        } finally {
            svc.onModuleDestroy();
            if (prevRxOnly === undefined) delete process.env.OSMOTRON_SAFE_RX_ONLY;
            else process.env.OSMOTRON_SAFE_RX_ONLY = prevRxOnly;
        }
    });

    it('computes PCIe 3.0 x2 bandwidth budget accurately for ci16 vs ci16@ci12 across 8x8 bifurcation', async () => {
        const svc = new XmassService();
        try {
            await svc.updateBoard({ bifurcation: '8x8', wireFormat: 'ci16' });
            const oversub = svc.updateSlot('A', { sampleRateHz: 60_000_000, txEnabled: false });
            // 8 ch * 60 MSps * 4 B = 1920 MB/s (> 1750 MB/s PCIe 3.0 x2 sustained)
            assert.equal(oversub.pcieBudget.activeRxChannels, 8);
            assert.equal(oversub.pcieBudget.rxMBps, 1920);
            assert.equal(oversub.pcieBudget.status, 'oversubscribed');

            // Switching to ci16@ci12 (3 B/sample) drops 1920 -> 1440 MB/s (82.3% elevated, not oversubscribed)
            const packed = await svc.updateBoard({ wireFormat: 'ci16@ci12' });
            assert.equal(packed.pcieBudget.bytesPerComplexSample, 3);
            assert.equal(packed.pcieBudget.rxMBps, 1440);
            assert.equal(packed.pcieBudget.status, 'elevated');
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('protects Slot A master and rejects NaN / out-of-range slot mutations atomically', () => {
        const svc = new XmassService();
        try {
            assert.throws(
                () => svc.updateSlot('A', { enabled: false }),
                (err) => err instanceof BadRequestException && /master/i.test(err.message),
            );
            assert.throws(
                () => svc.updateSlot('Z', { enabled: true }),
                (err) => err instanceof BadRequestException,
            );

            const beforeB = svc.getState().slots[1];
            assert.throws(
                () => svc.updateSlot('B', { rxFreqHz: 915_000_000, rxGainLnaDb: 'not-a-number' }),
                (err) => err instanceof BadRequestException && /finite number/i.test(err.message),
            );
            const afterB = svc.getState().slots[1];
            assert.equal(afterB.rxFreqHz, beforeB.rxFreqHz, 'rejected updateSlot must not partially mutate rxFreqHz');
            assert.equal(afterB.rxGainLnaDb, beforeB.rxGainLnaDb);
            assert.equal(Number.isFinite(afterB.rxGainLnaDb), true);
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('refuses spectrum streaming with 400 when target PCIe /dev/usdr* slot is not physically detected (no synthetic fallback)', () => {
        const svc = new XmassService();
        try {
            const slotB = svc.getState().slots.find((s) => s.slot === 'B');
            if (!slotB.detected) {
                assert.throws(
                    () => svc.startSpectrumStream('b', 'rx'),
                    (err) => err instanceof BadRequestException && /not detected/i.test(err.message),
                );
                assert.equal(svc.getState().spectrumStream.active, false);
            }
            const stopped = svc.stopSpectrumStream();
            assert.equal(stopped.spectrumStream.active, false);
        } finally {
            svc.onModuleDestroy();
        }
    });

    it('applies all 4 Wavelet Multi-RAT profiles atomically, matches estimatedMBps, and unconditionally disarms P1.RF_EN', async () => {
        const svc = new XmassService();
        try {
            // Reject unknown profile without mutating state
            await assert.rejects(
                () => svc.applyProfile('nonexistent-profile'),
                (err) => err instanceof BadRequestException,
            );
            assert.equal(svc.getState().activeProfileId, 'custom');

            const profiles = svc.getState().profiles;
            assert.equal(profiles.length, 4);

            for (const prof of profiles) {
                const next = await svc.applyProfile(prof.id);
                assert.equal(next.p1.rfEn, false, `Profile ${prof.id} must force P1.RF_EN=false`);
                assert.equal(next.activeProfileId, prof.id);
                assert.equal(next.bifurcation, prof.bifurcation);
                assert.equal(next.wireFormat, prof.wireFormat);
                assert.equal(next.pcieBudget.totalMBps, prof.estimatedMBps, `Profile ${prof.id} estimatedMBps mismatch`);
            }

            // zero-rf-factory-cal stages calPath=3 cleanly and keeps lastCalAudit=null in standby mode
            const calState = svc.getState();
            assert.equal(calState.calPath, 3);
            assert.equal(calState.p1.rfEn, false);
            if (calState.mode === 'standby') {
                assert.equal(calState.lastCalAudit, null);
            }
            assert.ok(calState.commandHistory.length >= 4 && calState.commandHistory.length <= 40);

            // Manual slot tweak transitions activeProfileId back to 'custom'
            const tweaked = svc.updateSlot('A', { rxGainLnaDb: 22 });
            assert.equal(tweaked.activeProfileId, 'custom');
        } finally {
            svc.onModuleDestroy();
        }
    });
});
