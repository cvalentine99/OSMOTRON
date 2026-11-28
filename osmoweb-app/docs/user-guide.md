# OSMOTRON Operator Console User Guide

This guide covers the repaired **OSMOTRON Operator Console** (`osmoweb-app/frontend`) on `Vue 3 + TypeScript` with the Obsidian dark interface.

---

## Quick Orientation: Overview First

Opening the console lands on **Operator Overview** (`Overview`), answering three questions above the fold at `1366×768`:

1. **Selected Source & Direct Passive Entry** — Shows the active source's device identity (or explicit `Unavailable` status), freshness pill (`LIVE`, `PAUSED`, `STALE`, `IDLE`, `DISCONNECTED`, `ERROR`, `UNKNOWN`), last observation timestamp, and a one-click **Inspect Passive RX** / source drill-down button.
2. **Attention Queue** — Surfaces scoped faults (GSM WASM worker init failures, backend API offline/auth expiry, safety poll degradation, latched E-STOP/thermal trip, or active cross-tab/process claims) without polluting unrelated screens with GSM-only badges.
3. **Available RF Sources & Quick Destinations** — Cards for **Passive RX (`Wavelet uSDR`)**, **2G GSM BTS (`WebUSB`)**, **4G LTE eNB (`srsENB`)**, **xMASS 8×8 (`PCIe Slots A–D`)**, plus direct links to **Spectrum & Waterfall**, **Core & SIMs**, **Signaling & PCAP**, **Stack Topology**, **BTS Log Stream**, and the **Statistics** modal.

Navigation at narrow viewports (`390×844`) keeps the navigation drawer closed on startup, renders the main operational surface full width, keeps the persistent **Safety Status** pill and **E-STOP** button visible without horizontal page overflow, and returns focus cleanly to the menu button when dismissed with `Escape`.

> Navigation between workspaces (`Overview`, `Passive RX`, `GSM`, `LTE`, `xMASS`, `Core`, `Signaling`, `Topology`, `Logs`, `Copilot`, or browser `Back`) is strictly read-only and never starts, stops, or claims SDR hardware.

---

## Global Safety Bar & Hardware E-STOP

The persistent header across every workspace displays:

- **Safety Freshness Pill**:
  - `UNKNOWN` — Startup before the first successful `/api/v1/safety/status` poll, or after continuous poll failures before any valid reading. Never portrayed as nominal.
  - `CURRENT` (`RX-ONLY` or `NOMINAL`) — Fresh backend safety telemetry.
  - `STALE` — Safety polling lost after a previously valid snapshot; retains the last known latch and trip timestamp visibly.
- **Hardware `E-STOP` Button**:
  - Permanently keeps its stopping identity and position (never morphs into a reset button).
  - Dispatches `POST /api/v1/safety/estop` immediately and independently without awaiting potentially slow/rejecting local WASM/WebUSB teardown, while running bounded local worker stop in parallel.
  - Reports clear `Pending`, `Acknowledged`, or `Failed` outcomes.
- **Deliberate Latch Recovery**:
  - Clearing a latched E-STOP or thermal trip requires opening the separate **Latch Recovery** dialog, reading the last latch reason/timestamp and backend rules, checking an explicit operator confirmation box, and confirming `POST /api/v1/safety/clear`. No ordinary action clears a safety latch as a side effect.

---

## Workspaces & Primary Workflows

### 1. Passive RX Spectrum (`Wavelet uSDR` · Receive-Only)

- Dedicated **receive-only** workspace (`rxOnly: true`) showing the **Spectrum & Waterfall** instrument immediately above the fold, primary tuning/gain controls beside the analyzer, and an expandable **RFIC Inspector** drawer for low-level `LMS6002D` registers and USB bus details.
- Displays explicit unit-distinct readouts (`MHz` / `kHz` / `Hz`, `MS/s` / `kS/s`, `dBFS`, `dB`, `°C`), distinguishes `— (Unavailable)` sensors from genuine measured `0` (such as `0` stream errors or `0.0 °C`), and honors backend `OSMOTRON_SAFE_RX_ONLY` and cross-tab authoritative bus claims.
- Clicking **Snap & Analyze** captures a frozen snapshot and navigates cleanly into **RF Copilot (VL)** (`1` navigation click from Passive RX).

### 2. Spectrum & Thermal Waterfall (Evidence Provenance)

Each RF source (`usdr-passive`, `gsm-bts`, `lte-enb`, `xmass:A`..`D`) maintains an independent `SourceSpectrumSession` in `useSpectrumStore`:

- **Display Status Clarity**:
  - `WAITING FOR FIRST FRAME` — Source stream is running, zero frames received yet.
  - `LIVE` — Streaming frames matching current source/tuning.
  - `PAUSED` — Held frame frozen; trace canvas, waterfall pixels, hover frequency/power readout, PNG export metrics, and header metadata stay locked to that exact displayed frame even if newer WebSocket frames arrive underneath.
  - `STALE` — Stream disconnected or frames exceeded freshness threshold while retaining last captured frame.
  - `LAST FRAME` — Stream stopped while holding the last rendered frame.
  - `IDLE` — No active acquisition and no retained frames.
