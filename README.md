# Phone Control MCP

**Accessibility-first Android control from Termux, exposed as an MCP server.**

Phone Control MCP gives an MCP-capable assistant a controlled interface to observe an Android phone, perform one explicitly selected UI action at a time, and observe the result. The companion Android app, **Trident**, provides the native Accessibility bridge and local PhoneMind learning component.

> This project is designed for Android + Termux. It does not provide a cloud relay or remote Internet control. The Trident bridge listens on loopback only.

## What is included

- `src/` — Node.js MCP server, ADB fallback, Trident bridge, bounded transition memory and provider-neutral optional vision client.
- `trident-companion/` — complete Trident Android source, icons, Termux helper scripts and build/install/diagnostic scripts.
- `tests/` — automated Node.js tests.
- `docs/` — installation, security, architecture and troubleshooting guides.

## Quick start

1. Install Termux from a trusted distribution source and open it.
2. Clone this repository and run `bash scripts/setup-termux.sh`.
3. Run `npm test` and `npm run doctor`.
4. Build the Trident companion after installing Android SDK Platform 36 and Build Tools 35.0.0: `cd trident-companion && scripts/build.sh`. The build creates an installation-specific local token and a signing key in `$HOME/.config/trident-adb-smart/`; neither is stored in this repository.
5. Pair ADB with the phone through Android Developer options if needed, then run `scripts/install.sh` from the `trident-companion/` directory.
6. Enable Trident's Accessibility service in Android Settings, open Trident, and run `scripts/doctor.sh`.
7. Register `src/mcp/server.mjs` as a stdio MCP server in your MCP host.

Read **[docs/INSTALLATION.md](docs/INSTALLATION.md)** for the complete step-by-step guide and exact configuration examples.

## How it works

The assistant owns the task and chooses each next action. The MCP server does not turn a natural-language goal into an autonomous background action loop. The safe interaction pattern is: obtain a fresh Accessibility snapshot, select one action, execute that one action, then obtain and inspect a new snapshot.

Trident Accessibility is the primary observation/control path. ADB and UIAutomator are fallback paths. `phone_visual_understanding` is optional interpretation only: it does not select or execute actions.

## Core MCP tools

| Tool | Purpose |
|---|---|
| `phone_health` | Read-only status of ADB, Trident, Accessibility and optional vision configuration. |
| `phone_accessibility_snapshot` | Get the current screen's visible/interactive Accessibility nodes and their paths. |
| `phone_ui_action` | Execute exactly one validated UI action. |
| `phone_ui_action_and_observe` | Execute one caller-selected action and return the verified next screen. |
| `phone_snapshot` | Capture an in-memory screenshot plus Accessibility data. |
| `phone_visual_understanding` | Optional configurable vision-model interpretation; observation only. |
| `phone_learning_*` | Explicitly capture, review and correct task-level transitions for local PhoneMind learning. |

## Bring your own vision provider (optional)

Phone Control MCP uses an OpenAI-compatible Chat Completions API for image understanding. NVIDIA NIM + Nemotron 3.5 Super VL 120B-A12B remains the default, but users can select another provider, model, endpoint and API credential without changing source code. Compatible gateways and local servers can also be used when they accept `messages` with an `image_url` data URL and return `choices[0].message.content`.

Configure these environment variables in the MCP host's protected environment or secret manager:

```sh
PHONE_CONTROL_VISION_PROVIDER="Your provider name"
PHONE_CONTROL_VISION_API_URL="https://provider.example/v1/chat/completions"
PHONE_CONTROL_VISION_MODEL="your-vision-model-id"
PHONE_CONTROL_VISION_API_KEY="your-own-api-key"
PHONE_CONTROL_VISION_AUTH_HEADER="authorization"
PHONE_CONTROL_VISION_AUTH_SCHEME="Bearer"
```

For local endpoints that do not require authentication, set `PHONE_CONTROL_VISION_AUTH_MODE=none`. For providers that use a different key header, set `PHONE_CONTROL_VISION_AUTH_HEADER` (for example `x-api-key`) and leave `PHONE_CONTROL_VISION_AUTH_SCHEME` empty when the provider expects the raw key. `PHONE_CONTROL_VISION_STREAM=false` disables streaming. `PHONE_CONTROL_VISION_EXTRA_HEADERS_JSON` and `PHONE_CONTROL_VISION_EXTRA_BODY_JSON` add provider-specific options. See **[docs/VISION_PROVIDERS.md](docs/VISION_PROVIDERS.md)** for examples and supported settings.

Do not put real keys in this repository, public MCP configs, screenshots or issue reports. The legacy `NVIDIA_API_KEY` variable continues to work with the default NVIDIA endpoint. `phone_vision_status` reports the chosen provider/model and whether credentials are configured, but never returns credential values. Visual analysis sends the current screenshot to that configured provider; Accessibility-only control does not need a vision API.

## Privacy and security

- No API keys, signing keys, device pairing keys, private configuration files or local runtime data are included.
- Trident's control token and Android signing key are generated locally at build time and stored outside the repository.
- The Trident bridge binds to `127.0.0.1:18765`; do not expose it on a LAN or public interface.
- Accessibility permission is powerful: it can read screen content and perform UI actions. Review the permissions and source before installation.
- Android special permissions are user-controlled. Trident cannot silently grant Accessibility, notification access or other special access.

See [SECURITY.md](SECURITY.md), [docs/PRIVACY.md](docs/PRIVACY.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Compatibility

- Android 10 / API 29 or later (Trident minimum).
- Termux on the Android device.
- Node.js 20 or later.
- Android SDK Platform 36 and Build Tools 35.0.0 to compile Trident.
- ADB is recommended for installation, initial pairing and fallback; Trident Accessibility is the primary runtime path.

## Development

```sh
npm test
npm run build:vision   # optional native PNG/JPEG preprocessor
npm run doctor
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
