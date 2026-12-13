# Trident Android companion

Trident is the Android companion for Phone Control MCP. It provides the native Accessibility bridge, in-memory screenshot endpoint, foreground service and local PhoneMind component.

- Package: `dev.trident.adbsmart`
- Version: `2.3.11` (versionCode 40)
- Minimum Android: API 29
- Target/compile SDK: API 36
- Build Tools: 35.0.0

## Build

Install Java 21 and Android SDK Platform 36 / Build Tools 35.0.0. Then run from this directory:

```sh
scripts/build.sh
```

The first build creates a random local control token and an Android signing key under `$HOME/.config/trident-adb-smart/`. Generated Java token configuration exists only under `.build/`. Keep `control-token`, `release.jks` and `release.pass` private and back up the signing key securely. The build output is placed in `dist/`, which is intentionally ignored by Git.

## Install and diagnose

After pairing ADB with Android Wireless debugging, run:

```sh
scripts/install.sh
scripts/doctor.sh
```

The installer deploys Termux reconnect helpers and the optional `termux-services` control service, then installs the APK. Enable Trident's Accessibility service manually in Android Settings. To allow Trident to toggle Wireless debugging, grant `WRITE_SECURE_SETTINGS` from an already paired ADB shell:

```sh
adb shell pm grant dev.trident.adbsmart android.permission.WRITE_SECURE_SETTINGS
```

This grant is optional for normal Accessibility control. Device Admin is optional and requests force-lock only. Android pairing and special-access prompts remain user-controlled.

## Local API

The bridge listens on `127.0.0.1:18765` only. Important endpoints include `/status`, `/endpoint`, `/accessibility/tree`, `/accessibility/tree/fast`, `/accessibility/action`, `/phonemind/status` and `/phonemind/learning/*`. Do not change the bind host to `0.0.0.0`.

See the main repository's `docs/INSTALLATION.md`, `docs/PRIVACY.md` and `docs/ARCHITECTURE.md`.
