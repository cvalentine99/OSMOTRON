# OSMOTRON

**By Valentine RF** — [github.com/cvalentine99/OSMOTRON](https://github.com/cvalentine99/OSMOTRON)

OSMOTRON is a self-contained, air-gap-capable Multi-RAT Cellular & Wavelet SDR Instrument Panel monorepo combining:

- **Obsidian Instrument Panel (`osmoweb-app/`):** NestJS control plane + Vue 3 UI + WebAssembly `osmo-bts-trx` 2G GSM BTS + Zero-RF Passive Wavelet uSDR Spectrum Analyzer & Deep RFIC Deck (`0.1 MHz – 3.8 GHz`) + 4G LTE `srsenb` Multi-RAT Deck + Wavelet xMASS 8×8 PCIe Array Control + Live Osmocom Core/HLR Ops + Real-Time GSMTAP `:4729` Signaling/PCAP Lens + Local Multimodal **Nemotron 3.5 Super VL 120B** RF Copilot.
- **6-Layer Wavelet xMASS Hardware Safety Kernel (`osmoweb-app/backend/src/safety/`, `scripts/xmass-super-verifier.mjs`):** Protects Wavelet uSDR and xMASS 8×8 PCIe (`/dev/usdr0..3`) hardware with global `OSMOTRON_SAFE_RX_ONLY=true` bring-up TX lock, hard `OSMOTRON_MAX_TX_GAIN_DB` gain ceiling, exact `ext_xmass_ctrl.yaml` PA/LNA/Zener register firewall, automatic `75 °C` thermal runaway cutoff & latch, 1-click top-bar `E-STOP`, and a 4-slot PCIe shadow + live `0-TX` qualification Super-Verifier.
- **Hardened Core Packages (`packages/`, `osmoweb/packages/`):** Locally linked `@websdr/*` and `@osmoweb/*` TypeScript libraries (WebUSB control, WASM BTS runtime, JWT/WS security, StreamMeter).
- **Hardened Osmocom Core Stack (`osmoweb-tools/`):** 5-daemon Osmocom Docker core (`osmo-bsc`, `osmo-msc`, `osmo-hlr`, `osmo-mgw`, `osmo-stp`) pre-configured for test PLMN `901-70` with `rach emergency call allowed 0`.

> **RF Safety Notice:** OSMOTRON enforces hardware and software RF containment interlocks across every transmit path (`rach emergency call allowed 0`, `xMASS P1.RF_EN = OFF` at boot, `OSMOTRON_SAFE_RX_ONLY=true` Day-1 bring-up lock, explicit RF containment confirmation for 2G GSM and 4G LTE TX, and strictly `0-TX` RX-only mode for the Passive uSDR Spectrum Analyzer). Only radiate RF inside an RF-shielded enclosure, through inline coaxial attenuators (≥30–60 dB), or into a 50 Ω dummy load under applicable regulations.

## Repository Layout

```text
OSMOTRON/
├─ osmoweb-app/          # OSMOTRON NestJS backend + Vue 3 Obsidian UI + Hardware Safety Kernel
├─ osmoweb/              # Hardened @osmoweb/* libraries & WASM osmo-bts-trx runtime
├─ osmoweb-tools/        # 5-daemon Osmocom Docker Core (PLMN 901-70, RACH EMERG 0)
├─ packages/             # Hardened @websdr/* libraries (core, frontend-core, vue3-components, nestjs-microservice)
└─ scripts/
   ├─ verify-stack.sh            # Unified 3-repo + 4-slot xMASS shadow + live smoke gate
   └─ xmass-super-verifier.mjs   # 4-slot PCIe shadow chaos harness & live 0-TX hardware qualifier
```

## Quick Start

```sh
# 1. Start the local Osmocom 5-daemon core container
cd osmoweb-tools
docker compose up -d

# 2. Install & build local workspace packages
cd ..
npm ci && npm run build
(cd osmoweb && npm ci && npm run build)

# 3. Configure OSMOTRON environment (keep OSMOTRON_SAFE_RX_ONLY=true for Day-1 bring-up)
cd osmoweb-app
cp .env.example .env
npm ci && npm run build

# 4. Run the xMASS & uSDR Hardware Safety Super-Verifier (shadow + live 0-TX qualification)
cd ..
node scripts/xmass-super-verifier.mjs --all

# 5. Launch OSMOTRON on http://localhost:4000/
cd osmoweb-app
npm run start
```

## Full Verification Gate

```sh
# Offline full regression + 4-slot xMASS shadow safety suite:
./scripts/verify-stack.sh

# Include live zero-RF smoke tests against running http://localhost:4000:
./scripts/verify-stack.sh --live
```

## Upstream Attribution & License

Built upon upstream open-source libraries by Wavelet Lab (all original licenses preserved):

- [wavelet-lab/websdr](https://github.com/wavelet-lab/websdr) (`@websdr/*`)
- [wavelet-lab/osmoweb](https://github.com/wavelet-lab/osmoweb) (`@osmoweb/*`)
- [wavelet-lab/osmoweb-app](https://github.com/wavelet-lab/osmoweb-app)
- [wavelet-lab/osmoweb-tools](https://github.com/wavelet-lab/osmoweb-tools)

Licensed under the MIT License. See [LICENSE](LICENSE) for details.
