# Known issues

The gaps between what BridgeKit promises and what it proves today. Every entry
names the code that carries the gap, what a consumer observes, and what closes
it. Nothing here silently corrupts data; that is the bar for shipping with an
entry still open.

Resolved entries stay at the bottom until the fix has shipped in a published
version, so the changelog and this file agree on what a given release contains.

## Open

### BF-IOS-01 — packaged `package:ios` still needs a host-side Swift package

The public `BridgeKit` module is C++-free. A Node-free host adds the remote
package `https://github.com/gamitolab/bridgekit.git` at exact tag `0.3.0-alpha.6`
and depends on product `BridgeKit` from package `bridgekit`. No local path.
The in-repo example still uses a path package (`apps/example-callstack-brownfield/ios/HostApp`). `@callstack/react-native-brownfield`
does not yet copy an arbitrary xcframework into `spm-artifacts/` the way it
copies `ExpoModulesCore`. `BRIDGEKIT_HOST_PROVIDES_RUNTIME=1` keeps the public
module out of the packaged RN framework so there is one runtime.

Draft upstream issue (not filed):

> `package:ios` copies a hard-coded allowlist of xcframeworks into
> `spm-artifacts/` (e.g. ExpoModulesCore). A third-party Swift module that the
> **host** must `import` (not fuse into BrownfieldLib) has no hook to join that
> list. Please accept extra xcframeworks / Swift package products so a
> C++-free API can ship beside the RN framework without a local path package.

### RT-IOS-02 — the iOS engine does not compile clean under the Swift 6 language mode

The engine serialises everything through one `NSRecursiveLock` and shares it by
`unowned(unsafe)` reference (`StreamHub`, `StateStore`, `OutboundCallerImpl`,
`BridgeKit`); `BridgeKitNative` holds its delegate as `nonisolated(unsafe)`.
`packages/core/Package.swift` declares `swift-tools-version: 5.9`, and the
podspec sets no `swift_version`, so the engine builds in the Swift 5 language
mode everywhere it is built today (CocoaPods, the facade XCFramework, CI).

- **Observed:** nothing at runtime. The locking is correct in Swift 5 mode and
  the 50 engine tests plus the parity suite run against it. A consumer that
  compiles BridgeKit *from source* with `-swift-version 6` gets strict
  concurrency errors.
- **Not affected:** consumers of the facade XCFramework or the podspec — the
  framework is compiled separately and its interface is plain Swift.
- **Closes it:** an actor-based or `Sendable`-audited engine. Not a mechanical
  change; it needs the same parity tests to pass afterwards.

### RT-CORE-01 — `CloseReason.Replacing` does not park in-flight invokes

A `REPLACING_GRACE_MS = 1500` constant used to be declared on both platforms and
was never read. It advertised a behaviour that does not exist: when a binding is
replaced, in-flight invokes against the old binding are not held for the new
one. Mirrored *state* does get a grace window (`StateStore.replacingGraceMs`,
250 ms) — that is implemented and tested, and it is a different mechanism.

- **Observed:** an invoke that races a re-provide of the same contract may fail
  with `CONTRACT_NOT_PROVIDED` instead of resolving against the replacement.
  Readiness waiters (`awaitProvided`) are unaffected: they are parked and woken
  by the replacement.
- **Tracked in code:** `packages/core/android/src/main/java/com/bridgekit/core/Binding.kt`
  and `packages/core/ios/engine/BindingEntry.swift`.
- **Closes it:** parking the in-flight call in `ParkBuffer` on `Replacing`, on
  both platforms, with a test that exercises the race.

### BF-IOS-03 — the iOS facade is not verified by CI

`packages/core/ios-facade` still ships in the npm package, but nothing in CI
rebuilds or checks it, and the committed interface predates part of the public
API of this release.

- **Observed:** a consumer that compiles against the facade may not find newer
  symbols. No known consumer uses it today.
- **Closes it:** regenerate it with `packages/core/scripts/build-ios-xcframework.sh`
  and run the `iOS Facade` workflow by hand (`RELEASING.md`), or remove it.

