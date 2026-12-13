#!/usr/bin/env bash
set -euo pipefail
if ! command -v pkg >/dev/null 2>&1; then echo "Run this script inside Termux." >&2; exit 2; fi
pkg update -y
pkg install -y nodejs-lts android-tools git curl clang libpng libjpeg-turbo python make openjdk-21 termux-services
mkdir -p "$HOME/bin"
ln -sf "$PREFIX/bin/adb" "$HOME/bin/adb"
printf '\nTermux prerequisites installed. Next: clone the repository, run npm test, then build Trident after installing Android SDK platform 36 and Build Tools 35.0.0.\n'
