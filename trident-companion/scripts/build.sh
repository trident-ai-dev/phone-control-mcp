#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK_ROOT="${ANDROID_SDK_ROOT:-$HOME/.android-sdk}"
BUILD_TOOLS_VERSION="${TRIDENT_BUILD_TOOLS_VERSION:-35.0.0}"
COMPILE_SDK_VERSION="${TRIDENT_COMPILE_SDK_VERSION:-36}"
BUILD_TOOLS="$SDK_ROOT/build-tools/$BUILD_TOOLS_VERSION"
ANDROID_JAR="$SDK_ROOT/platforms/android-$COMPILE_SDK_VERSION/android.jar"

# Keep signing material and the local bridge token outside the source project.
CONFIG_DIR="${TRIDENT_CONFIG_DIR:-$HOME/.config/trident-adb-smart}"
KEYSTORE="${TRIDENT_KEYSTORE:-$CONFIG_DIR/release.jks}"
KEY_PASS_FILE="${TRIDENT_KEY_PASS_FILE:-$CONFIG_DIR/release.pass}"
CONTROL_TOKEN_FILE="${TRIDENT_CONTROL_TOKEN_FILE:-$CONFIG_DIR/control-token}"
umask 077
mkdir -p "$CONFIG_DIR"
if [[ ! -f "$CONTROL_TOKEN_FILE" ]]; then
  python3 -c 'import secrets; print(secrets.token_urlsafe(48))' > "$CONTROL_TOKEN_FILE"
fi
CONTROL_TOKEN="$(tr -d '\r\n' < "$CONTROL_TOKEN_FILE")"
[[ "$CONTROL_TOKEN" =~ ^[A-Za-z0-9_-]{32,128}$ ]] || { echo "Invalid local Trident control token." >&2; exit 2; }
if [[ ! -f "$KEYSTORE" ]]; then
  command -v keytool >/dev/null 2>&1 || { echo "Install OpenJDK 21 (keytool) to create a local signing key." >&2; exit 2; }
  STORE_PASS="$(python3 -c 'import secrets; print(secrets.token_urlsafe(36))')"
  # apksigner consumes one line for the keystore password and one for the key password.
  printf '%s\n%s\n' "$STORE_PASS" "$STORE_PASS" > "$KEY_PASS_FILE"
  keytool -genkeypair -noprompt -alias trident-release -keyalg RSA -keysize 3072 -validity 10000 \
    -keystore "$KEYSTORE" -storepass "$STORE_PASS" -keypass "$STORE_PASS" \
    -dname "CN=Trident ADB Smart Link, O=Phone Control MCP, C=US" >/dev/null
  chmod 600 "$KEYSTORE" "$KEY_PASS_FILE"
fi
[[ -r "$KEYSTORE" && -r "$KEY_PASS_FILE" ]] || { echo "Signing key or passphrase file is not readable." >&2; exit 2; }
if [[ "$(wc -l < "$KEY_PASS_FILE")" -lt 2 ]]; then
  STORE_PASS="$(head -n 1 "$KEY_PASS_FILE")"
  printf '%s\n%s\n' "$STORE_PASS" "$STORE_PASS" > "$KEY_PASS_FILE"
  chmod 600 "$KEY_PASS_FILE"
fi
[[ -r "$CONTROL_TOKEN_FILE" ]] || { echo "Local control token is not readable." >&2; exit 2; }

MANIFEST="$ROOT/app/src/main/AndroidManifest.xml"
JAVA_ROOT="$ROOT/app/src/main/java"
RES_ROOT="$ROOT/app/src/main/res"
WORK="$ROOT/.build"
DIST="$ROOT/dist"

for file in "$BUILD_TOOLS/aapt" "$BUILD_TOOLS/d8" "$BUILD_TOOLS/zipalign" "$BUILD_TOOLS/apksigner" "$ANDROID_JAR" "$KEYSTORE" "$KEY_PASS_FILE"; do
  [[ -r "$file" ]] || { echo "Missing required build input: $file" >&2; exit 2; }
done

VERSION_NAME="$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' "$MANIFEST" | head -1)"
VERSION_CODE="$(sed -n 's/.*android:versionCode="\([^"]*\)".*/\1/p' "$MANIFEST" | head -1)"
TARGET_SDK_VERSION="$(sed -n 's/.*android:targetSdkVersion="\([^"]*\)".*/\1/p' "$MANIFEST" | head -1)"
[[ -n "$VERSION_NAME" && -n "$VERSION_CODE" && -n "$TARGET_SDK_VERSION" ]] || { echo "Manifest versionCode/versionName/targetSdkVersion missing" >&2; exit 2; }
(( TARGET_SDK_VERSION <= COMPILE_SDK_VERSION )) || { echo "targetSdkVersion ($TARGET_SDK_VERSION) exceeds compile SDK ($COMPILE_SDK_VERSION)" >&2; exit 2; }

rm -rf "$WORK"
mkdir -p "$WORK/classes" "$WORK/dex" "$WORK/generated/dev/trident/adbsmart" "$DIST"
cat > "$WORK/generated/dev/trident/adbsmart/LocalBuildConfig.java" <<EOF
package dev.trident.adbsmart;
final class LocalBuildConfig {
    static final String TERMUX_CONTROL_TOKEN = "$CONTROL_TOKEN";
    private LocalBuildConfig() {}
}
EOF
find "$JAVA_ROOT" -name '*.java' -print > "$WORK/java-sources.txt"
printf '%s\n' "$WORK/generated/dev/trident/adbsmart/LocalBuildConfig.java" >> "$WORK/java-sources.txt"
[[ -s "$WORK/java-sources.txt" ]] || { echo "No Java source files found" >&2; exit 2; }

echo "[1/6] Compile Java sources"
javac -source 8 -target 8 -Xlint:-options -classpath "$ANDROID_JAR" \
  -d "$WORK/classes" @"$WORK/java-sources.txt"

echo "[2/6] Convert bytecode to DEX"
"$BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --min-api 29 --output "$WORK/dex" \
  $(find "$WORK/classes" -name '*.class' -print)

echo "[3/6] Package manifest and resources"
"$BUILD_TOOLS/aapt" package -f -M "$MANIFEST" -I "$ANDROID_JAR" -S "$RES_ROOT" \
  --min-sdk-version 29 --target-sdk-version "$TARGET_SDK_VERSION" \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
  -F "$WORK/resources.apk"

echo "[4/6] Assemble and align APK"
cp "$WORK/resources.apk" "$WORK/unsigned.apk"
(cd "$WORK/dex" && "$BUILD_TOOLS/aapt" add "$WORK/unsigned.apk" classes.dex)
"$BUILD_TOOLS/zipalign" -f -p 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

OUT="$DIST/TridentAdbSmart-$VERSION_NAME.apk"
echo "[5/6] Sign with the local Trident release identity (private key stays outside the repository)"
"$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" \
  --ks-pass "file:$KEY_PASS_FILE" --key-pass "file:$KEY_PASS_FILE" \
  --out "$OUT" "$WORK/aligned.apk"

echo "[6/6] Verify signature and package"
"$BUILD_TOOLS/apksigner" verify --verbose --print-certs "$OUT"
"$BUILD_TOOLS/aapt" dump badging "$OUT" | grep -E "^package:|^sdkVersion:|^targetSdkVersion:|^provides-component:"

# Private signing files and the generated token are never copied into the source tree.
chmod 600 "$CONTROL_TOKEN_FILE"

echo "COMPILE_SDK: $COMPILE_SDK_VERSION"
echo "TARGET_SDK: $TARGET_SDK_VERSION"
echo "BUILD_SUCCESS: $OUT"