### DSL-02 — native types cannot tell absent from null for `optional(nullable(T))`

Generated Swift and Kotlin collapse `optional(nullable(T))` to one optional
type, so a native provider cannot send "present and null" for such a field; JS
receives it as absent.

- **Not affected:** `nullable(T)` and `optional(T)` on their own, at every
  position, and top-level results.
- **Closes it:** doubly-optional generated types, which would make host code
  harder to write. Not planned.

### RT-CORE-04 — one JS runtime per process

A second JS runtime connecting drops the streams, observers and JS-provided
contracts of the first, and nothing from the first can be invoked afterwards.

- **Closes it:** per-runtime dispatcher slots. Not planned.

### TOOLING-01 — `pnpm audit` still reports advisories that need a major bump

Dependabot "security update" runs on `main` fail with
`security_update_not_possible`: the vulnerable packages are transitive
dependencies of the example apps, the docs site and the Jest toolchain, and
Dependabot cannot bump them through the pnpm lockfile on its own. The ones with
a patch inside the same major are now pinned through `pnpm.overrides` in the
root `package.json` (`nanoid`, `postcss`, `brace-expansion`, `tar`, `sharp`,
`svgo`, `shell-quote`, `browserslist`, …). What remains needs a major bump of a
tool this repository does not own, or has no fix:

| Advisory | Pulled in by | Why it stays |
| -------- | ------------ | ------------ |
| `js-yaml` 4.x | `@astrojs/starlight` | fix is 5.x, ESM-only; Astro 6 imports its default export |
| `astro` 6.x | `apps/docs` | Astro 7 is a major; Dependabot PR #39 tracks it |
| `uuid` 7.x, `fast-xml-parser` 4.x, `adm-zip` 0.5.x | `@callstack/brownfield-cli` | fixes are majors of a dependency of the brownfield example's CLI |
| `esbuild` 0.27.x | `vite` (docs) | fix is 0.28, a breaking line for Vite |
| `image-size` 1.x | `metro` | no patched version exists |

- **Not affected:** the published packages. `@gamitolab/bridgekit` has no
  runtime dependencies and `@gamitolab/bridgekit-cli` depends only on `chalk`;
  none of the advisories is reachable from either tarball.
- **Closes it:** upgrading the tools that pull them in (Astro 7, the next
  brownfield CLI). Renovate is deliberately excluded until the first stable
  release (see `RELEASING.md`).

## Resolved, not yet published

### WIRE-03 — a null result at the top level threw on iOS

A `nullable` Sync or Async result returned as nil by an iOS provider lost its
`value` at the Nitro seam, and JS threw `INCOMPATIBLE_CONTRACT`. Reported from
production on 0.3.0-alpha.5.

- **Fix:** JS reads a missing value as null where the schema admits null
  (results, stream values, state), which also covers hosts already published;
  the iOS Nitro layer sends an explicit null for `value` and `v`.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### RT-IOS-01 — iOS had no diagnostics module

- **Fix:** `BridgeKitDiagnostics` on iOS with the Android surface; seam and
  decode failures are counted instead of printed.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### DSL-01 — `t.binary()` was not validated across the native boundary

- **Fix:** round-trip tests on both engines and one Base64 rule in JS, Swift
  and Kotlin: padded output, padded or unpadded input, everything else
  rejected.
- **Ships in:** `@gamitolab/bridgekit` and `@gamitolab/bridgekit-cli`
  0.3.0-alpha.6.

### RT-CORE-05 — stream and readiness lifecycle gaps on both engines

A stream reopened after a binding was replaced reached the old provider;
JS-provided streams could lose values before their end; a native wait for a JS
contract failed when JS connected; `unprovide` ignored scope; a late close
marked the replacement unprovided; in-flight native→JS calls waited their full
timeout on reload.

- **Fix:** each one reproduced with a test and fixed on iOS and Android.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### BF-IOS-02 — hosts had to keep the `BKTransport*` symbols alive by hand

