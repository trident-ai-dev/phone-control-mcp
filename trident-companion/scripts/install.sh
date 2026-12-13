#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APK="${1:-}"
if [[ -z "$APK" ]]; then
  APK="$(find "$ROOT/dist" -maxdepth 1 -type f -name 'TridentAdbSmart-*.apk' -printf '%T@ %p\n' | sort -nr | head -1 | cut -d' ' -f2-)"
fi
[[ -n "$APK" && -f "$APK" ]] || { echo "No APK found. Run scripts/build.sh first." >&2; exit 2; }

mkdir -p "$HOME/.local/bin" "$HOME/bin" "$HOME/.config/trident-adb-smart"
cp "$ROOT/termux/adb-smart" "$HOME/.local/bin/adb-smart"
cp "$ROOT/termux/trident-adb-reconnect" "$HOME/.local/bin/trident-adb-reconnect"
cp "$ROOT/termux/trident-adb-control-server.js" "$HOME/.local/bin/trident-adb-control-server.js"
chmod 700 "$HOME/.local/bin/adb-smart" "$HOME/.local/bin/trident-adb-reconnect"
chmod 600 "$HOME/.local/bin/trident-adb-control-server.js" 2>/dev/null || true
if [[ -x "$PREFIX/bin/adb" ]]; then ln -sf "$PREFIX/bin/adb" "$HOME/bin/adb"; fi
if command -v sv-enable >/dev/null 2>&1; then
  mkdir -p "$PREFIX/var/service/trident-adb-control"
  cp "$ROOT/termux/services/trident-adb-control/run" "$PREFIX/var/service/trident-adb-control/run"
  chmod 700 "$PREFIX/var/service/trident-adb-control/run"
  sv-enable trident-adb-control >/dev/null 2>&1 || true
  sv up trident-adb-control >/dev/null 2>&1 || true
else
  echo "Optional: pkg install termux-services, then enable the trident-adb-control service."
fi

echo "Installing $APK over the existing Trident package."
"$HOME/bin/adb" install -r "$APK"

# Package replacement receiver also restarts the service. These commands provide
# an immediate foreground launch when the installer is running in the foreground.
am start -n dev.trident.adbsmart/.MainActivity >/dev/null 2>&1 || true
am startservice -n dev.trident.adbsmart/.LinkService >/dev/null 2>&1 || true

echo "Install requested. Verify with: scripts/doctor.sh"
