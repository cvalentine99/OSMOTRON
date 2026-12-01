import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, ConflictException } from '@nestjs/common';
import WebSocket from 'ws';
import {
    buildSrsenbRrConf,
    computeLteBandwidthBudget,
    parseSoapyUsdrFindOutput,
    parseSoapyUsdrProbeOutput,
    parseSrsenbMetricsCsv,
    parseSrsenbReportJson,
    resolveEarfcn,
} from '../dist/lte/lte-earfcn.js';
import { LteService } from '../dist/lte/lte.service.js';
import { LteGateway } from '../dist/lte/lte.gateway.js';

describe('3GPP TS 36.101 EARFCN, Bandwidth & Wavelet SoapyUSDR Parser Guards', () => {
    it('computes exact DL/UL MHz and UL EARFCN across FDD LTE bands and rejects unsupported EARFCNs', () => {
        const b7 = resolveEarfcn(3350);
        assert.equal(b7.band, 7);
        assert.equal(b7.dlFreqMhz, 2680);
        assert.equal(b7.ulFreqMhz, 2560);
        assert.equal(b7.ulEarfcn, 21350);

        const b3 = resolveEarfcn(1575);
        assert.equal(b3.band, 3);
        assert.equal(b3.dlFreqMhz, 1842.5);
        assert.equal(b3.ulFreqMhz, 1747.5);

        const b8 = resolveEarfcn(3625);
        assert.equal(b8.band, 8);
        assert.equal(b8.dlFreqMhz, 942.5);
        assert.equal(b8.ulFreqMhz, 897.5);

        assert.throws(() => resolveEarfcn(99999), (err) => err instanceof BadRequestException);
        assert.throws(() => resolveEarfcn(-5), (err) => err instanceof BadRequestException);
    });

    it('calculates full-duplex LTE link MB/s and USB 2.0 CS12 safety accurately', () => {
        const b25Cs16 = computeLteBandwidthBudget(25, 'CS16');
        assert.equal(b25Cs16.channelBwMhz, 5);
        assert.equal(b25Cs16.sampleRateMsps, 5.76);
        assert.equal(b25Cs16.fullDuplexMBps, 46.1);
        assert.equal(b25Cs16.usb2Safe, false);

        const b25Cs12 = computeLteBandwidthBudget(25, 'CS12');
        assert.equal(b25Cs12.fullDuplexMBps, 34.6);
        assert.equal(b25Cs12.usb2Safe, true);

        const b100Cs12 = computeLteBandwidthBudget(100, 'CS12');
        assert.equal(b100Cs12.channelBwMhz, 20);
        assert.equal(b100Cs12.fullDuplexMBps, 138.2);
        assert.equal(b100Cs12.usb2Safe, false);
    });

    it('strictly filters SoapySDRUtil --find output to Wavelet driver=usdr devices only', () => {
        const mixedFind = `
Found device 0
  addr = /dev/limepcie0
  driver = limesuiteng
  label = LimeSDR XTRX [PCIe]
Found device 1
  driver = uhd
  label = B210
Found device 2
  addr = bus=usb@1/3/14
  bus = usb@1/3/14
  driver = usdr
  label = USDR: bus=usb@1/3/14
  serial = 012345678
Found device 3
  bus = pci/dev/usdr0
  driver = usdr
  label = USDR: bus=pci/dev/usdr0
  serial = XMASS0001
`;
        const devs = parseSoapyUsdrFindOutput(mixedFind);
        assert.equal(devs.length, 2, 'Must exclude non-Wavelet drivers like limesuiteng and uhd');
        assert.equal(devs[0].bus, 'usb@1/3/14');
        assert.equal(devs[0].transport, 'usb');
        assert.equal(devs[1].bus, 'pci/dev/usdr0');
        assert.equal(devs[1].transport, 'pcie');
    });

    it('extracts Wavelet uSDR board temp, clock/ref/LO locks, firmware, link speed, and gain ranges from probe output', () => {
        const probeOut = `
15:29:51.329443 WARN: [XDEV] HWID c02f0300 USDR Board rev.3 Device \`usb@1/3/14\` FirmwareID d2b15b59 (20240526214525)
15:29:51.516857 INFO: [USBX] USB device usb@1/3/14 created with 480 Mbps link
  Sensors: clock_locked, ref_locked, board_temp
     * clock_locked (Clock Locked): true
     * ref_locked (Reference Locked): true
     * board_temp (USDR board temerature): 40.906250 C
-- RX Channel 0
  Full gain range: [5, 97] dB
     * lo_locked (LO Locked): true
-- TX Channel 0
  Full gain range: [-35, 21] dB
`;
        const tel = parseSoapyUsdrProbeOutput(probeOut, 'usb@1/3/14');
        assert.equal(tel.hwid, 'c02f0300');
        assert.equal(tel.boardRev, 'USDR Board rev.3');
        assert.equal(tel.firmwareId, 'd2b15b59 (20240526214525)');
        assert.equal(tel.linkSpeedMbps, 480);
        assert.equal(tel.boardTempC, 40.9);
        assert.equal(tel.clockLocked, true);
        assert.equal(tel.refLocked, true);
        assert.equal(tel.loLocked, true);
        assert.deepEqual(tel.rxGainRangeDb, [5, 97]);
        assert.deepEqual(tel.txGainRangeDb, [-35, 21]);
    });

    it('parses real srsENB v23.4 metrics.csv and concatenated report.json with attached UE KPIs', () => {
        const csv = [
            'time;nof_ue;dl_brate;ul_brate;proc_rmem;proc_rmem_kB;proc_vmem_kB;sys_mem;system_load;thread_count',
            '0;0;0.0;0.0;0.61;802544;1260460;69;3.3;17',
            '1;2;12500000;3250000;0.62;819200;1260460;69;0.45;17',
            '#eof',
        ].join('\n');
        const pts = parseSrsenbMetricsCsv(csv);
        assert.equal(pts.length, 2);
        assert.equal(pts[1].nofUe, 2);
        assert.equal(pts[1].dlBitrateMbps, 12.5);
        assert.equal(pts[1].ulBitrateMbps, 3.25);
        assert.equal(pts[1].procRmemMb, 800);

        const report = `
{ "type": "event", "timestamp": 1700000001.1, "event_name": "sector_start" }
{
  "type": "metrics",
  "timestamp": 1700000002.2,
  "cell_list": [{
    "cell_container": {
      "carrier_id": 0,
      "pci": 7,
      "nof_rach": 3,
      "ue_list": [{
        "ue_container": {
          "ue_rnti": 70,
          "dl_cqi": 15,
          "dl_mcs": 24,
          "dl_bitrate": 14200000,
          "dl_bler": 0.012,
          "ul_snr": 22.4,
          "ul_mcs": 18,
          "ul_bitrate": 4100000,
          "ul_bler": 0.005,
          "ul_phr": 19.2,
          "bsr": 512
        }
      }]
    }
  }]
}
{ "type": "metrics", "truncated_trailing": true`;

        const cell = parseSrsenbReportJson(report);
        assert.ok(cell);
        assert.equal(cell.pci, 7);
        assert.equal(cell.nofRach, 3);
        assert.equal(cell.ues.length, 1);
        assert.equal(cell.ues[0].rntiHex, '0x0046');
        assert.equal(cell.ues[0].dlCqi, 15);
        assert.equal(cell.ues[0].dlBitrateMbps, 14.2);
        assert.equal(cell.ues[0].dlBlerPct, 1.2);
        assert.equal(cell.ues[0].ulSnrDb, 22.4);
        assert.equal(cell.ues[0].bsrBytes, 512);

        const rr = buildSrsenbRrConf({
            cellId: 1,
            tac: 7,
            pci: 12,
            dlEarfcn: 1575,
        });
        assert.match(rr, /pci = 12;/);
        assert.match(rr, /dl_earfcn = 1575;/);
    });
});

