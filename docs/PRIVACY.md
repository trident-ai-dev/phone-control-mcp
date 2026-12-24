# Privacy notes

- Trident and the MCP control path do not save screenshots, UI trees, visible text, action histories or learned models to files. There is no local learning system or training process.
- Trident Accessibility can read the visible interface and perform selected UI actions after the user enables it. Use the permission only if you trust the app and understand this access.
- Screen trees are generated on demand and discarded after the caller handles them. The small screen fingerprint used to detect stale actions is computed for that call and not retained.
- Native screenshot data is processed in memory. Trident zeroes the JPEG buffer after the HTTP response is written; the MCP client zeroes the screenshot bytes after the callback completes, including failures.
- `phone_visual_understanding` explicitly sends the in-memory image to the selected OpenAI Codex model. The image is sent only during this explicit tool call and is subject to OpenAI's applicable service data controls. Avoid calling it on banking, password, private-message or other sensitive screens unless you accept that disclosure.
- The NotificationListenerService can read active notification titles and text after the user enables it in Android Settings. Trident keeps only the current active set in memory and drops removed notifications; it does not save notification history.
- All files access is an Android special permission that allows access to shared device storage after the user enables it in Settings.
- The only persistent Trident helper secret is a random per-install loopback control token at $HOME/.config/trident-adb-smart/control-token; Trident stores its matching copy in Android app-private SharedPreferences. The token is provisioned by a receiver protected by android.permission.DUMP and is not compiled into the public APK. Android Wireless debugging pairing keys are separate OS-managed ADB credentials.
- The bridge is bound to loopback (`127.0.0.1`), not Wi-Fi/LAN. Keep it that way.
- Codex OAuth credentials are stored in the local MCP configuration directory and are not returned by status tools. Never commit the local OAuth files or populated .env files.
- Android permissions, Accessibility activation and Wireless debugging pairing are controlled by Android system settings. The project does not bypass pairing confirmation or OS permission boundaries.
