# Changelog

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