describe('LteService Safety Interlocks, Atomic Config & Zero-RF ZMQ Lifecycle Guards', () => {
    it('enforces RF containment interlock on soapy-usdr and validates config mutations atomically', async () => {
        const dir = join(tmpdir(), `osmoweb-lte-unit-${process.pid}-${Date.now()}`);
        const prevDir = process.env.LTE_RUNTIME_DIR;
        process.env.LTE_RUNTIME_DIR = dir;
        const svc = new LteService();
        try {
            // Attempting soapy-usdr start without rfContainmentConfirmed=true MUST reject with 400
            const operatorActor = { sub: 'lte-test-op', roles: ['operator'] };
            await assert.rejects(
                () => svc.start({ rfContainmentConfirmed: false }, operatorActor),
                (err) => err instanceof BadRequestException && /rfContainmentConfirmed/i.test(err.message),
            );
            assert.equal(svc.getState().status, 'stopped');

            // Atomic config validation: reject bad bus/IP/EARFCN/NaN without mutating prior config
            const before = svc.getState().config;
            assert.throws(
                () => svc.updateConfig({ pci: 42, waveletBus: 'usb@1/3/14; rm -rf /' }),
                (err) => err instanceof BadRequestException,
            );
            assert.equal(svc.getState().config.pci, before.pci, 'Rejected updateConfig must not mutate pci');

            assert.throws(() => svc.updateConfig({ mmeAddr: '999.0.0.1' }), (err) => err instanceof BadRequestException);
            assert.throws(() => svc.updateConfig({ zmqTxPort: 2200, zmqRxPort: 2200 }), (err) => err instanceof BadRequestException);
            assert.throws(() => svc.updateConfig({ nPrb: 33 }), (err) => err instanceof BadRequestException);

            // Clamped Wavelet gain bounds: rx [5, 97], tx [-35, 21]
            const updated = svc.updateConfig({ rxGainDb: 200, txGainDb: 99, dlEarfcn: 1575, nPrb: 50 });
            assert.equal(updated.config.rxGainDb, 97);
            assert.equal(updated.config.txGainDb, 21);
            assert.equal(updated.band.band, 3);
        } finally {
            svc.onModuleDestroy();
            if (prevDir === undefined) delete process.env.LTE_RUNTIME_DIR;
            else process.env.LTE_RUNTIME_DIR = prevDir;
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // ignore
            }
        }
    });

    it('launches & gracefully stops real srsENB in Zero-RF ZMQ Loopback mode and produces valid PCAP + CSV metrics', async (t) => {
        if (!existsSync('/usr/local/bin/srsenb') || !existsSync('/etc/srsran/enb.conf')) {
            t.skip('srsenb binary or /etc/srsran/enb.conf not installed');
            return;
        }
        const dir = join(tmpdir(), `osmoweb-lte-zmq-${process.pid}-${Date.now()}`);
        const prevDir = process.env.LTE_RUNTIME_DIR;
        process.env.LTE_RUNTIME_DIR = dir;
        const svc = new LteService();
        try {
            svc.updateConfig({
                backend: 'zmq-loopback',
                nPrb: 25,
                dlEarfcn: 3350,
                zmqTxPort: 2210,
                zmqRxPort: 2211,
                pcapMacEnable: true,
                pcapS1apEnable: true,
            });
            const started = await svc.start({});
            assert.ok(started.pid && started.pid > 0);
            assert.equal(started.rfRadiating, false, 'ZMQ loopback must report rfRadiating=false');

            // Config mutation while active must return 409 Conflict
            assert.throws(
                () => svc.updateConfig({ pci: 99 }),
                (err) => err instanceof ConflictException,
            );

            // Allow srsENB ~1.5s to emit metrics.csv + report.json + startup log
            await new Promise((r) => setTimeout(r, 1800));
            const stopped = await svc.stop();
            assert.equal(stopped.status, 'stopped');
            assert.equal(stopped.pid, null);
            assert.ok(stopped.recentLogs.length >= 2);
            assert.equal(stopped.pcaps.mac.available, true, 'MAC PCAP should be flushed on graceful stop');
            assert.equal(stopped.pcaps.s1ap.available, true, 'S1AP PCAP should be flushed on graceful stop');

            const macPcap = svc.readPcap('mac');
            assert.equal(macPcap.buffer.readUInt32LE(0), 0xa1b2c3d4, 'MAC PCAP must have valid libpcap magic');
            const s1apPcap = svc.readPcap('s1ap');
            assert.equal(s1apPcap.buffer.readUInt32LE(0), 0xa1b2c3d4, 'S1AP PCAP must have valid libpcap magic');
        } finally {
            svc.onModuleDestroy();
            if (prevDir === undefined) delete process.env.LTE_RUNTIME_DIR;
            else process.env.LTE_RUNTIME_DIR = prevDir;
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // ignore
            }
        }
    });

    it('gates /wsdr/lte WebSocket with Origin + JWT (1008) and cleans up on disconnect', async () => {
        const makeClient = () => ({
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            closed: [],
            sent: [],
            close(code, reason) {
                this.closed.push({ code, reason });
            },
            send(data) {
                this.sent.push(data);
            },
        });

        let listener = null;
        let unsubs = 0;
        const gw = new LteGateway(
            { verifyToken: async (tok) => (tok === 'good' ? { sub: 'u1' } : null) },
            {
                subscribe: (fn) => {
                    listener = fn;
                    return () => {
                        unsubs++;
                        listener = null;
                    };
                },
            },
        );

        const badOrigin = makeClient();
        await gw.handleConnection(badOrigin, { headers: { origin: 'https://evil.example', host: 'localhost:4000' } });
        assert.deepEqual(badOrigin.closed, [{ code: 1008, reason: 'Origin not allowed' }]);

        const noAuth = makeClient();
        await gw.handleConnection(noAuth, { headers: { origin: 'http://localhost:4000', host: 'localhost:4000' } });
        assert.deepEqual(noAuth.closed, [{ code: 1008, reason: 'Unauthorized' }]);

        const good = makeClient();
        await gw.handleConnection(good, {
            headers: { origin: 'http://localhost:4000', host: 'localhost:4000', cookie: 'jwt=good' },
        });
        assert.equal(good.closed.length, 0);
        assert.ok(listener);
        listener({ type: 'LTE_LOG', entry: { seq: 1, text: 'eNodeB started' } });
        assert.equal(good.sent.length, 1);
        assert.equal(JSON.parse(good.sent[0]).type, 'LTE_LOG');

        gw.handleDisconnect(good);
        assert.equal(unsubs, 1);
    });
});
