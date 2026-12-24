#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/trident-coordinate-test.XXXXXX")"
javac -source 8 -target 8 -Xlint:-options -d "$TEST_BUILD_DIR" \
  "$ROOT/app/src/main/java/dev/trident/adbsmart/GestureCoordinateMapper.java" \
  "$ROOT/tests/GestureCoordinateMapperTest.java"
java -cp "$TEST_BUILD_DIR" dev.trident.adbsmart.GestureCoordinateMapperTest
