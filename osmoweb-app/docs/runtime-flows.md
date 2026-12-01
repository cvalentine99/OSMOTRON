# OSMOTRON Operator Console Runtime Flows

This document describes the state ownership, command lifecycle, evidence provenance, and safety/resilience runtime flows implemented in `osmoweb-app/frontend`.

---

## Core State & Controller Ownership

`src/components/OsmoMain.vue` acts as the single runtime integration coordinator across four typed composables (`src/composables/`) plus shared formatters (`src/lib/`):

1. **`useSpectrumStore` (`src/composables/useSpectrumStore.ts`)**
   - Owns per-source `SourceSpectrumSession` records keyed by `OperatorSourceKey` (`usdr-passive`, `gsm-bts`, `lte-enb`, `xmass:A`..`xmass:D`).
   - Stores independent `running`, `wsState` (`idle`, `connecting`, `connected`, `disconnected`, `stale`), `deviceIdentity`, `sessionId`, `configuredCenterFreqHz`, `configuredSampleRateHz`, `latestRxFrame`, `latestTxFrame`, bounded `rxHistory`/`txHistory` (max `160` non-reactive raw frame buffers), and `rxPeakHold`/`txPeakHold` keyed by `buildTuningKey(sourceKey, deviceIdentity, channel, centerFreqHz, sampleRateHz)`.
   - Never merges TX/RX frames or running flags across unrelated radio sources.

2. **`useNavigationHistory` (`src/composables/useNavigationHistory.ts`)**
   - Owns `activeView`, `selectedSourceKey`, `WORKSPACE_META`, `returnContext`, and `signalingInspection` (`activeFilter`, `searchQuery`, `selectedSeq`, `newestFirst`).
   - Synchronizes URL hash / browser `popstate` strictly read-only. Switching workspaces, clicking overview drill-downs, or pressing browser `Back` triggers zero backend HTTP mutations and zero worker/WebUSB start/stop commands.

3. **`useCommandController` (`src/composables/useCommandController.ts`) & Backend `AsyncResourceSerializer` / `StateVersionTracker` (`backend/src/common/command-coordinator.ts`)**
   - Frontend assigns monotonic `generation` and `requestId` per `resourceKey` (`usdr:config`, `lte:config`, `xmass:board`, `xmass:slot:A`, `copilot:action`), while backend `UsdrService`, `LteService`, and `XmassService` serialize all mutating operations strictly FIFO per hardware resource via `AsyncResourceSerializer`.
   - Backend services expose a monotonic control-plane `stateVersion` (incremented only on control-plane mutations/transitions, not read-only sensor heartbeats) and accept optional `expectedVersion` + `commandId`. Stale mutations fail closed with HTTP `409 Conflict` (`STALE_STATE_VERSION`), prompting frontend decks (`UsdrRficDeck`, `LteEnbDeck`, `XmassControlDeck`) to reconcile read-only via `GET /state` without auto-retrying rejected mutations.
   - Frontend decks ignore out-of-order WebSocket state broadcasts carrying a lower `stateVersion` than `lastAppliedStateVersion`.
   - Keeps `requestedValue`, `acceptedValue`, and `verifiedValue` separate; distinguishes `acknowledged` (accepted without hardware readback -> shown as `ACKNOWLEDGED · UNVERIFIED`) from `verified` (matched readback) and never auto-retries ambiguous failures.

