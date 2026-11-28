import { describe, expect, it } from 'vitest';
import { parseHlrSubscribersTable } from '@/osmoctrl/controllers/hlr.controller';

describe('parseHlrSubscribersTable', () => {
    it('parses OsmoHLR 1.9+ tabular output accurately', () => {
        const output = [
            'ID     MSISDN        IMSI              IMEI              NAM',
            '-----  ------------  ----------------  ----------------  -----',
            '1      1001          901700000000001   -------------     CSPS',
            '2      none          901700000000002   356938035643809   cs',
        ].join('\n');

        const subs = parseHlrSubscribersTable(output);
        expect(subs).toEqual([
            { id: 1, imsi: '901700000000001', msisdn: '1001', nam: 'CSPS' },
            { id: 2, imsi: '901700000000002', imei: '356938035643809', nam: 'cs' },
        ]);
    });

    it('handles empty OsmoHLR table cleanly', () => {
        const output = [
            'ID     MSISDN        IMSI              IMEI              NAM',
            '-----  ------------  ----------------  ----------------  -----',
            '% No matching subscriber(s)',
        ].join('\n');
        expect(parseHlrSubscribersTable(output)).toEqual([]);
    });

    it('still supports legacy IMSI: key/value lines', () => {
        const output = 'IMSI: 901700000000099\nIMSI = 901700000000100\n';
        expect(parseHlrSubscribersTable(output)).toEqual([
            { imsi: '901700000000099' },
            { imsi: '901700000000100' },
        ]);
    });
});
