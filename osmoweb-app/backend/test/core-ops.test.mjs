import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { CoreOpsService } from '../dist/core-ops/core-ops.service.js';

function makeConfigService(values = {}) {
    return {
        get: (key) => values[key],
    };
}

describe('CoreOpsService Validation & Resilience Regression Guards', () => {
    it('rejects VTY injection, invalid IMSI/MSISDN, and invalid auth/key combinations with 400', async () => {
        const svc = new CoreOpsService(makeConfigService({ OSMO_TCP_HLR_PORT: '1' }));

        const badInputs = [
            { imsi: '901700001\nexit', msisdn: '1001', algorithm: 'none' },
            { imsi: '901700001\rshow', msisdn: '1001', algorithm: 'none' },
            { imsi: '901700001\0', msisdn: '1001', algorithm: 'none' },
            { imsi: '1234', msisdn: '1001', algorithm: 'none' },
            { imsi: '1234567890123456', msisdn: '1001', algorithm: 'none' },
            { imsi: '901700000000001', msisdn: '1001\nexit', algorithm: 'none' },
            { imsi: '901700000000001', msisdn: 'notdigits', algorithm: 'none' },
            { imsi: '901700000000001', algorithm: 'invalid_algo' },
            // Non-none algorithm without Ki
            { imsi: '901700000000001', algorithm: 'comp128v1' },
            // Ki provided with algorithm=none
            { imsi: '901700000000001', algorithm: 'none', ki: '00112233445566778899AABBCCDDEEFF' },
            // OPc provided with 2G algorithm
            {
                imsi: '901700000000001',
                algorithm: 'comp128v1',
                ki: '00112233445566778899AABBCCDDEEFF',
                opc: 'FFEEDDCCBBAA99887766554433221100',
            },
            // Non-hex or odd-length Ki
            { imsi: '901700000000001', algorithm: 'comp128v1', ki: '00112233445566778899AABBCCDDEEF' },
            { imsi: '901700000000001', algorithm: 'comp128v1', ki: 'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG' },
        ];

        for (const payload of badInputs) {
            await assert.rejects(
                () => svc.createSubscriber(payload),
                (err) => err instanceof BadRequestException,
                `Expected 400 BadRequestException for payload: ${JSON.stringify(payload)}`,
            );
        }

        // Update with Ki but missing algorithm must also reject (no silent key drop!)
        await assert.rejects(
            () => svc.updateSubscriber('901700000000001', { ki: '00112233445566778899AABBCCDDEEFF' }),
            (err) => err instanceof BadRequestException && /auth algorithm/i.test(err.message),
        );

        // Delete with injected IMSI must reject before opening any socket
        await assert.rejects(
            () => svc.deleteSubscriber('901700001\nexit'),
            (err) => err instanceof BadRequestException,
        );
    });

    it('degrades gracefully without throwing when all 5 Osmocom VTY ports are offline', async () => {
        const svc = new CoreOpsService(
            makeConfigService({
                OSMO_TCP_BSC_URI: '127.0.0.1',
                OSMO_TCP_BSC_PORT: '1',
                OSMO_TCP_MSC_URI: '127.0.0.1',
                OSMO_TCP_MSC_PORT: '1',
                OSMO_TCP_HLR_URI: '127.0.0.1',
                OSMO_TCP_HLR_PORT: '1',
                OSMO_TCP_MGW_URI: '127.0.0.1',
                OSMO_TCP_MGW_PORT: '1',
                OSMO_TCP_STP_URI: '127.0.0.1',
                OSMO_TCP_STP_PORT: '1',
                OSMO_ALLOW_EMERGENCY_CALLS: 'false',
            }),
        );

        const overview = await svc.getOverview();
        assert.equal(overview.onlineCount, 0);
        assert.equal(overview.totalCount, 5);
        assert.equal(overview.plmn.emergencyCallsAllowed, false);
        assert.equal(overview.btsList.length, 0);
        assert.equal(overview.subscribers.length, 0);
        for (const key of ['bsc', 'msc', 'hlr', 'mgw', 'stp']) {
            assert.equal(overview.daemons[key].online, false);
            assert.ok(typeof overview.daemons[key].error === 'string' && overview.daemons[key].error.length > 0);
        }
    });
});
