#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "=== TRIDENT LOCAL BRIDGE ==="
if command -v curl >/dev/null 2>&1; then
  curl -fsS --max-time 2 http://127.0.0.1:18765/status || {
    echo
    echo "Local bridge unavailable. Open Trident once so Android can start its foreground service."
    exit 2
  }
  echo
fi

echo "=== ADB TRANSPORT ==="
"$HOME/bin/adb" devices -l

echo "=== PACKAGE VERSION ==="
"$HOME/bin/adb" shell dumpsys package dev.trident.adbsmart | grep -E 'versionCode=|versionName=|targetSdk=' | head -5

echo "=== FOREGROUND SERVICE ==="
"$HOME/bin/adb" shell dumpsys activity services dev.trident.adbsmart | grep -E 'ServiceRecord|isForeground|foregroundId|startRequested' | head -20 || true


echo "=== INSTALLED APP METADATA ==="
"$HOME/bin/adb" shell dumpsys package dev.trident.adbsmart | grep -E 'versionCode=|versionName=|targetSdk=' | head -8
echo "=== ADMIN DECLARATION ==="
cat "$ROOT/app/src/main/res/xml/device_admin.xml"
echo "=== SOURCE THEME ==="
grep -E 'TridentTheme|targetSdkVersion' "$ROOT/app/src/main/AndroidManifest.xml"
