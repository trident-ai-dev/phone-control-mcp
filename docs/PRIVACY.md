# Privacy notes

- This repository contains source and documentation only. Device logs, screenshots, local benchmark outputs, PhoneMind checkpoints, ADB pairing keys and signing keys are excluded.
- Trident's Android AccessibilityService can read visible UI text and interact with controls after the user enables it. Install only if you trust the code and understand this permission.
- The Trident HTTP bridge is bound to loopback (`127.0.0.1`), not Wi-Fi/LAN. Keep it that way.
- The reconnect helper uses a random per-install token shared by a generated Android class and a Termux-local token file. Keep the file under `$HOME/.config/trident-adb-smart/` private.
- PhoneMind training examples and model state remain in Android app-private storage unless the user intentionally exports them.
- Normal Accessibility snapshots and UI actions do not require a cloud AI key.
- `phone_visual_understanding` sends an in-memory screenshot to the configured vision provider. Depending on the selected endpoint, the image may leave the device and be processed by a third party. Avoid calling it on banking, password, private-message or other sensitive screens unless you accept that disclosure.
- Prefer the MCP host's secret manager for `PHONE_CONTROL_VISION_API_KEY`. Never paste a real key into a command that saves shell history. A local protected environment file is also acceptable when excluded by `.gitignore`.
- The default `NVIDIA_API_KEY` fallback is used only with the default NVIDIA endpoint. For other providers, use `PHONE_CONTROL_VISION_API_KEY` or an explicitly configured secret file.
- Android permissions are granted by the phone owner in system settings. This project does not bypass Android's own pairing confirmation or platform restrictions.
