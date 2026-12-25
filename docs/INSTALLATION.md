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

You can use the published [Trident 3.0.3 APK](../releases/TridentAdbSmart-3.0.3.apk), or build it yourself:

~~~sh
cd ~/phone-control-mcp/trident-companion
scripts/build.sh
~~~

The build script creates or reuses only the Android signing identity outside the Git checkout:

- $HOME/.config/trident-adb-smart/release.jks
- $HOME/.config/trident-adb-smart/release.pass

Back up the signing keystore and passphrase securely. Never commit or share them. The APK is written to trident-companion/dist/TridentAdbSmart-VERSION.apk. The build does not embed a Termux control token, API key, or ChatGPT OAuth credential.

## 5. Pair ADB and install

On the phone, enable **Developer options → Wireless debugging**. Open its Pair device with pairing code panel. In Termux run `adb pair HOST:PAIR_PORT`, enter the displayed pairing code, then run `adb connect HOST:CONNECT_PORT` using the separate address/port shown on the Wireless debugging main page. The port can change.

Check the connection:

```sh
adb devices -l
```

Then install the app and its Termux helpers. With the published APK:

~~~sh
cd ~/phone-control-mcp
bash trident-companion/scripts/install.sh releases/TridentAdbSmart-3.0.3.apk
~~~

Or, after a local build, run bash scripts/install.sh from trident-companion/. The installer creates a random per-device token at $HOME/.config/trident-adb-smart/control-token, installs the Termux service scripts, and sends that token to Trident through the explicit receiver protected by Android's android.permission.DUMP permission. Trident stores it in app-private SharedPreferences. The shared token is therefore not part of the distributed APK.

If the installer cannot connect, keep Wireless debugging enabled, re-check the current connect port and repeat `adb connect`. You can also install the generated APK through Android's package installer after copying it to a user-visible folder.

## 6. Grant and enable Android permissions

1. Open Trident and follow its permission dashboard.
2. Enable Trident under **Settings → Accessibility**. This is required for the primary control path.
3. Grant notification permission so Android can show the foreground-service notification.
4. Open Trident's **All files access** entry to grant Android's shared-storage access, if you need Trident to open files across shared storage.
5. Open **Notification listener** to enable Trident in Android's notification-access settings. This enables the `phone_notifications` MCP tool to read currently active notifications.
6. Optional: exempt Trident from battery optimization if the OEM aggressively stops its background service.
7. To enable Trident to switch Wireless debugging, grant `WRITE_SECURE_SETTINGS` after ADB pairing:

   ```sh
   adb shell pm grant dev.trident.adbsmart android.permission.WRITE_SECURE_SETTINGS
   ```

   This grant is optional for ordinary Accessibility control. Android's system pairing confirmation is still required once for an ADB host key.

All files access and Notification listener are separate Android special-access controls shown in the Trident dashboard. They are optional for basic UI control; Notification listener is required for `phone_notifications`. Trident does not request Device Admin, camera, Bluetooth, accounts or usage-statistics access.

## 7. Verify Trident

Open the Trident app once so Android starts its foreground service. In Termux run:

```sh
cd ~/phone-control-mcp/trident-companion
scripts/doctor.sh
```

The local bridge should answer at `http://127.0.0.1:18765/status`; the Termux reconnect listener answers at `http://127.0.0.1:18766/health`. The reconnect service must be started by `sv up trident-adb-control` and the app/Termux token files must match. Both endpoints must remain loopback-only.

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

## 10. Connect OpenAI ChatGPT for screen understanding

Screenshot understanding uses the Codex-compatible ChatGPT-account OAuth flow implemented directly in Node.js. No OpenAI Platform API key, Codex CLI or model download is required.

After restarting the MCP server, call these MCP tools in order:

1. `phone_chatgpt_connect` — opens Chrome and starts the local OAuth callback.
2. Complete the Codex sign-in in Chrome and approve the requested OAuth permissions.
3. `phone_chatgpt_status` — confirm `codexEnabled: true`.
4. `phone_chatgpt_models` — list models available to your ChatGPT account.
5. `phone_visual_understanding` — test screenshot interpretation on a non-sensitive screen.

Codex OAuth uses the loopback callback `http://localhost:1455/auth/callback` and falls back to port 1457 when 1455 is occupied. The client advertises Codex compatibility version 0.179.0 by default; this does not install the CLI.

To select a particular model, set `PHONE_CONTROL_OPENAI_MODEL` to a model slug returned by `phone_chatgpt_models`, then restart the MCP process. If the selected model does not support image input, choose another vision-capable model from the list.

The optional native PNG/JPEG preprocessor remains independent of the inference provider. The MCP sends screenshot pixels only when `phone_visual_understanding` is called. The ordinary Accessibility tree and phone-control tools continue to work without visual interpretation. See [VISION_PROVIDERS.md](VISION_PROVIDERS.md) for the OAuth and model-selection details.

## Safe first test

Call `phone_health`, then `phone_accessibility_status`, then `phone_accessibility_snapshot`. Confirm the displayed screen before requesting a low-risk action such as opening Android Settings. After every action, fetch a fresh snapshot. Do not pass a stale Accessibility path to another action.