4. **`useSafetyController` (`src/composables/useSafetyController.ts`) & Backend `HardwareSafetyService` (`backend/src/safety/hardware-safety.service.ts`)**
   - Owns hardware safety poll freshness (`unknown` → `current` → `stale`), `lastKnownStatus`, `latchTimestampMs`, `localSafetyEpoch`, `estopOutcome` (`idle` / `pending` / `acknowledged` / `failed`), `localStopState` (`idle` / `pending` / `stopped` / `failed` / `timed_out`), and `clearError`.
   - **Fail-Closed Defaults & Auth Boundaries**: `OSMOTRON_SAFE_RX_ONLY` defaults `true` (active unless explicitly `'false'`/`'0'`), `OSMOTRON_MAX_TX_GAIN_DB` defaults `0 dB`, backend HTTP binds `127.0.0.1` by default (`main.ts`), and `POST /api/v1/safety/clear` (plus TX-authorizing LTE/xMASS routes) requires a non-guest role (`OperatorRoleGuard`: `admin`/`operator`/`user`, rejecting `guest` with `403`), while `POST /api/v1/safety/estop` remains callable by any authenticated session.
   - Backend `HardwareSafetyService` tracks monotonic `stateVersion`, `safetyEpoch`, `estopInProgress`, `pendingTeardownHandlers`, `lastEstopAt`, and `lastHandlerErrors`. Each registered E-STOP handler runs out-of-band with a bounded response deadline (`4000 ms`), and `LteService` / `UsdrService` / `XmassService` register dedicated emergency-stop ladders (`SIGTERM` immediately → `SIGKILL` at `1.0–1.5 s`, confirming process exit).
   - **`clearSafetyLatch()` Persistent Teardown Lock**: `pendingTeardownHandlers` is removed ONLY when each underlying handler promise actually settles (never on response timeout); attempting `POST /api/v1/safety/clear` while any teardown handler remains unsettled fails closed with HTTP `409 Conflict`.
   - **xMASS PA Fail-Closed**: `XmassService` reports `paHardwareControlImplemented: false` and rejects `P1.RF_EN=true` with HTTP `501 Not Implemented` until verified `/debug/hw/xmass_ctrl/0/reg` hardware GPIO writes and readback are wired.
   - **Delayed Command Abort on `safetyEpoch` Advance**: `UsdrService.startRx`, `LteService.start`, `XmassService.updateBoard`/`runZeroRfCalibration`, and frontend `OsmoMain.handleBtsToggle`/`executeWorkerGainMutation` capture `safetyEpoch` before awaits/spawns and re-verify afterwards; if E-STOP fired mid-flight, delayed spawns/starts are immediately aborted/killed/disarmed and never leave hardware or UI in a running state.
   - **Emergency Stop (`dispatchEmergencyStop`)**: increments `localSafetyEpoch`, dispatches `POST /api/v1/safety/estop` immediately in parallel with a 3-second race on local WASM worker cleanup (including while `osmoBusy` mid-start), and ignores stale pre-E-STOP safety polls whose `stateVersion` is lower than the committed state.
   - **Deliberate Latch Recovery (`requestLatchClear`)**: invoked only from `SafetyLatchDialog.vue` after explicit operator checkbox confirmation (disabled while `estopInProgress` is true); never triggered as a side effect of other controls or E-STOP itself.

5. **`useSessionResilience` (`src/composables/useSessionResilience.ts`)**
   - Handles deferred PWA Service Worker updates (`main.ts` dispatches `osmotron:sw-update-ready` instead of unconditional `window.location.reload()` on `controllerchange` whenever acquisitions or commands are active).
   - Stores only non-authoritative restore hints (`view`, `sourceKey`, `signalingState`) in `sessionStorage` (`osmotron:reload-context`); clears storage immediately after readback and **never** persists `rfSafetyConfirmed` or auto-starts RF transmission.
   - Tracks `authExpired` across all workspace decks without unmounting `OsmoMain`, and uses `BroadcastChannel` (`osmotron-console-presence`) for multi-tab visibility.

---

## Single-Source GSM Readiness Truth Flow

`src/lib/readiness.ts` exports `computeGsmReadiness(input)` consumed by both the GSM pre-flight step helper card in `OsmoMain.vue` and `BtsControlPanel.vue`:

```text
Checks in priority order:
  1. safetyStatus.estopLatched || safetyStatus.thermalTripped -> latch blocker
  2. safetyStatus.safeRxOnly                                  -> RX-only lock blocker
  3. busy                                                     -> transition in progress
  4. workerInitializing / !workerReady                        -> WASM worker blocker
  5. !deviceSelected                                          -> WebUSB selection blocker
  6. btsState === 'not-configured'                            -> ARFCN/band blocker
  7. !rfSafetyConfirmed                                       -> containment checkbox blocker
```

Both surfaces read `readiness.ready`, `readiness.primaryBlocker`, and `readiness.steps` verbatim, eliminating mismatch between helper instructions and disabled button states.

---

## WebSocket, Canonical Identity & Canvas Provenance Flow

