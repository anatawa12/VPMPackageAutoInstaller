#!/bin/sh
# Builds vpai_e2e_native.dll (Windows x64) version 1 and 2 with mingw-w64, reproducibly
# (no CRT, no timestamp, stripped), and copies them into the fixture packages.
#
#   apt install gcc-mingw-w64-x86-64   (or: brew install mingw-w64)
#   ./build.sh
set -eu
cd "$(dirname "$0")"
CC=${CC:-x86_64-w64-mingw32-gcc}
mkdir -p out
for v in 1 2; do
  "$CC" -DVPAI_E2E_NATIVE_VERSION=$v -O2 -s -shared -nostdlib -fno-asynchronous-unwind-tables \
    -Wl,--entry,DllMain -Wl,--no-insert-timestamp -Wl,--build-id=none \
    -o out/vpai_e2e_native-v$v.dll vpai_e2e_native.c -lkernel32
done

PACKAGES=../repo/main/packages
put() { # <version> <package@version>
  mkdir -p "$PACKAGES/$2/Plugins/x86_64"
  cp "out/vpai_e2e_native-v$1.dll" "$PACKAGES/$2/Plugins/x86_64/vpai_e2e_native.dll"
}
put 1 com.anatawa12.vpai-e2e.native-same@1.0.0
put 1 com.anatawa12.vpai-e2e.native-same@1.1.0
put 1 com.anatawa12.vpai-e2e.native-changed@1.0.0
put 2 com.anatawa12.vpai-e2e.native-changed@1.1.0
put 1 com.anatawa12.vpai-e2e.native-removed@1.0.0
# native-removed@1.1.0 has no dll

(cd out && sha256sum vpai_e2e_native-v*.dll 2>/dev/null || shasum -a 256 vpai_e2e_native-v*.dll)
