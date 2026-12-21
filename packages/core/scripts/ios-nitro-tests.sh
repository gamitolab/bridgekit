#!/usr/bin/env bash
# Run the BridgeKitNitro XCTest bundle (ios/__tests__/AnyMapCodecTests.swift)
# on an iOS simulator, with NitroModules and React Native linked for real.
#
# It installs apps/example's pods with the BridgeKitNitro "NitroTests" test
# spec (BRIDGEKIT_NITRO_TESTS=1, see apps/example/ios/Podfile) and runs the
# generated BridgeKitNitro-Unit-NitroTests scheme. pod install rewrites
# apps/example/ios/Podfile.lock and the app's project.pbxproj (static
# frameworks); discard that diff and run a plain pod install afterwards.
#
#   scripts/ios-nitro-tests.sh [derived-data-dir]
#
# A simulator name can be forced with BRIDGEKIT_SIMULATOR="iPhone 17".
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
ios="$root/apps/example/ios"
derived="${1:-$root/packages/core/build/ios-nitro-tests}"

export LANG="${LANG:-en_US.UTF-8}" LC_ALL="${LC_ALL:-en_US.UTF-8}"

(cd "$ios" && BRIDGEKIT_NITRO_TESTS=1 pod install)

# A name alone resolves against the newest runtime, so an iPhone that only
# exists on an older one is rejected. Without BRIDGEKIT_SIMULATOR, pick the
# last iPhone listed (simctl lists runtimes oldest first) and pass its UDID.
if [ -n "${BRIDGEKIT_SIMULATOR:-}" ]; then
  destination="platform=iOS Simulator,name=$BRIDGEKIT_SIMULATOR"
else
  udid="$(xcrun simctl list devices available | grep -E '^ +iPhone ' | tail -1 | grep -Eo '[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}' || true)"
  if [ -z "$udid" ]; then
    echo "error: no available iPhone simulator; set BRIDGEKIT_SIMULATOR" >&2
    exit 1
  fi
  destination="platform=iOS Simulator,id=$udid"
fi

xcodebuild test \
  -workspace "$ios/BridgeKitExample.xcworkspace" \
  -scheme BridgeKitNitro-Unit-NitroTests \
  -configuration Debug \
  -destination "$destination" \
  -derivedDataPath "$derived" \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=YES
