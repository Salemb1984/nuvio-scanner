#!/bin/sh
# Builds src/poster.wasm. Needs clang and lld with the wasm32 target, version 18 or later. The built
# file is kept in the repository, so CI and the deployment do not need them.
set -e
cd "$(dirname "$0")"
id=$(cat poster.c tables.h | sha256sum | cut -c1-8)
clang --target=wasm32 -O2 -msimd128 -mbulk-memory -ffp-contract=off -fno-math-errno -ffreestanding -nostdlib \
  -Wall -Wno-unused-function -DSOURCE_ID=0x${id}u \
  -Wl,--no-entry -Wl,--strip-all -Wl,--gc-sections -Wl,-z,stack-size=65536 \
  -o ../poster.wasm poster.c
echo "poster.wasm: $(wc -c < ../poster.wasm) bytes, source $id"
