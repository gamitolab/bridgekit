#!/usr/bin/env bash
# Prove the BKTransport* seam survives a release link of a host that references
# only BKTransportInstall, with no host-side symbol list:
#
#   host executable  = main.o + libBridgeKitSeam.a (ios/seam/BKTransport.m)
#                      linked with -dead_strip, then `strip` with no options
#                      (what Xcode runs on apps with STRIP_STYLE=all)
#   RN framework     = dylib linked with -undefined dynamic_lookup that binds
#                      every BKTransport* function from the host at load time
#
# Runs on macOS in seconds (clang + ld + strip, no Xcode project). Each variant
# must export all functions after strip and the dylib must load and call through.
# Also links the same archive for the arm64 iOS simulator and checks `nm`.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
seam="$root/ios/seam"
work="$(mktemp -d "${TMPDIR:-/tmp}/bk-seam-retention.XXXXXX")"
trap 'rm -rf "$work"' EXIT

names=()
while IFS= read -r name; do names+=("$name"); done < <(
  grep -Eo '\bBKTransport[A-Z][A-Za-z]*\(' "$seam/BKTransport.h" | tr -d '(' | sort -u
)
if [ "${#names[@]}" -ne 13 ]; then
  echo "error: expected 13 BKTransport* functions in BKTransport.h, found ${#names[@]}" >&2
  exit 1
fi

# The fake RN framework: one call per seam function, so dyld must bind all 13.
{
  echo '#import "BKTransport.h"'
  echo 'void *PluginTable[] = {'
  for n in "${names[@]}"; do echo "  (void *)&$n,"; done
  echo '};'
  echo 'NSDictionary *PluginCall(void) { return BKTransportInvokeSync(@{}); }'
} > "$work/plugin.m"

cat > "$work/main.m" <<'EOF'
#import "BKTransport.h"
#include <dlfcn.h>
int main(int argc, char **argv) {
  @autoreleasepool {
    BKTransportHooks *h = [BKTransportHooks new];
    h.invokeSync = ^NSDictionary *(NSDictionary *env) { return @{@"ok": @YES}; };
    BKTransportInstall(h);  // the only seam symbol a host references
    if (argc < 2) return 0;
    void *lib = dlopen(argv[1], RTLD_NOW);
    if (!lib) { fprintf(stderr, "%s\n", dlerror()); return 2; }
    NSDictionary *(*call)(void) = (NSDictionary *(*)(void))dlsym(lib, "PluginCall");
    return [call()[@"ok"] boolValue] ? 0 : 3;
  }
}
EOF

cc() { xcrun clang -fobjc-arc -Os -I"$seam" "$@"; }

cc -c "$work/plugin.m" -o "$work/plugin.o"
xcrun clang -dynamiclib "$work/plugin.o" -framework Foundation \
  -Wl,-undefined,dynamic_lookup -o "$work/plugin.dylib"

count_exports() {
  local n=0
  for name in "${names[@]}"; do
    if nm -gU "$1" | grep -qx "[0-9a-f]* T _$name"; then n=$((n + 1)); fi
  done
  echo "$n"
}

fail=0
run_variant() {  # label, extra clang flags...
  local label="$1"; shift
  local dir="$work/$label"; mkdir -p "$dir"
  cc "$@" -c "$seam/BKTransport.m" -o "$dir/BKTransport.o"
  ar -rcs "$dir/libBridgeKitSeam.a" "$dir/BKTransport.o"
  cc "$@" -c "$work/main.m" -o "$dir/main.o"
  xcrun clang "$@" "$dir/main.o" -L"$dir" -lBridgeKitSeam -framework Foundation \
    -Wl,-dead_strip -o "$dir/host" 2>"$dir/ld.log"
  xcrun strip "$dir/host"
  local kept; kept="$(count_exports "$dir/host")"
  local status=0; "$dir/host" "$work/plugin.dylib" 2>"$dir/run.log" || status=$?
  echo "$label: $kept/13 exported after dead-strip + strip; dynamic_lookup call exit=$status"
  if [ "$kept" -ne 13 ] || [ "$status" -ne 0 ]; then
    cat "$dir/run.log" >&2
    fail=1
  fi
}

run_variant default
run_variant lto -flto
run_variant hidden -fvisibility=hidden

# iOS simulator: same archive shape as SPM/CocoaPods static linking.
sim="$work/sim"; mkdir -p "$sim"
target=(-target arm64-apple-ios15.1-simulator -isysroot "$(xcrun --sdk iphonesimulator --show-sdk-path)")
cc "${target[@]}" -c "$seam/BKTransport.m" -o "$sim/BKTransport.o"
ar -rcs "$sim/libBridgeKitSeam.a" "$sim/BKTransport.o"
cc "${target[@]}" -c "$work/main.m" -o "$sim/main.o"
xcrun clang "${target[@]}" "$sim/main.o" -L"$sim" -lBridgeKitSeam -framework Foundation \
  -Wl,-dead_strip -o "$sim/host" 2>"$sim/ld.log"
xcrun strip "$sim/host"
kept="$(count_exports "$sim/host")"
echo "ios-simulator: $kept/13 exported after dead-strip + strip"
[ "$kept" -eq 13 ] || fail=1

if [ "$fail" -ne 0 ]; then
  echo "error: BKTransport* symbols are not retained; see ios/seam/BKTransport.m" >&2
  exit 1
fi
echo "ok: BKTransport* seam retained without a host symbol list"