In host-provides-runtime mode the host references only `BKTransportInstall`, so
`ld -dead_strip` and the archive-time `strip` removed the other functions and
the app crashed on its first bridge call in store builds only.

- **Fix:** each seam function is a dead-strip root with default visibility and
  carries `REFERENCED_DYNAMICALLY`, the flag `strip` honours.
- **Watch:** ld reports that flag as deprecated; it is still honoured on
  Xcode 27.2. `scripts/ios-seam-retention-check.sh` fails if that changes.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### RT-JS-01 — unsubscribed state reads returned the initial value

- **Fix:** `get()` and `status()` read through to native when the mirror has
  no subscriber.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### WIRE-01 — 64-bit integers reached JS as BigInt and were discarded

Native engines hold `epoch` and `seq` as 64-bit integers, which Nitro delivers
to JS as BigInt; JS accepted only `number`. The JS epoch stayed `0`, so the
stale-epoch guard never fired and native readiness deltas were dropped. A
Kotlin `Long` in a `t.number` slot or inside `t.json()` failed JS validation.

- **Fix:** JS converts a BigInt `epoch`/`seq` at the Nitro boundary; Android
  normalises `Long`, `Short` and `Byte` to `Double` before the bridge and
  rejects values beyond `Number.MAX_SAFE_INTEGER`.
- **Consumer note:** with the JS fix, the native stale-epoch guard becomes
  active on hosts that are already published. Not yet exercised on a device.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### WIRE-02 — iOS could not carry a nested `null`

A nil nested in an array, record, tuple or union field made the whole `AnyMap`
conversion throw, and generated Swift decoders rejected an explicit `null`
sent by JS.

- **Fix:** the Nitro layer converts nulls and containers itself, and generated
  decoders treat absent, nil and `NSNull` alike. Hosts regenerate bindings.
- **Execution:** `scripts/ios-nitro-tests.sh` runs `AnyMapCodecTests.swift`
  with NitroModules linked, and the `iOS Nitro` workflow runs it in CI.
- **Ships in:** `@gamitolab/bridgekit` and `@gamitolab/bridgekit-cli` 0.3.0-alpha.6.

### RT-IOS-04 — reopening a stream ended the new stream

The upstream task looked its hub entry up by key, so the cancelled upstream of
a closed stream completed the entry of the stream that replaced it.

- **Fix:** entries are tracked by identity, closed exactly once and never
  revived; 12 lifecycle tests cover reopen, multi-consumer close and terminals.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### RT-CORE-03 — closing a binding left JS streams hanging

- **Fix:** closing or replacing a binding ends its open streams with one
  `CONTRACT_NOT_PROVIDED` terminal on both platforms.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### RT-AND-05 / RT-AND-06 — readiness slots and provider error mapping

A timed-out readiness wait kept its park slot, so 64 timeouts on one key made
every later call fail at once. A provider `IllegalArgumentException` was
reported as `METHOD_NOT_FOUND`, and an `Error` left the call without a reply.

- **Fix:** the slot is released when the wait ends; provider failures map to
  `PROVIDER_ERROR` exactly once.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.6.

### CI — `iOS Facade` red since the Nitro split, blocking every core release

After `BridgeKit` and `BridgeKitNitro` were split, the facade build still
compiled the Nitro transport and Nitrogen output into `BridgeKit.xcframework`
and its umbrella still included `BridgeKit-Swift-Cxx-Bridge.hpp`, which
Nitrogen now emits as `BridgeKitNitro-Swift-Cxx-Bridge.hpp`. The archive failed
with `'BridgeKit-Swift-Cxx-Bridge.hpp' file not found`, and `release.yml` skipped
publishing every `core-v*` tag.

- **Fix:** the facade compiles the same Nitro-free sources as the `BridgeKit`
  pod and the root `Package.swift`, and publishes `BKTransport.h` from its
  umbrella. The public `.swiftinterface` is unchanged.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.5.

### RT-CORE-02 — `stateObserve` did not deliver the current value

