#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p build
clang -O3 -DNDEBUG -fno-math-errno -Wl,-s \
  -o build/png-to-jpeg \
  src/vision/png-to-jpeg.c -lpng -ljpeg -lz -lm
clang -shared -fPIC -O3 -DNDEBUG -fno-math-errno -Wl,-s \
  -DNODE_GYP_MODULE_NAME=png_to_jpeg_addon \
  -I"$PREFIX/include/node" \
  -o build/png-to-jpeg.node \
  src/vision/png-to-jpeg-addon.c -lpng -ljpeg -lz -lm
printf 'Built native CLI fallback and in-process Node addon in %s/build\n' "$ROOT"