- **Provenance & Pending Tuning**:
  - Trace, waterfall, cursor hover readout, exported PNG banner, and Copilot attachment all bind strictly to `displayedFrame` (source, direction `RX`/`TX`, canonical device ID such as `wavelet:usb@1/4:<serial>` or `webusb:<vid>:<pid>`, session ID, backend `Seq: #N`, explicit amplitude scale `dBFS (uncalibrated)`, center frequency, sample rate, acquisition timestamp or `Acq: Unavailable` when unprovided, and UI receipt timestamp).
  - Software loopback links (such as LTE ZMQ bench loopback) are explicitly labeled `SOFTWARE LOOPBACK` and are never counted toward physical hardware-backed RF devices.
  - Reconfiguring frequency or sample rate while paused or after stopping shows a separate **Pending tuning** indicator without relabeling `displayedFrame`. When concurrent edits occur across tabs or clients, stale mutations fail with HTTP `409 Conflict` and trigger an authoritative read-only state sync rather than silent overwrite or auto-retry.
  - Waterfall history (bounded at 160 frames) and peak-hold curves are keyed by `(sourceKey, deviceIdentity, channel, centerFreqHz, sampleRateHz)` so switching between sources preserves each source's trace and history without cross-contamination.

### 3. 2G GSM BTS (`WebUSB` + WASM Pthreads)

- Consolidated single **2G GSM BTS** workspace hosting WebUSB device selection (`SdrInput`), OsmoBSC GSM band/ARFCN configuration, pre-flight setup readiness helper, RF containment confirmation, **Start / Stop Transceiver**, and GSM-scoped runtime badges (`GSM DL/UL`, `WASM PTHREADS`, `OSMUX ONLY`, `BTS Telemetry`, ARFCN free-spectrum check).
- Setup helper steps and the **Start Transceiver** button share a single `computeGsmReadiness()` truth evaluator so both always report the exact same primary blocker (`worker initializing`, `worker unavailable`, `RX-only lock`, `safety latch`, `missing device`, or `unconfirmed containment`).

### 4. Secondary Engineering Workspaces

- **4G LTE (`srsENB`)** — Wavelet SoapyUSDR sensor probe, EARFCN/PRB configuration, S1-C MME health, attached UE CQI/MCS/BLER/SNR KPIs, ZMQ/USB containment gate, and non-blank error + `Retry` state if offline.
- **xMASS 8×8 MIMO Array** — PCIe 3.0 x2 4× LMS7002M slot cards (`Slot A`..`D`), `ci16` vs packed `ci16@ci12` bandwidth budgeting, `xmass_ctrl` P0/P1 register audit, per-slot host spectrum streaming, and `xMASS` calibration guardrails.
- **Core & SIMs** — 5-daemon Osmocom VTY status (`osmo-bsc`, `osmo-msc`, `osmo-hlr`, `osmo-mgw`, `osmo-stp`) and HLR subscriber/SIM management.
- **Diagnostics (`Signaling & PCAP`, `Stack Topology`, `BTS Log Stream`)** — Collapsed drawer group containing live GSMTAP/Abis signaling inspection (protocol filters, search input, sequence-gap tracking, Wireshark `.pcap` export), stack dataflow topology, and subsystem-filtered `osmo-bts-trx` logs.

### 5. Nemotron 3.5 Super VL · RF Copilot & Contextual Return

- **Immutable Redacted Evidence (Frontend + Server-Side Defense-in-Depth)** — Launching **Snap & Analyze** or **Call Flow RCA (VL)** freezes an `EvidenceAttachment` containing the canvas snapshot, provenance header, `capturedFrame` metadata, and telemetry redacted via `redactCopilotTelemetry` / `redactSensitiveText` (masking subscriber `IMSI`/`MSISDN`/`IMEI`/`TMSI` including hyphenated or Unicode-obfuscated variants, `Ki`/`OPc`/JWT/PEM/URL credentials, and stripping raw/spaced hex payloads across telemetry, custom prompts, and chat history). The backend `AiCopilotService` independently re-redacts all incoming fields before sending to the local LLM endpoint.
- **Resilience on Endpoint Failure** — If `/api/v1/ai/analyze` fails (e.g. HTTP `502` or local model offline), the captured image, provenance metadata, and redaction summary remain intact on screen. Newer frames arriving on WebSockets never relabel a staged attachment.
- **Contextual Return** — The **Return** button (`Return to <Origin Workspace> · <Source>`) restores the originating workspace, selected source, and Signaling filter/search/selected-frame state with zero backend mutation calls.
- **Advisory & Verified Action Lifecycle** — Copilot remains advisory by default:
  - Recommended gain/tuning actions are bound to the originating `originSessionId` and `originSourceKey`. Cross-session replay and TX actions on `rxOnly` sources (`Passive RX`) are blocked.
  - Triggered actions move through real states via `useCommandController`: `PENDING` → `VERIFIED` (when hardware/backend readback matches), `ACKNOWLEDGED · UNVERIFIED` (accepted by API without readback), `READBACK MISMATCH`, `REJECTED`, `TIMED OUT`, or `DISMISSED`. Ambiguous outcomes are never retried automatically.

---

## Session Updates, Authentication Expiry & Reload Continuity

- **Deferred Service Worker Reload** — When a new PWA service worker takes control during an active acquisition or in-flight command, reload is deferred with a non-disruptive banner (`Apply Update & Reload`). Applying it preserves only non-authoritative UI context (active view, source, signaling filter) in `sessionStorage` and clears runtime locks. **RF safety containment acknowledgments and TX state are never restored automatically across reloads.**
- **Authentication Expiry Overlay** — On HTTP `401` / session expiration, the console surfaces an inline **Session Expired — Re-authenticate** banner without unmounting `OsmoMain`, keeping captured RF evidence and inspection context intact until credentials are refreshed.

---

## Offline QA vs Live Hardware Boundaries

- The automated browser QA suite (`npm run test:browser --prefix osmoweb-app/frontend`) and `bash scripts/verify-stack.sh` verify frontend/backend orchestration, provenance, command lifecycles, E-STOP robustness, and layout offline using deterministic mocked HTTP/WS/WebUSB/Worker harnesses.
- Physical RF calibration, USB/PCIe driver locking, SoapyUSDR RFIC sensor accuracy, and shielded over-the-air TX testing require separate bench hardware qualification on the target transceiver host.
