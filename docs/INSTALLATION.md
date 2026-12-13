# Installation guide (Android + Termux)

This is a phone-side setup. The MCP process and Trident companion run on the Android device; an MCP-capable assistant connects to the Node process over stdio.

## 1. Install Termux and packages

Install Termux from its official F-Droid or GitHub distribution. Do not mix Termux and add-ons installed from different signing sources. Open Termux and run:

```sh
git clone https://github.com/OWNER/phone-control-mcp.git
cd phone-control-mcp
bash scripts/setup-termux.sh
```

The setup helper installs Node.js, ADB, Git, compiler libraries, Python, Java 21 and Termux services. If your Termux mirror has no `nodejs-lts` package, install the available `nodejs` package and confirm `node --version` is at least 20.

## 2. Verify the MCP project

```sh
cd ~/phone-control-mcp
npm test
npm run doctor
```

`doctor` may report that Trident is not yet installed or connected. That is expected before the companion setup.

## 3. Install Android SDK build tools

Trident's Android source is built directly with Android SDK tools (no Gradle wrapper is required). Install Android command-line tools and configure:

- Android SDK root: `$HOME/.android-sdk` (or set `ANDROID_SDK_ROOT`).
- Platform: `android-36`.
- Build Tools: `35.0.0`.
- Java: 21.

Use Google's official Android command-line tools and SDK Manager documentation: https://developer.android.com/tools/sdkmanager. Accept the SDK licences, then install `platforms;android-36` and `build-tools;35.0.0`.

## 4. Build Trident locally

```sh
cd ~/phone-control-mcp/trident-companion
scripts/build.sh
```

On first build, the script creates two device-local files outside the Git checkout:

- `$HOME/.config/trident-adb-smart/control-token` — random shared token used only between Trident and its loopback Termux helper.
- `$HOME/.config/trident-adb-smart/release.jks` and `release.pass` — your Android signing identity and passphrase.

Back up the signing keystore and its passphrase securely. Never commit or share them. The APK is written to `trident-companion/dist/TridentAdbSmart-VERSION.apk`. Each person's build creates their own token and signing identity.

## 5. Pair ADB and install

On the phone, enable **Developer options → Wireless debugging**. Open its Pair device with pairing code panel. In Termux run `adb pair HOST:PAIR_PORT`, enter the displayed pairing code, then run `adb connect HOST:CONNECT_PORT` using the separate address/port shown on the Wireless debugging main page. The port can change.

Check the connection:

```sh
adb devices -l
```

Then install the app and its Termux helpers:

```sh
cd ~/phone-control-mcp/trident-companion
scripts/install.sh
```

If the installer cannot connect, keep Wireless debugging enabled, re-check the current connect port and repeat `adb connect`. You can also install the generated APK through Android's package installer after copying it to a user-visible folder.

## 6. Grant and enable Android permissions

1. Open Trident and follow its permission dashboard.
2. Enable Trident under **Settings → Accessibility**. This is required for the primary control path.
3. Optional: enable Notification access only if you need its connection/status integration. The current app tracks listener connection state and event counts, not notification contents.
4. Optional: grant exact alarms, battery exemption or other access only when you need the corresponding feature.
5. To enable Trident's Wireless Debugging toggle, grant `WRITE_SECURE_SETTINGS` after ADB pairing:

   ```sh
   adb shell pm grant dev.trident.adbsmart android.permission.WRITE_SECURE_SETTINGS
   ```

   This grant is optional for ordinary Accessibility control. Android's system pairing confirmation is still required once for an ADB host key.

Device Admin is optional and requests force-lock only; it does not request password reset or device wipe. Review every Android system permission prompt before accepting it.

## 7. Verify Trident

Open the Trident app once so Android starts its foreground service. In Termux run:

```sh
cd ~/phone-control-mcp/trident-companion
scripts/doctor.sh
```

The local bridge should answer at `http://127.0.0.1:18765/status`. If the service helper is not active, install/enable `termux-services` and restart Termux. The bridge must remain loopback-only.

## 8. Connect the MCP server to your assistant

The MCP server is a stdio process. Configure your MCP host with the absolute path to `src/mcp/server.mjs`. Generic JSON example (adapt the outer key/format to the MCP host):

```json
{
  "mcpServers": {
    "phone-control": {
      "command": "node",
      "args": ["/data/data/com.termux/files/home/phone-control-mcp/src/mcp/server.mjs"],
      "env": {
        "PHONE_CONTROL_TRIDENT_URL": "http://127.0.0.1:18765",
        "PHONE_CONTROL_ADB": "/data/data/com.termux/files/home/bin/adb"
      }
    }
  }
}
```

Replace the paths with your actual Termux home. Do not place API keys in this MCP config unless the host provides a protected secret store. Basic Accessibility control works without a vision API credential.

## 9. Optional native vision build

```sh
cd ~/phone-control-mcp
npm run build:vision
```

If the native preprocessor is not built, image preprocessing can use the FFmpeg fallback when available.

## 10. Optional vision model and API provider

Screenshot understanding is optional. The project defaults to NVIDIA NIM + `nvidia/nemotron-3.5-super-vl-120b-a12b`, but users may use any provider that supports the OpenAI-compatible Chat Completions request format with image input.

Add the following values to the MCP host's protected environment or secret manager, then restart the MCP process:

```text
PHONE_CONTROL_VISION_PROVIDER=Your provider name
PHONE_CONTROL_VISION_API_URL=https://provider.example/v1/chat/completions
PHONE_CONTROL_VISION_MODEL=your-vision-model-id
PHONE_CONTROL_VISION_API_KEY=your-own-key
PHONE_CONTROL_VISION_AUTH_HEADER=authorization
PHONE_CONTROL_VISION_AUTH_SCHEME=Bearer
```

For NVIDIA NIM, the endpoint and model above are already the defaults; supply `PHONE_CONTROL_VISION_API_KEY`. The older `NVIDIA_API_KEY` variable is still accepted when the default NVIDIA endpoint is selected.

For a local OpenAI-compatible server without API-key authentication, set `PHONE_CONTROL_VISION_AUTH_MODE=none` and use its reachable `/v1/chat/completions` URL. For an API using a custom key header, set `PHONE_CONTROL_VISION_AUTH_HEADER=x-api-key` and `PHONE_CONTROL_VISION_AUTH_SCHEME` to an empty value when the provider expects the raw key.

Optional settings include `PHONE_CONTROL_VISION_STREAM=false`, `PHONE_CONTROL_VISION_TIMEOUT_MS`, `PHONE_CONTROL_VISION_EXTRA_HEADERS_JSON` and `PHONE_CONTROL_VISION_EXTRA_BODY_JSON`. Provider-specific examples, secret-file formats and compatibility notes are in [VISION_PROVIDERS.md](VISION_PROVIDERS.md). Never commit populated `.env` files or real keys. The selected provider receives the screenshot only when `phone_visual_understanding` is called; Accessibility-only phone control works without a vision API.

## Safe first test

Call `phone_health`, then `phone_accessibility_status`, then `phone_accessibility_snapshot`. Confirm the displayed screen before requesting a low-risk action such as opening Android Settings. After every action, fetch a fresh snapshot. Do not pass a stale Accessibility path to another action.
