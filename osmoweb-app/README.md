# OSMOTRON

**By Valentine RF** — [github.com/cvalentine99/OSMOTRON](https://github.com/cvalentine99/OSMOTRON)

OSMOTRON is a hardened, 100% air-gap-capable Multi-RAT Cellular & Wavelet SDR Instrument Panel combining a NestJS control plane, Vue 3 Obsidian Instrument UI, browser WebAssembly `osmo-bts-trx` engine, native Wavelet `SoapyUSDR` / `usdr-lib` hardware control, and a local multimodal **Nemotron 3.5 Super VL 120B** RF operations copilot.

> **RF Safety Notice:** OSMOTRON enforces hardware and software RF containment interlocks across every transmit path (`rach emergency call allowed 0`, `xMASS P1.RF_EN = OFF` at boot, explicit RF containment confirmation for 2G GSM and 4G LTE TX, and strictly `0-TX` RX-only mode for the Passive uSDR Spectrum Analyzer). Only radiate RF inside an RF-shielded enclosure, through inline coaxial attenuators (≥30–60 dB), or into a 50 Ω dummy load under applicable regulations.

## Capabilities

- **2G GSM BTS Console (`osmo-bts-trx` WASM + WebUSB):** Local Wavelet uSDR WebUSB transceiver with COOP/COEP SharedArrayBuffer Pthreads, live ARFCN/band tuning, gain staging, StreamMeter diagnostics, and RF containment interlock.
- **Zero-RF Passive uSDR Spectrum Analyzer & Deep RFIC Deck (`0-TX`):** Strictly RX-only (`SOAPY_SDR_RX`) wideband Wavelet uSDR analyzer (`0.1 MHz – 3.8 GHz`) with 512-pt Hann FFT, Obsidian Thermal Waterfall, zero-restart live hot-retuning, 3-stage `LNA`/`VGA1`/`VGA2` staging, antenna path switching, DC removal, and live 1 Hz board temperature + `CLK`/`REF`/`LO` PLL telemetry.
- **4G LTE eNodeB (`srsenb`) Multi-RAT Deck:** Managed `srsenb` launcher with Zero-RF ZMQ loopback default, Wavelet `SoapyUSDR` RF containment interlock, 3GPP TS 36.101 EARFCN & USB 2.0 bandwidth guardrails, live KPIs, and MAC/S1AP `.pcap` capture.
- **Wavelet xMASS 8×8 PCIe Array Control:** Multi-slot PCIe bifurcation (`8x8`, `2x4x4`, `4x2x2`), `P1.RF_EN` hardware PA interlock, PCIe 3.0 x2 bandwidth budgeting, zero-RF calibration, and Multi-RAT array profiles.
- **Osmocom Core & HLR Subscriber Ops:** Live 5-daemon VTY telemetry (`osmo-bsc`, `osmo-msc`, `osmo-hlr`, `osmo-mgw`, `osmo-stp`) and serialized OsmoHLR SIM/IMSI CRUD.
- **Live GSMTAP Signaling & PCAP Lens:** Real-time UDP `:4729` GSMTAP v2 + IPA Abis OML/RSL L3/IMSI decoder and Wireshark-verified `.pcap` export.
- **Local Nemotron 3.5 Super VL 120B RF Copilot:** 1-click spectrum/waterfall snapshot + cross-layer telemetry triage (`Triage -> Correlation -> Hypothesis`) with human-approved gain diffs and strict SSRF/prompt-injection guards.

## Quick Start

```sh
# 1. Start the local Osmocom 5-daemon core container
cd ../osmoweb-tools
docker compose up -d

# 2. Configure local environment (never commit .env)
cd ../osmoweb-app
cp .env.example .env

# 3. Build and launch OSMOTRON
npm run build
npm run start
```

Open `http://localhost:4000/` in a WebUSB-capable Chromium browser.

## Wavelet xMASS Hardware Protection & Day-1 Bring-Up

OSMOTRON includes a 6-layer **Hardware Safety Kernel** designed to protect multi-slot Wavelet xMASS 8×8 PCIe (`/dev/usdr0..3`) and uSDR hardware from software bugs, RF front-end burnout, and thermal runaway:

1. **Global Bring-Up TX Kill-Switch (`OSMOTRON_SAFE_RX_ONLY=true`)** — Hard-blocks every hardware PA arm (`P1.RF_EN=1`) and physical `srsenb` TX path with `403 Forbidden` while permitting strictly 0-TX Passive RX, ZMQ LTE loopback, and zero-RF calibration.
2. **Hard TX Gain Ceiling (`OSMOTRON_MAX_TX_GAIN_DB=0`)** — Enforces an absolute maximum TX gain at process spawn regardless of UI or API inputs.
3. **xMASS Hardware Firewall (`ext_xmass_ctrl.yaml` Truth Table)** — Blocks hazardous register states (PA `RF_EN=1` during loopback, 14V Zener noise, or calibration routing; 14V Zener + loopback) and audits every `usdr_dm_create` / `srsenb` / Passive RX spawn against Wavelet-only arguments.
4. **Thermal Runaway Auto-Cutoff (`OSMOTRON_THERMAL_WARN_C=68`, `OSMOTRON_THERMAL_CUTOFF_C=75`)** — Automatically forces `P1.RF_EN=0`, halts active RF workers across all PCIe/USB buses, and latches TX blocked until hardware cools below warning threshold.
5. **1-Click Hardware E-STOP (`POST /api/v1/safety/estop`) & Panic Cleanup Hooks** — Top-bar panic button + `SIGTERM`/`SIGINT` handlers immediately disarm PAs and halt all SDR processes.
6. **Pre-Flight Super-Verifier (`scripts/xmass-super-verifier.mjs`)** — Runs a 4-slot PCIe shadow harness + exhaustive 1,280-state PA/LNA/Zener safety matrix + strictly 0-TX read-only live hardware qualification (`GO`/`NO-GO`).

Before enabling TX on a new xMASS PCIe host:

```sh
# 1. Keep OSMOTRON_SAFE_RX_ONLY=true and OSMOTRON_MAX_TX_GAIN_DB=0 in .env
# 2. Run the full shadow + live 0-TX hardware qualification gate:
node ../scripts/xmass-super-verifier.mjs --all
```

## Verification

Run the unified 3-repo + 4-slot xMASS shadow + live zero-RF hardware regression suite:

```sh
../scripts/verify-stack.sh --live
```

## Upstream Attribution & License

Built on locally linked upstream open-source libraries from:

- [wavelet-lab/websdr](https://github.com/wavelet-lab/websdr) (`@websdr/*`)
- [wavelet-lab/osmoweb](https://github.com/wavelet-lab/osmoweb) (`@osmoweb/*`)
- [wavelet-lab/osmoweb-tools](https://github.com/wavelet-lab/osmoweb-tools) (Osmocom container core)

Licensed under the MIT License. See [LICENSE](LICENSE) for details.
