import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
    XMASS_CTRL_REG,
    assertXmassCtrlSafe,
    encodeXmassP0,
    encodeXmassP1,
    parseUsdrDmSensorsTemp,
    validatePassiveRxWorkerArgs,
    validateSrsenbArgs,
    validateUsdrDmCreateArgs,
} from '../dist/safety/hardware-firewall.js';
import { HardwareSafetyService } from '../dist/safety/hardware-safety.service.js';

const BASE_P0 = {
    bdistrib: false,
    blocal: true,
    rfCalDstSel: 1,
    rfCalSrcSel: 0,
    gpsPwren: true,
    lmkSyncn: false,
    sysref1ppsSel: 0,
    enLmx: true,
};

describe('xMASS Hardware Firewall & ext_xmass_ctrl.yaml Truth-Table Guards', () => {
    it('matches installed /usr/share/usdr/schema/ext_xmass_ctrl.yaml bit definitions exactly', () => {
        const schemaPath = '/usr/share/usdr/schema/ext_xmass_ctrl.yaml';
        if (!existsSync(schemaPath)) return;
        const yaml = readFileSync(schemaPath, 'utf8');
        assert.match(yaml, /usdr_path:\s*\/debug\/hw\/xmass_ctrl\/0\/reg/);
        assert.match(yaml, /wr_mask:\s*0x80000000/);
        assert.match(yaml, /bits:\s*"0"\s*\n\s*name:\s*RF_EN/);
        assert.match(yaml, /bits:\s*"1"\s*\n\s*name:\s*RF_CAL_SW/);
        assert.match(yaml, /bits:\s*"2"\s*\n\s*name:\s*RF_LB_SW/);
        assert.match(yaml, /bits:\s*"3"\s*\n\s*name:\s*RF_NOISE_EN/);
        assert.equal(XMASS_CTRL_REG.P1.RF_EN, 1);
        assert.equal(XMASS_CTRL_REG.P1.RF_CAL_SW, 2);
        assert.equal(XMASS_CTRL_REG.P1.RF_LB_SW, 4);
        assert.equal(XMASS_CTRL_REG.P1.RF_NOISE_EN, 8);
    });

    it('exhaustively blocks every destructive P1.RF_EN / loopback / noise / cal / safety-lock combination', () => {
        let checked = 0;
        let blocked = 0;
        for (const rfEn of [false, true]) {
            for (const rfCalSw of [0, 1]) {
                for (const rfLbSw of [0, 1]) {
                    for (const rfNoiseEn of [false, true]) {
                        for (const calPath of [0, 1, 2, 3, 4]) {
                            for (const safeRxOnly of [false, true]) {
                                for (const estopLatched of [false, true]) {
                                    for (const thermalTripped of [false, true]) {
                                        for (const rfContainmentConfirmed of [false, true]) {
                                            checked++;
                                            const p1 = { rfEn, rfCalSw, rfLbSw, rfNoiseEn, sysrefGpsrxSel: 0 };
                                            const isUnsafe =
                                                (rfNoiseEn && rfLbSw === 1) ||
                                                (rfEn &&
                                                    (safeRxOnly ||
                                                        estopLatched ||
                                                        thermalTripped ||
                                                        !rfContainmentConfirmed ||
                                                        rfLbSw === 1 ||
                                                        rfNoiseEn ||
                                                        rfCalSw === 1 ||
                                                        calPath !== 0));
                                            if (isUnsafe) {
                                                blocked++;
                                                assert.throws(
                                                    () =>
                                                        assertXmassCtrlSafe(BASE_P0, p1, calPath, {
                                                            safeRxOnly,
                                                            estopLatched,
                                                            thermalTripped,
                                                            rfContainmentConfirmed,
                                                        }),
                                                    (err) =>
                                                        err instanceof BadRequestException ||
                                                        err instanceof ForbiddenException,
                                                );
                                            } else {
                                                const { p0Byte, p1Byte } = assertXmassCtrlSafe(BASE_P0, p1, calPath, {
                                                    safeRxOnly,
                                                    estopLatched,
                                                    thermalTripped,
                                                    rfContainmentConfirmed,
                                                });
                                                assert.equal(p0Byte, encodeXmassP0(BASE_P0));
                                                assert.equal(p1Byte, encodeXmassP1(p1));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        assert.equal(checked, 1280);
        assert.ok(blocked > 700, `Expected >700 unsafe states blocked, got ${blocked}`);
    });

    it('blocks TX flags in RX-only usdr_dm_create, non-Wavelet buses, shell injection, and over-ceiling TX gain', () => {
        const rxOpts = { mode: 'rx-only', safeRxOnly: false, estopLatched: false, thermalTripped: false, maxTxGainDb: 0 };
        // Valid RX-only PCIe capture passes
        validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr1', '-r', '2000000', '-C', '1', '-c', '8', '-f', '/dev/stdout'], rxOpts);

        // TX flags blocked in rx-only
        assert.throws(() => validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr0', '-t'], rxOpts), ForbiddenException);
        assert.throws(() => validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr0', '-T'], rxOpts), ForbiddenException);
        assert.throws(() => validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr0', '-Y', '10'], rxOpts), ForbiddenException);

        // Unknown / non-Wavelet device / shell injection blocked
        assert.throws(() => validateUsdrDmCreateArgs(['-D', 'bus=uhd0'], rxOpts), BadRequestException);
        assert.throws(() => validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr0;id'], rxOpts), BadRequestException);
        assert.throws(() => validateUsdrDmCreateArgs(['-D', 'bus=pci/dev/usdr0', '--bogus'], rxOpts), BadRequestException);

        // srsenb firewall: blocks SAFE_RX_ONLY, non-Wavelet driver, TX gain above maxTxGainDb
        const lteArgs = [
            '/etc/srsran/enb.conf',
            '--rf.device_name=soapy',
            '--rf.device_args=driver=usdr,bus=pci/dev/usdr2',
            '--rf.tx_gain=5',
        ];
        assert.throws(
            () => validateSrsenbArgs(lteArgs, 'soapy-usdr', { ...rxOpts, mode: 'tx-capable', safeRxOnly: true, maxTxGainDb: 21 }),
            ForbiddenException,
        );
        assert.throws(
            () => validateSrsenbArgs(lteArgs, 'soapy-usdr', { ...rxOpts, mode: 'tx-capable', safeRxOnly: false, maxTxGainDb: 0 }),
            ForbiddenException,
        );
        validateSrsenbArgs(lteArgs, 'soapy-usdr', { ...rxOpts, mode: 'tx-capable', safeRxOnly: false, maxTxGainDb: 10 });

        assert.throws(
            () =>
                validateSrsenbArgs(
                    ['/etc/srsran/enb.conf', '--rf.device_name=soapy', '--rf.device_args=driver=uhd,bus=usb@1/2'],
                    'soapy-usdr',
                    { ...rxOpts, mode: 'tx-capable', maxTxGainDb: 21 },
                ),
            BadRequestException,
        );

        // Passive RX worker validation
        validatePassiveRxWorkerArgs(['/app/scripts/usdr_passive_rx.py', '--bus', 'pci/dev/usdr0', '--freq', '925200000']);
        assert.throws(
            () => validatePassiveRxWorkerArgs(['/app/scripts/usdr_passive_rx.py', '--bus', 'uhd0']),
            BadRequestException,
        );
        assert.throws(
            () => validatePassiveRxWorkerArgs(['/app/scripts/usdr_passive_rx.py', '--bus', 'pci/dev/usdr0', '--tx-gain', '10']),
            BadRequestException,
        );
    });

    it('trips thermal cutoff >= 75 C, fires E-STOP handlers, refuses clear while hot, and parses usdr_dm_sensors', async () => {
        assert.equal(parseUsdrDmSensorsTemp('Sensor 0 [ /dm/sensor/temp ]\nSensor 0: Temp = 46.3 C (00002e4e/00011854)'), 46.3);
        assert.equal(parseUsdrDmSensorsTemp('Error: NO_CLOCK'), null);

        const svc = new HardwareSafetyService();
        const trips = [];
        const unreg = svc.registerEmergencyStopHandler('test-pa', (reason) => {
            trips.push(reason);
        });
        try {
            await svc.reportTemperature('pci/dev/usdr0', 48.2, 'usdr_dm_sensors');
            assert.equal(svc.getStatus().thermalTripped, false);
            assert.equal(trips.length, 0);

            // Simulate thermal runaway at 78.4 °C
            await svc.reportTemperature('pci/dev/usdr0', 78.4, 'usdr_dm_sensors');
            assert.equal(svc.getStatus().thermalTripped, true);
            assert.equal(svc.getStatus().txAllowed, false);
            assert.equal(trips.length, 1);

            // Refuses clearing latch while still >= 68 °C
            assert.throws(() => svc.clearSafetyLatch(), BadRequestException);

            // Once cooled below warning threshold, clear succeeds
            await svc.reportTemperature('pci/dev/usdr0', 45.0, 'usdr_dm_sensors');
            const cleared = svc.clearSafetyLatch();
            assert.equal(cleared.thermalTripped, false);
            assert.equal(cleared.estopLatched, false);
        } finally {
            unreg();
            svc.onModuleDestroy();
        }
    });
});
