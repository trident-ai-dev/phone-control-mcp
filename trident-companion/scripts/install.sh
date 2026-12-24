#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT_ROOT="$(cd "$ROOT/.." && pwd)"
APK="$*"
if [[ -z "$APK" ]]; then
  APK="$(find "$ROOT/dist" -maxdepth 1 -type f -name 'TridentAdbSmart-*.apk' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2-)"
  if [[ -z "$APK" ]]; then
    APK="$(find "$PROJECT_ROOT/releases" -maxdepth 1 -type f -name 'TridentAdbSmart-*.apk' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2-)"
  fi
fi
[[ -n "$APK" && -f "$APK" ]] || { echo "No Trident APK found. Pass an APK path or build it with scripts/build.sh." >&2; exit 2; }

TOKEN_FILE="$HOME/.config/trident-adb-smart/control-token"
mkdir -p "$(dirname "$TOKEN_FILE")"
umask 077
if [[ ! -s "$TOKEN_FILE" ]]; then
  python3 -c 'import secrets; print(secrets.token_urlsafe(48))' > "$TOKEN_FILE"
fi
CONTROL_TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
[[ "$CONTROL_TOKEN" =~ ^[A-Za-z0-9_-]{32,128}$ ]] || { echo "Invalid local Trident control token." >&2; exit 2; }
chmod 600 "$TOKEN_FILE"
mkdir -p "$HOME/.local/bin" "$HOME/bin" "$PREFIX/var/service/trident-adb-control" "$PREFIX/var/service/phone-control-goal-agent"
install -m 700 "$ROOT/termux/adb-smart" "$HOME/.local/bin/adb-smart"
install -m 700 "$ROOT/termux/trident-adb-reconnect" "$HOME/.local/bin/trident-adb-reconnect"
install -m 600 "$ROOT/termux/trident-adb-control-server.js" "$HOME/.local/bin/trident-adb-control-server.js"
cat > "$HOME/bin/adb" <<'WRAPPER'
#!/usr/bin/env sh
exec "$HOME/.local/bin/adb-smart" "$@"
WRAPPER
chmod 700 "$HOME/bin/adb"
install -m 700 "$ROOT/termux/services/trident-adb-control/run" "$PREFIX/var/service/trident-adb-control/run"
install -m 700 "$ROOT/termux/services/phone-control-goal-agent/run" "$PREFIX/var/service/phone-control-goal-agent/run"
if command -v sv >/dev/null 2>&1; then
  # runit keeps an already-up process alive when only its run script is replaced.
  # Stop the old listener before removing its down flag to launch the new script.
  sv down trident-adb-control >/dev/null 2>&1 || true
  sv up trident-adb-control >/dev/null 2>&1 || true
  GOAL_SERVICE="$PREFIX/var/service/phone-control-goal-agent"
  for attempt in $(seq 1 60); do
    [[ -p "$GOAL_SERVICE/supervise/ok" ]] && break
    sleep 0.2
  done
  [[ -p "$GOAL_SERVICE/supervise/ok" ]] || {
    echo "Termux service supervisor did not attach to phone-control-goal-agent." >&2
    exit 2
  }
  sv down phone-control-goal-agent >/dev/null 2>&1 || true
  sv up phone-control-goal-agent >/dev/null 2>&1
else
  nohup node "$HOME/.local/bin/trident-adb-control-server.js" >/dev/null 2>&1 &
  nohup node "$ROOT/../src/runtime/goal-daemon.mjs" >/dev/null 2>&1 &
fi
sleep 0.4
if command -v sv >/dev/null 2>&1; then
  sv status trident-adb-control || true
  sv status phone-control-goal-agent || true
fi
printf 'Termux reconnect listener and persistent Phone Control goal service configured.\n'
printf 'Installing %s over the existing Trident package.\n' "$APK"
"$HOME/bin/adb" install -r "$APK"
"$HOME/bin/adb" shell am force-stop dev.trident.adbsmart >/dev/null 2>&1 || true
BOOTSTRAP_OUTPUT="$("$HOME/bin/adb" shell am broadcast \
  -n dev.trident.adbsmart/.ControlTokenReceiver \
  -a dev.trident.adbsmart.SET_CONTROL_TOKEN \
  --es control_token "$CONTROL_TOKEN" 2>&1)" || {
    printf '%s\n' "$BOOTSTRAP_OUTPUT" >&2
    echo "Could not pair Trident with the per-install Termux token." >&2
    exit 2
  }
if printf '%s' "$BOOTSTRAP_OUTPUT" | grep -Eqi 'Permission Denial|SecurityException|Error:'; then
  printf '%s\n' "$BOOTSTRAP_OUTPUT" >&2
  echo "Trident token bootstrap was rejected. Ensure ADB shell is connected and retry." >&2
  exit 2
fi
printf '%s\n' "$BOOTSTRAP_OUTPUT" | tail -1
"$HOME/bin/adb" shell am start -n dev.trident.adbsmart/.MainActivity >/dev/null
printf 'Install and per-device pairing complete. Verify with: bash scripts/doctor.sh\n'
