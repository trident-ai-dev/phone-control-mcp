# Phone Control MCP 1.2.0 + Trident Android 3.2.0

Phone Control MCP (PCM) is an Android/Termux MCP server for controlling a real Android device. Trident is its native Android companion. Together they provide Accessibility-first screen observation and actions, plus continuous natural-language goals planned and independently verified by the selected vision provider.

<h2 align="center">🚀 FREE ALTERNATIVE OF SKYDIVE BY OPENAI 🚀</h2>

<p align="center"><b>Phone Control MCP is a free, open-source alternative to the SkyDive agent by OpenAI for autonomous Android phone control.</b><br>
<b>Same goal: control a real Android phone with an AI agent. No paid product needed. Free forever.</b></p>

It is an independent project and is not affiliated with or endorsed by OpenAI.

## Download Trident

**[Download the latest Trident APK (3.2.0)](https://github.com/trident-ai-dev/phone-control-mcp/releases/download/v1.2.0/TridentAdbSmart-3.2.0.apk)**. It is also stored in the repository at [releases/TridentAdbSmart-3.2.0.apk](releases/TridentAdbSmart-3.2.0.apk). The APK includes the 3.1.0 setup UI plus the 3.2.0 speed and bug fixes. If an older Trident build is installed with a different signing key, uninstall it first.

All releases are listed on the [GitHub Releases page](https://github.com/trident-ai-dev/phone-control-mcp/releases).

The APK is a public, token-free distribution build. It does not contain your ChatGPT OAuth session, API keys, Termux control token, or Android signing private key. The installer generates a unique control token for each device and stores it separately in Termux and Trident's private app preferences.

## What it does

- Runs the MCP server and continuous goal agent in Termux on the Android phone.
- Uses Trident Accessibility for live screen structure, in-memory screenshots and UI actions; ADB is the compatibility fallback.
- Maintains one continuous task across apps, screens and long operations, including daemon restarts.
- Stores a text-only task checkpoint with the original goal, task graph, completed requirements, verified items, rolling memory and pending action. Screenshots are not written to the task journal.
- Uses a separate completion audit and evidence ledger; a successful tap or planner claim alone does not mark a goal complete.
- Uses a leased partial CPU wake lock during active goals and releases it at a terminal state.
- Uses ChatGPT/Codex sign-in or an API key from Google Gemini and OpenAI-compatible providers for screen understanding and planning.
- Discovers and selects vision models; Gemini models that advertise bidirectional generation can use Gemini Live WebSocket mode.

## Requirements

- Android 10 (API 29) or later; Android 11+ is recommended for native Accessibility screenshots.
- Termux from the official F-Droid or GitHub distribution. Keep Termux and its add-ons from the same signing source.
- Node.js 20+, Git, Android platform-tools/ADB, Python and Termux services.
- Wireless debugging paired with Termux for the Trident installation and ADB fallback.
- An MCP-capable assistant/host. Codex uses an eligible ChatGPT account sign-in; API-backed providers use their own key and model.

## Install on Android

1. Install and open Termux. Clone this repository:

   ~~~sh
   git clone https://github.com/trident-ai-dev/phone-control-mcp.git
   cd phone-control-mcp
   bash scripts/setup-termux.sh
   ~~~

2. Pair Termux with Android Wireless debugging. In Developer options, open **Wireless debugging → Pair device with pairing code** and follow the on-screen host/port and pairing code instructions:

   ~~~sh
   adb pair HOST:PAIR_PORT
   adb connect HOST:CONNECT_PORT
   adb devices -l
   ~~~

   Use the pairing port and connect port shown by Android; they may be different and can change.

3. Install the downloaded APK and Termux bridge helpers:

   ~~~sh
   bash trident-companion/scripts/install.sh releases/TridentAdbSmart-3.2.0.apk
   ~~~

   The installer creates a random per-device token at ~/.config/trident-adb-smart/control-token, installs the Termux services, provisions the token into Trident through an Android shell-only receiver, and starts the app. The token is not compiled into the distributed APK.

4. Open Trident and enable its Accessibility service in Android Settings. Grant notification access only if you need the phone_notifications tool. All-files access is optional and is not required for ordinary UI control.

5. Verify the installation:

   ~~~sh
   bash trident-companion/scripts/doctor.sh
   npm test
   npm run doctor
   ~~~

6. Start the MCP server with node src/mcp/server.mjs and register that command as a stdio MCP server in your assistant/host.

7. In Trident, choose **Configure vision model** and either sign in with Codex or paste a provider API key, fetch models, and select one. For Gemini models marked Live-supported, choose between fast streaming and Gemini Live realtime mode. Alternatively, use the existing MCP phone_chatgpt_connect flow.

## Building Trident from source

The APK can also be rebuilt on the device. Install Android SDK command-line tools and accept their licences, then install platform 36 and Build Tools 35.0.0. Set ANDROID_SDK_ROOT if your SDK is not at ~/.android-sdk.

~~~sh
cd trident-companion
bash scripts/build.sh
bash scripts/install.sh dist/TridentAdbSmart-3.2.0.apk
~~~

The release-signing keystore and passphrase are created in ~/.config/trident-adb-smart/, outside this repository. Keep them private and backed up. The per-device control token is created by the installer, not the build script.

## Vision provider setup

Provider configuration is managed by PCM's authenticated loopback goal API. Gemini uses Google's model catalogue and OpenAI-compatible Chat Completions endpoint for standard streaming; Live-supported Gemini models can instead use Google's bidirectional Live WebSocket API. Other providers can be configured by entering their OpenAI-compatible base URL. Provider model catalogues do not always report image capability consistently, so review fetched model names against the provider's current documentation.

## Continuous goals

Start one goal with phone_goal_start, monitor it with phone_goal_status, and stop it with phone_goal_cancel. The default maxSteps=0 and maxDurationMs=0 values mean no automatic decision-count or elapsed-time limit. A goal ends when its outcome is verified, it reaches a genuine blocker requiring user input, the user cancels it, or an unrecoverable runtime error occurs. Optional caller-supplied limits remain available.

The task graph can hold up to 256 requirements, 500 ordered steps and 1,000 distinct items. The rolling memory and durable text-only journal preserve context and verified progress across daemon restarts. This is not a promise that every third-party app can be automated: captchas, authentication challenges, app failures, network outages and non-accessible custom screens can still require user intervention.

## Privacy and security

- Never commit .env, OAuth credentials, signing keystores, passphrases, local control tokens, wireless-debugging keys, task journals or screenshots.
- The public APK contains no per-device control token. The installer creates a unique token and stores it separately in Termux and Android app-private preferences. Only the Android shell-level bootstrap receiver can provision it.
- The ChatGPT OAuth session is stored under ~/.config/phone-control-mcp/, outside the checkout.
- The signing identity is stored under ~/.config/trident-adb-smart/, outside the checkout.
- Screenshots are handled in memory and zeroed after use; the task journal is text-only. Vision requests send the selected screenshot to the configured provider.
- The local Trident and Termux bridge endpoints bind to loopback, not Wi-Fi/LAN.

Read docs/INSTALLATION.md, docs/ARCHITECTURE.md, docs/GOAL_AGENT_ARCHITECTURE.md, docs/PRIVACY.md, and SECURITY.md before using the project.

## Tests

~~~sh
npm test
npm run doctor
~~~

The test suite includes long-running goal continuity, task-graph merging, counted-item evidence, memory checkpoint/recovery, model OAuth handling, Accessibility/ADB paths and screenshot-buffer disposal.
