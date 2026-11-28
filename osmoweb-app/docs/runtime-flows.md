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

3. **`useCommandController` (`src/composables/useCommandController.ts`)**
   - Assigns monotonic `generation` and `requestId` per `resourceKey` (e.g. `usdr:config`, `lte:config`, `xmass:board`, `xmass:slot:A`, `copilot:action`).
   - Transitions commands through `requested` → `validated` → `pending` → `{ acknowledged, verified, readback_mismatch, rejected, timed_out }`.
   - Discards delayed, duplicate, or out-of-order HTTP responses whose generation is superseded (`'superseded'`) so stale responses never overwrite newer operator edits.
   - Keeps `requestedValue`, `acceptedValue`, and `verifiedValue` separate; distinguishes `acknowledged` (accepted without hardware readback -> shown as `ACKNOWLEDGED · UNVERIFIED`) from `verified` (matched readback) and never auto-retries ambiguous failures.

4. **`useSafetyController` (`src/composables/useSafetyController.ts`)**
   - Owns hardware safety poll freshness (`unknown` → `current` → `stale`), `lastKnownStatus`, `latchTimestampMs`, `estopOutcome` (`idle` / `pending` / `acknowledged` / `failed`), `localStopState` (`idle` / `pending` / `stopped` / `failed` / `timed_out`), and `clearError`.
   - Startup begins in `unknown` until the first successful `GET /api/v1/safety/status`. Poll failures retain `lastKnownStatus` (including latch flags and `latchTimestampMs`) while marking status `stale` (or `unknown` if no poll ever succeeded).
   - **Emergency Stop (`dispatchEmergencyStop`)**: dispatches `POST /api/v1/safety/estop` immediately in parallel with a 3-second race on local WASM worker cleanup. A rejecting or never-settling worker stop never blocks or skips the backend hardware trip, and in-flight deduplication ensures one operator click sends at most one trip request.
   - **Deliberate Latch Recovery (`requestLatchClear`)**: invoked only from `SafetyLatchDialog.vue` after explicit operator checkbox confirmation; never triggered as a side effect of other controls or E-STOP itself.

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

## WebSocket & Canvas Provenance Flow

1. `OsmoMain` owns persistent WebSocket clients for `/wsdr/usdr`, `/wsdr/xmass`, `/wsdr/lte`, and `/wsdr/core` independent of `activeView`, using socket identity guards (`if (ws !== activeSock) return`) and `2.5s` backoff reconnects followed by authoritative state resynchronization (`reconnectTick` -> child deck refresh).
2. Incoming `SPECTRUM_FRAME` messages stamp `uiReceiptTimestampMs` separately from frame `acquisitionTimestampMs` and append to the source's `SourceSpectrumSession` (capped at `160` entries).
3. `SpectrumWaterfall.vue` tracks `displayedFrame`:
   - While `live` and `visible`, new frames update `displayedFrame` and draw via `requestAnimationFrame`.
   - When hidden (`!props.visible`), canvas redraws pause completely while history continues accruing; returning to the workspace replays buffered history for that `tuningKey` and renders immediately.
   - While `paused`, `displayedFrame` and rendered pixels freeze; cursor readouts, metric pills, PNG export text, and `Snap & Analyze` payloads strictly inspect `displayedFrame`—never newer unrendered arrivals or edited pending config fields.
   - If configured tuning differs from `displayedFrame` tuning, `Pending tuning` renders separately.

---

## Copilot Capture, Redaction & Action Verification Flow

1. Triggering `Snap & Analyze` (`SpectrumWaterfall`) or `Call Flow RCA (VL)` (`SignalingDeck` / `UsdrRficDeck` / `LteEnbDeck` / `XmassControlDeck` / `CoreOpsDeck`) captures:
   - `ReturnNavigationContext` (`workspace`, `sourceKey`, optional `signalingState`),
   - A frozen `EvidenceAttachment` with snapshot pixels, provenance metadata, and telemetry filtered by `redactCopilotTelemetry()` (`src/lib/telemetryFormat.ts`), masking `imsi`/`msisdn`/`imei`/`tmsi`/`ki`/`opc`/bearer tokens and stripping `payloadHex`/`rawPayload`.
2. Calling `POST /api/v1/ai/analyze` updates request state in `NemotronCopilot.vue`. Background spectrum frames arriving mid-request cannot mutate `stagedCopilotEvidence`. Endpoint failures preserve the attachment and full error details inline.
3. Clicking `Return to ...` invokes `nav.returnFromCopilot()`, restoring `activeView`, `selectedSourceKey`, and any saved `signalingState` (filter, search query, selected sequence, sort order).
4. Approving an AI-recommended action enforces:
   - Exact session match (`recommendation.sessionId === selectedSourceDescriptor.sessionId` and `sourceKey` match),
   - RX-only guard (`rxOnly` sources block TX/BTS parameter actions),
   - Parent command dispatch via `useCommandController` (`runGuardedCommand`), reporting `verified`, `acknowledged` (`ACKNOWLEDGED · UNVERIFIED`), `readback_mismatch`, `rejected`, or `timed_out` truthfully.

---

## Deck Failure Resilience & Empty States

- Every secondary deck (`UsdrRficDeck`, `LteEnbDeck`, `XmassControlDeck`, `CoreOpsDeck`, `SignalingDeck`) replaces silent blank states on startup API failure with an inline diagnostic card + manual **Retry** trigger and routes `401` responses into `App.vue`'s re-authentication flow.
- Offline QA harnesses (`frontend/test/harness/offline-console-harness.mjs`) mock all `/api/*`, `/wsdr/*`, `Worker`, `navigator.usb`, and `navigator.serviceWorker` surfaces over `127.0.0.1` against the production Vite build and assert zero test-marker leakage into `dist/`.
