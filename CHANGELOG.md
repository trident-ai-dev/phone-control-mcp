# Changelog

## 1.2.0 — 2026-12-31 / Trident 3.2.0

- Speed: ADB fallback observations capture the screenshot and UI hierarchy in parallel instead of one after the other.
- Speed: `getDeviceProperties` reads every property in one `getprop` shell call instead of seven sequential calls.
- Speed: Trident reuses a cached executor for paired screenshot capture instead of creating a new thread per observation.
- Speed: Trident waits 60 ms for a settled screen with no Accessibility events instead of 180 ms before returning an action result.
- Fix: `phone_ui_action_and_observe` now passes `serial` to the ADB fallback, so multi-device fallback no longer fails.
- Fix: ADB fallback now maps `normalized` and `normalized_1000` coordinates into the display and resolves direction-only swipes (`up`, `down`, `left`, `right`).
- Fix: ADB fallback no longer spreads a large node list into `Math.max`, which could overflow the call stack on large hierarchies.
- Fix: stderr capture no longer copies the whole buffer for every chunk.
- Fix: MCP server and phone doctor report the real package version (1.2.0) instead of the stale 1.0.2; Trident reports 3.2.0.
- Fix: the snapshot ring no longer keeps base64 screenshot data in memory.
- Fix: ADB fallback text entry now shell-quotes text with special characters (&, ;, $, quotes) and no longer corrupts a literal `%`.
- Fix: screen snapshots now share the UI action queue, so a snapshot no longer runs in the middle of an action.
- Speed: goal task checkpoints write atomically without an fsync per save, removing a disk flush from every goal step.
- Free, open-source alternative positioning for SkyDive-style phone-control agents added to the README.
- Rebuilt and signed the Trident 3.2.0 APK and published it in `releases/` and as the GitHub Release `v1.2.0` asset.

## 1.1.0 — 2026-12-24 / Trident 3.1.0

- Added first-run provider setup for Codex sign-in, Gemini, and OpenAI-compatible vision APIs.
- Added provider model discovery and API-backed goal planning/completion verification.
- Added Gemini Live WebSocket mode for models that advertise bidirectional generation.
- Added streaming model responses for API-backed planning and updated Trident to 3.1.0.

## 1.0.2 — 2026-12-24 / Trident 3.0.3

- Published the long-horizon autonomous goal runtime with durable task graphs, rolling task memory and restart recovery.
- Kept default goal execution unlimited by elapsed time and decision count; caller-supplied limits remain optional.
- Added independently audited completion, evidence-backed requirement/item tracking and deterministic Trident handoff.
- Added a goal-scoped native CPU wake-lock lease with automatic release and expiry.
- Removed the build-time shared-token constant from the APK. Each installation now provisions a unique token into Android app-private storage through a shell-permission-protected bootstrap receiver.
- Kept OAuth credentials, signing keys, passphrases, device pairing state and task journals outside the public source and APK.
- Added the Trident 3.0.3 Android release and refreshed public setup instructions.

## 1.0.1 — Previous source release

- Accessibility-first phone control, GPT-6-Luna reasoning and autonomous goal management.
- Trident native observation/action bridge and Termux service integration.