1. `OsmoMain` owns persistent WebSocket clients for `/wsdr/usdr`, `/wsdr/xmass`, `/wsdr/lte`, and `/wsdr/core` independent of `activeView`, using socket identity guards (`if (ws !== activeSock) return`) and `2.5s` backoff reconnects followed by authoritative state resynchronization (`reconnectTick` -> child deck refresh).
2. Backend (`backend/src/common/hardware-identity.ts`) and frontend (`frontend/src/lib/hardwareIdentity.ts`) enforce canonical hardware IDs (`wavelet:<bus>[:<serial>]`, `webusb:<vid>:<pid>`), explicit `hardwareBacked` flags (ensuring ZMQ software loopback is labeled `SOFTWARE LOOPBACK` and never counted as physical RF hardware), backend-generated `sessionId` tokens, and `sanitizeAcquisitionTimestampMs()` (missing/zero/pre-2000 acquisition timestamps stay `null` -> `Unavailable` rather than falling back to `Date.now()`).
3. Incoming `SPECTRUM_FRAME` messages carry `frameSeq`, `canonicalDeviceId`, `sessionId`, `amplitudeUnit: 'dBFS'`, `calibrated: false`, `acquisitionTimestampMs`, and `serverEmitTimestampMs`, while `useSpectrumStore` stamps `uiReceiptTimestampMs` separately and appends to the source's `SourceSpectrumSession` (capped at `160` entries).
4. `SpectrumWaterfall.vue` tracks `displayedFrame`:
   - While `live` and `visible`, new frames update `displayedFrame` and draw via `requestAnimationFrame`.
   - When hidden (`!props.visible`), canvas redraws pause completely while history continues accruing; returning to the workspace replays buffered history for that `tuningKey` and renders immediately.
   - While `paused`, `displayedFrame` and rendered pixels freeze; cursor readouts, metric pills, PNG export text (`Scale: dBFS (uncalibrated)`, `Seq: #N`, canonical ID), and `Snap & Analyze` payloads strictly inspect `displayedFrame`—never newer unrendered arrivals or edited pending config fields.
   - If configured tuning differs from `displayedFrame` tuning, `Pending tuning` renders separately.

---

## Copilot Capture, Defense-in-Depth Redaction & Action Verification Flow

1. Triggering `Snap & Analyze` (`SpectrumWaterfall`) or `Call Flow RCA (VL)` (`SignalingDeck` / `UsdrRficDeck` / `LteEnbDeck` / `XmassControlDeck` / `CoreOpsDeck`) captures:
   - `ReturnNavigationContext` (`workspace`, `sourceKey`, optional `signalingState`),
   - A frozen `EvidenceAttachment` with snapshot pixels, provenance metadata, and telemetry filtered by `redactCopilotTelemetry()` / `redactSensitiveText()` (`src/lib/telemetryFormat.ts`), blocking compound keys (`subscriberImsi`, `simKi`, `pduHex`, `rawPayload`), zero-width/NBSP Unicode-obfuscated and hyphenated IMSIs, E.164 MSISDNs, TMSIs, JWTs, PEM blocks, URL credentials, and spaced/colon/raw hex PDUs across telemetry, custom prompts, and chat history before `POST /api/v1/ai/analyze`.
2. **Backend Defense-in-Depth (`backend/src/ai/sanitize.ts` & `ai-copilot.service.ts`)**: `AiCopilotService.analyze()` independently re-redacts `prompt`, `history`, `recentLogs`, and all `telemetry` fields server-side before dispatching to the local LLM endpoint and returns `redactionSummary` on `AiAnalysisResult`.
3. Calling `POST /api/v1/ai/analyze` updates request state in `NemotronCopilot.vue`. Background spectrum frames arriving mid-request cannot mutate `stagedCopilotEvidence`. Endpoint failures preserve the attachment and full error details inline.
4. Clicking `Return to ...` invokes `nav.returnFromCopilot()`, restoring `activeView`, `selectedSourceKey`, and any saved `signalingState` (filter, search query, selected sequence, sort order).
5. Approving an AI-recommended action enforces:
   - Exact session match (`recommendation.sessionId === selectedSourceDescriptor.sessionId` and `sourceKey` match),
   - RX-only guard (`rxOnly` sources block TX/BTS parameter actions),
   - Parent command dispatch via `useCommandController` (`runGuardedCommand`), reporting `verified`, `acknowledged` (`ACKNOWLEDGED · UNVERIFIED`), `readback_mismatch`, `rejected`, or `timed_out` truthfully.

---

## Deck Failure Resilience, Empty States & Offline Soak Qualification

- Every secondary deck (`UsdrRficDeck`, `LteEnbDeck`, `XmassControlDeck`, `CoreOpsDeck`, `SignalingDeck`) replaces silent blank states on startup API failure with an inline diagnostic card + manual **Retry** trigger and routes `401` responses into `App.vue`'s re-authentication flow.
- Offline QA harnesses (`frontend/test/harness/offline-console-harness.mjs`) mock all `/api/*`, `/wsdr/*`, `Worker`, `navigator.usb`, and `navigator.serviceWorker` surfaces over `127.0.0.1` against the production Vite build and assert zero test-marker leakage into `dist/`.
- Sustained offline qualification is executed via `npm run test:soak --prefix osmoweb-app/frontend` (`frontend/test/soak-60m.mjs`), verifying bounded DOM nodes, JS heap, ring-buffer cap (`160`), active WS socket count (`<= 1`), zero hidden canvas draws, and zero uncaught page errors over `>= 3600s`.