`StateStore.observe` on iOS and Android only registered the callback, so a JS
state mirror that subscribed after the value changed kept its previous snapshot
(the connection-time hydration, or what it saw before its last unsubscribe)
until the next change. A host backed by a Kotlin `StateFlow` never re-emits an
equal value, so the mirror could stay stale indefinitely — e.g. a screen that
mounts after the state changed while no other screen was observing it. The JS
loopback transport already replayed the current value; native did not.

- **Fix:** `StateStore.observe` replays the current value when it is
  `Available` (replay-latest), atomically with registration so a racing write
  is never overtaken by the replay. Gone states (`Replacing` / `Unprovided`)
  and absent entries emit nothing, as before.
- **Ships in:** `@gamitolab/bridgekit` 0.3.0-alpha.5.

### RT-IOS-03 — Xcode 27 could not build the BridgeKit Clang module (`<regex>` missing)

Compiling BridgeKit as an Objective-C module on Xcode 26.4+ / 27 failed with
`NitroTypeInfo.hpp: #include <regex> file not found` → `could not build
Objective-C module 'BridgeKit'`. Autolinking succeeded; the pod did not compile.
The module was being parsed as C, so the C++ standard library header was
invisible.

- **Fix:** regenerate with Nitrogen 0.37.1 (`SWIFT_INSTALL_OBJC_HEADER=NO` for
  static linkage on Xcode 26.4+), keep `SWIFT_OBJC_INTEROP_MODE=objcxx`, and
  force `CLANG_CXX_LIBRARY=libc++` on the BridgeKit pod. The host still chooses
  RN/Nitro via peer ranges (`react-native` >= 0.86, `react-native-nitro-modules`
  ^0.37).
- **Ships in:** `@gamitolab/bridgekit` 0.2.0-alpha.1.

### RT-AND-03 / RT-AND-04 — StreamHub races on Android (WS-5)

`StreamHub` (`packages/core/android/src/main/java/com/bridgekit/core/StreamHub.kt`)
had two lifecycle races. 28 unit tests across seven files were quarantined with
`@Ignore("QUARANTINED(WS-5) …")` because they tripped over them under load.

- **RT-AND-03:** the upstream provider Flow was started by `attach()` before the
  consumer's `SharedFlow` subscription was registered. A provider that emits
  synchronously could run ahead of the consumer that opened it; with
  `replay = 0` those emissions were dropped, so the first consumer lost the head
  of its own stream, and a terminal emitted in that window was lost entirely —
  the consumer hung.
- **RT-AND-04:** a hub entry whose upstream had terminated, or whose last
  consumer had left, stayed reachable in the map for a window and was revived by
  the next `attach()`. The new consumer received the stale terminal, or joined an
  entry whose cancelled upstream's `finally` then evicted the live replacement.
  A `lateinit` consumer `Job` read from inside its own collector also threw
  `UninitializedPropertyAccessException` when a replayed terminal arrived before
  `launch` returned; the exception escaped the engine scope.
- **Fix:** the upstream is started from inside the first consumer's collector
  after `onSubscription`; an entry is closed exactly once (upstream terminated
  or refcount reached zero) and never revived — a later attach gets a fresh
  entry and a fresh provider invocation, matching the iOS `StreamHub`;
  consumers end themselves by throwing `CancellationException` from their own
  collector. All 28 tests are un-quarantined and the Android suite runs 158/158
  repeatedly on a JVM harness.
- **Ships in:** `@gamitolab/bridgekit` 0.1.0-alpha.1.

### CI — `iOS Facade` gate red on `main`

The committed `ios-facade` `.swiftinterface` files still declared
`CloseReason.replacingGraceMs` after the dead constant was removed from
`BindingEntry.swift`, so the declaration-level comparison in
`.github/workflows/ios-facade.yml` failed on every push to `main` and would have
blocked `release.yml` for every `core-v*` tag. The three interface files are
back in sync with the source.

- **Ships in:** `@gamitolab/bridgekit` 0.1.0-alpha.1.
