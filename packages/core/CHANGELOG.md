# Changelog

All notable changes to this package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

### Changed

### Fixed

## [0.3.0-alpha.6] - 2026-12-21

### Added

- Swift `BridgeState<Value>`: a thread-safe state holder (`value`, `update`,
  `values`) that publishes to the engine synchronously, in assignment order.
  It is the Swift counterpart of Kotlin's `MutableStateFlow`.
- `addJsConnectionListener` on both native runtimes: called once per JS
  dispatcher connection, the first and every reload, with the new epoch. Not
  retroactive; closing the returned handle removes the listener.
- `dispatch` option on native `provide()`: `BridgeDispatch.Main` / `.main`
  runs the provider's fire methods and stream factories on the main thread.
  Kotlin also keeps suspend bodies on Main; in Swift an async body stays on
  main only when the provider is `@MainActor`. `Sync` members are never
  hopped. The default keeps the previous behaviour.
- JS contract handle: `state.<key>.status()`, `isProvided()` and
  `Contract.getState(bridgekit)` to bind a consumer to a given instance, for
  example one from `createTestBridge()`.
- `BridgeKitProvider` is public and exported from `@gamitolab/bridgekit/react`
  and the package root, so an app can render its tree against a chosen bridge
  (for example one from `createTestBridge()` with fake providers).
- An Expo config plugin (`@gamitolab/bridgekit` in `plugins`) that sets
  host-provides-runtime mode and fails loudly when it cannot apply.
- `scripts/ios-nitro-tests.sh` runs `AnyMapCodecTests` with NitroModules
  linked, and `scripts/ios-seam-retention-check.sh` proves the seam symbols
  survive dead-strip and strip.
- `supports(member)` on the JS contract handle: `true` when the host declares
  the member with the same signature, `false` when it is missing or changed,
  `undefined` when the host sent no member information (hosts built before
  this release). Native hosts announce each provided contract's member hashes.
- iOS `BridgeKitDiagnostics` with the Android surface: tracing flag, counters
  and `dump()`.
- JS diagnostics report a dropped fire-and-forget call in every build and
  expose `onFireDropped(listener)`.
- Testing: seeded native providers in `createTestBridge()` can declare their
  members, and the test transport now follows the native wire shape.

### Changed

- **Breaking (iOS hosts):** generated Swift provider protocols expose State as
  `BridgeState<T>` instead of `AsyncStream<T>`. Regenerate bindings and hold
  each state in a `BridgeState`.

- **Breaking (Android, implementers only):** `BridgeKitApi.provide` gained a
  `dispatch` parameter. Call sites compile unchanged; a class that implements
  `BridgeKitApi` itself, such as a hand-written fake, must add it.
- `useBridge()` no longer lists `state` in its type; it was never present at
  runtime. Read state through `useBridgeState` or the contract handle.
- The iOS facade (`ios-facade`) is no longer verified by CI. It still ships,
  and its check runs on demand (`RELEASING.md`).
- **Breaking (Android):** `provide(..., eager = ...)` is deprecated. The factory
  always runs inside `provide`; use the overload without `eager`.
- A call to a member the provider does not have yields `METHOD_NOT_FOUND` on
  both platforms, for methods and for streams.
- Native→JS stream delivery on iOS is bounded at 64 values and drops the
  oldest, as Android does; drops are counted.
- JS validates params and provider results before sending. A value that does
  not match the schema rejects an `Async` call with `VALIDATION_FAILED`.
- `t.optional(...)` infers an optional key (`k?: T`).
- `t.binary()`: every runtime emits padded Base64 and accepts padded or
  unpadded input; anything else fails validation.
- Contract state status: `initial` only before the bridge has connected,
  `unprovided` afterwards when nobody provides the contract.
- One JS runtime per process is now stated and enforced: a second connection
  drops everything that belonged to the first.

### Fixed

- The `BridgeKitNitro` pod compiles in whole-module Release builds when
  NitroModules is built with library evolution, as in a packaged brownfield
  framework. The first nested-null conversion broke that build.
- The Callstack and Expo brownfield examples install, build and package again
  (missing embedded frameworks, an unopenable host project, an iOS deployment
  target below what Expo requires).
- Android documentation states that `provide` runs the factory inside the call
  when the contract declares state.
- A JS state handle read with no subscriber returns the live native value and
  status through one synchronous read. Before, `get()` returned the contract's
  initial value until something subscribed.
- `testProviders()` returns a wrapper that provides its bridge; before it
  rendered a bare fragment.
- A host linking `BridgeKit` in host-provides-runtime mode no longer needs a
  symbol list, a keep-alive file, `-Wl,-u` flags or strip settings: the 13
  `BKTransport*` functions are retained by the library itself.
- JS accepts `epoch` and `seq` from native as a BigInt (Kotlin `Long`, Swift
  `Int64`) as well as a number. Before, a BigInt epoch was discarded, the JS
  epoch stayed at the pre-connection sentinel `0`, the native stale-epoch
  guard never fired, and native readiness deltas were dropped. Hosts already
  published keep emitting 64-bit integers, so this JS change is the one that
  reaches them.
- Android sends integral numbers to JS as numbers: `Long`, `Short` and `Byte`
  are normalised to `Double` at any depth (envelope `epoch`/`seq`, results,
  state values, stream values). A `Long` beyond `Number.MAX_SAFE_INTEGER`
  fails that call, state update or stream with an error instead of losing
  precision; carry 64-bit integers as `t.int64`.
- iOS carries a nested `null` in both directions. The Nitro layer builds the
  `AnyMap` itself and emits an explicit null at any depth; before, a nil
  inside an array, record, tuple or union field made the whole map throw.
- iOS sends a Foundation boolean to JS as a boolean. A `CFBoolean`-backed
  `NSNumber`, as returned by `JSONSerialization`, `UserDefaults` or property
  lists, reached JS as `1` or `0` when a host put it in a `t.json()` payload
  or a result dictionary. Android already delivered a boolean.
- iOS: closing and reopening a stream with the same params no longer ends the
  new stream. A hub entry is closed exactly once and never revived, as on
  Android. The replay value is stored only under the engine lock, and a
  consumer task finishes once its terminal is delivered.
- Closing or replacing a native binding ends its open streams with one
  `CONTRACT_NOT_PROVIDED` terminal on both platforms. Before, JS consumers
  hung.
- Android: a readiness wait that times out releases its park slot. Before,
  64 timeouts on one contract and scope made every later call fail at once
  until a provide or a JS reload.
- Android: a provider failure reaches JS as `PROVIDER_ERROR` exactly once.
  A provider `IllegalArgumentException` is no longer reported as
  `METHOD_NOT_FOUND`, and an `Error` (for example `TODO()`) no longer leaves
  the call without a reply.
- `BridgeKitNative` assigns `NotReadyDelegate.shared` in `init` instead of as
  a stored default, so vendoring core sources into a
  `SWIFT_DEFAULT_ACTOR_ISOLATION=MainActor` target does not fail with
  "main actor-isolated default value in a nonisolated(unsafe) context".
- `BKTransport.h` wraps C function declarations in `extern "C"` so Swift
  `SWIFT_OBJC_INTEROP_MODE=objcxx` does not C++-mangle `BKTransportInvoke`.
  The `BKTransportHooks` `@interface` stays outside that block.
- When `BRIDGEKIT_HOST_PROVIDES_RUNTIME=1`, `BridgeKitNitro` excludes
  `BKTransportWeakStubs.m` and the RN target links with
  `-Wl,-undefined,dynamic_lookup`. Weak stubs fused into the same image as
  Nitro never reach the host `provide()`.
- `BridgeKitNitro` disables `SWIFT_VERIFY_EMITTED_MODULE_INTERFACE` so Xcode 27
  does not rebuild the C++ umbrella while verifying the Swift module.
- A provider result that is null at the top level reaches JS as `null`. On
  iOS the value was dropped and a `nullable` Sync or Async result threw
  `INCOMPATIBLE_CONTRACT`. JS now reads a missing value as null where the
  schema admits it, so hosts already published work with a new bundle, and
  the iOS Nitro layer sends the explicit null.
- An explicit `null` round-trips as `null` at every position the schema
  allows. Native types still collapse `optional(nullable(T))` to one optional,
  so absent and null are equivalent there.
- After a binding is replaced, a stream reopened by JS reaches the new
  provider.
- JS-provided streams deliver every value before their terminal.
- A native wait for a JS contract is no longer failed when JS connects.
- `unprovide` affects only its own scope, and a late close no longer marks
  the replacement's state as unprovided.
- In-flight native→JS calls fail at once when the JS runtime reloads.
- Android: decode failures map to `VALIDATION_FAILED`; fire failures and
  stream drops are counted.
- iOS: data races around binding close and a crash when a non-default runtime
  was released with live tasks.
- An app that imports only `@gamitolab/bridgekit/contract` keeps loading the
  runtime on first use in React Native and Node CommonJS; the entry no longer
  loads it at import time. Pure Node ESM needs the runtime entry imported.
- A state handle of a native contract that closed ends as `unprovided`, not
  `stale` for ever.

## [0.3.0-alpha.5] - 2026-10-30

### Fixed

- `stateObserve` replays the current value on subscribe (iOS and Android), so
  `useBridgeState` no longer keeps a stale snapshot when it subscribes after a
  change; a `StateFlow`-backed host never re-emits an equal value, which left it
  stale indefinitely (RT-CORE-02).

## [0.3.0-alpha.4] - 2026-09-22

### Added

- Remote hosts can add `https://github.com/gamitolab/bridgekit.git` at exact tag `0.3.0-alpha.4` and depend on product `BridgeKit` from package `bridgekit`. No local path.

## [0.3.0-alpha.2] - 2026-09-17

### Changed

- Published name is now `@gamitolab/bridgekit`. The `0.0.1-beta` line remains the abandoned `@malopezr7` publish.

### Fixed

- `BridgeKitNitro` no longer sets `SWIFT_OBJC_BRIDGING_HEADER`. Framework
  targets (`use_frameworks!`) rejected it. `BKTransport.h` is a public header
  of the Nitro module; Swift uses `[AnyHashable: Any]` for the seam.
- Expo / RN autolinking always selects `BridgeKitNitro.podspec` (the only
  podspec in the package root). The public pod lives at `ios/BridgeKit.podspec`
  and is injected unless `BRIDGEKIT_HOST_PROVIDES_RUNTIME=1`.

## [0.3.0-alpha.1] - 2026-09-17

### Breaking

- iOS is two modules: `BridgeKit` (pure Swift/ObjC public API) and
  `BridgeKitNitro` (JSI/C++ transport). Host apps `import BridgeKit` and never
  import Nitro. Autolinking pulls `BridgeKitNitro`, which depends on `BridgeKit`
  unless `BRIDGEKIT_HOST_PROVIDES_RUNTIME=1` (host already links public
  BridgeKit).
- Android `AnyMapCodec` moved to `com.margelo.nitro.bridgekit` (Nitro layer).

### Added

- Process-wide `BKTransport` seam so a brownfield host runtime and a fused
  Nitro transport can meet without sharing a Swift module.
- `bridgekit generate --module <Name>` for Swift output (default `BridgeKit`).

## [0.2.0-alpha.1] - 2026-09-17

### Breaking

- Peer floor is now `react-native` >= 0.86 and `react-native-nitro-modules` ^0.37.
  The host app pins those versions; this package does not. Nitrogen codegen is
  0.37.1 (same minor as the Nitro peer). Do not install this line against RN 0.83
  / Nitro 0.35.

### Changed

- Regenerated iOS/Android Nitrogen output for 0.37.1, including
  `SWIFT_INSTALL_OBJC_HEADER=NO` so static linkage on Xcode 26.4+ / 27 compiles.

### Fixed

- BridgeKit's Clang module no longer fails on Xcode 27 with
  `NitroTypeInfo.hpp: #include <regex> file not found`. The pod compiles as
  C++/ObjC++ (`CLANG_CXX_LIBRARY=libc++`, `SWIFT_OBJC_INTEROP_MODE=objcxx`).

## [0.1.0-alpha.1] - 2026-09-01

### Breaking

- **The contract-hash computation changed.** The hash is now a correct FNV-1a-32
  over a wire-identity projection of the contract. The `0.0.1-beta.x`
  implementation used broken 32-bit arithmetic — float overflow corrupted roughly
  half the hash space — and folded local configuration into the hash. Every
  contract hash differs from the value `0.0.1-beta.x` produced.
- **The wire format changed alongside it:**
  - `oneOf` envelopes carry a stable `@t: "<kind>:<hash8hex>"` tag instead of the
    positional `@k` index.
  - `int64` values travel as decimal strings (`bigint` in JS) instead of numbers.
  - `descriptorVersion` was removed from the contract descriptor and the connect
    envelope.
  - `t.array(t.optional(...))` preserves `null` holes instead of shifting later
    elements down.
- **There is no migration path and no compatibility shim.** Payloads produced by a
  `0.0.1-beta.x` peer are not decodable here and surface as contract skew.
  Consumers must regenerate every contract and every `bridgekit.lock` with
  `@gamitolab/bridgekit-cli@0.1.0-alpha.1`, and ship the JS and native halves
  together — a mixed deployment will not interoperate.

### Added

- Unified readiness. `provide` / `unprovide` emit readiness deltas that JS and
  native mirror consistently, with monotonic sequencing across epochs; readiness
  waiters resolve across scope fallback.
- Provider lifecycle. Providers re-register and replay their state after a
  transport reconnect. `CloseReason.Replacing` parks waiters inside a grace window
  with tombstone semantics, while `Final` fails them immediately.
- State mirroring. Native readiness and state deltas are mirrored locally, with
  per-subscriber isolation and aborted hydration on failure.
- Stream delivery modes. The `latestOnly` and `sticky` flags are forwarded to
  providers; the replay cache is scoped, guarded and pruned per provider
  generation.
- Receiver-side contract-hash enforcement in the JS dispatcher. `strictHashCheck`
  defaults to `false` and only observes skew; when enabled, `onInvoke`,
  `onStreamOpen` and JS-observable `onStateWrite` reject with
  `INCOMPATIBLE_CONTRACT`. Calls without a hash skip the check, and readiness
  operations bypass it entirely so the readiness contract is preserved.
- Terminal callbacks for callback-style stream consumption:
  `subscribe(cb, options)` accepts `BridgeStreamSubscribeOptions` with `onError`
  and `onComplete`. The type is exported from the contract entrypoint;
  one-argument `subscribe(cb)` calls remain valid.
- State values crossing the native boundary are now schema-encoded on push and
  schema-decoded plus validated on observe — the treatment methods and streams
  already had.
- React hooks subscribe to the unified readiness signal, so a hook retargets when
  a nearer provider becomes ready.
- Swift `BridgeKitDecodeError` gained `bridgeKitThrow(path:expectedType:actualValue:)`
  and `bridgeKitReportDecodeError`, so generated decoders can raise a typed error
  carrying the wire path, the expected type and the actual runtime type.
- MIT `LICENSE` shipped inside the package.

### Changed

- The `dist/module` ESM output is post-processed to carry explicit relative file
  extensions, and its subpath exports are verified at build time. Before this the
  module build failed to resolve under strict-ESM Node with
  `ERR_MODULE_NOT_FOUND`.
- The contract hash covers wire identity only. `timeoutMs`, `latestOnly`,
  `sticky`, `state.initial` and the runtime `scope` no longer affect hash
  equality, so a local configuration change no longer reads as contract skew.
- The `oneOf` codec reads the tags carried on the schema instead of re-deriving
  them for every encoded value; derivation happens once, at schema construction.
- `defineContract` rejects malformed `oneOf` tag sets at definition time — wrong
  arity, empty strings and duplicates.
- Contract hooks resolve their instance from `BridgeKitContext` instead of always
  reaching for the default instance, so `hook()` and `hook.useProvide` agree under
  a `BridgeKitProvider`.
- Readiness snapshot versions are keyed by scope rather than by contract, so an
  unrelated provide no longer busts a consumer's memo.
- The native entrypoint re-exports the single default-instance accessor instead of
  defining a second one. `initBridgeKitNative()` followed by any hook no longer
  trips the duplicate-install guard on a single install.
- The duplicate-install diagnostic reports the real package version.
- Declared `engines.node >= 22`.
- The npm tarball no longer ships `android/src/test`. `android/src/main` and
  `android/build.gradle.kts` remain present for Gradle consumers.
- The `pub:beta` / `pub:next` / `pub:release` scripts are gone. Publishing is
  tag-driven through `.github/workflows/release.yml` (see `RELEASING.md`); the
  scripts only existed to bypass it.

### Removed

- `descriptorVersion` from the contract descriptor and connect envelope. It was
  dead on every platform — never validated, never read.
- Positional `@k` `oneOf` wire tags, fully replaced by stable `@t` tags.

### Fixed

**Hashing and codec**

- FNV-1a-32 was implemented with `*`, so intermediate values overflowed into
  floats and corrupted the hash. It now uses `Math.imul`-based unsigned 32-bit
  arithmetic with pinned golden vectors, and the fallback UTF-8 encoder handles
  surrogates correctly.
- `oneOf` tag ordering used `localeCompare`, making the hash depend on the device
  locale — the same schema hashed `c6bae064` under `en_US` and `7553b24a` under
  `sv_SE`, producing false skew mismatches per device. Ordering is now by code
  unit.
- The hash projection derived structural `oneOf` tags while the codec used the
  tags carried on the schema, so two peers with different authored tags hashed
  identically and then failed to decode each other. The hash now covers the tags
  the codec actually emits. Schemas built through `t.oneOf()` (derived tags) hash
  byte-identically to before this fix.
- `defineContract` crashed at definition time on `t.state(t.int64(), 0n)`; BigInt
  and Date values are now hashable.
- Prototype-pollution hardening. `__proto__` and nested JSON proto keys are
  neutralized in record encode/decode, on tolerant-decode paths and in
  `sanitizeAny`.
- `oneOf` encode failed silently on a value matching no option and produced an
  envelope the peer could not decode; it now fails fast at the sender.
- Tuple `undefined` holes and `t.array(t.optional(...))` shifted element
  positions; positions are preserved.
- `sanitizeAny` lost Date, Map, Set and `Uint8Array` fidelity and could loop
  forever on cyclic `t.json()` values; a cycle guard now covers cyclic and DAG
  shapes.
- `base64ToUint8Array` threw `RangeError` on padding-only input.
- Non-finite numbers are rejected at validate instead of being encoded.
- Binary and `int64` decode accepted wrong-typed wire values silently — a numeric
  wire value decoded to an empty `Uint8Array`, and `BigInt('')` decoded to `0n`.
  Both now throw.

**Registry and provider lifecycle**

- Reconnect snapshot hydration read a double-wrapped wire shape and dropped the
  snapshot.
- Readiness waiters registered on a fallback scope key were never woken.
- Providers were not replayed after a reconnect, and a superseded provider facade
  could poison `record.stateValues` across the reconnect.
- `closeAll('replacing')` had no real tombstone semantics.
- Stream replay could deliver values captured under a stale provider generation.

**State axis**

- JS-to-native `setState` shipped raw JS values with no schema encode, so
  `bigint`, `Date` and `Uint8Array` crossed the bridge unencoded.
- Native-to-JS observed state was never decoded: `int64` surfaced as a string and
  `date` as a number, violating the `Infer<>` contract that methods honored.
- A decode failure at the state seam exposed the raw wire value as the last-known
  value. The typed last-good value is now retained and `INCOMPATIBLE_CONTRACT` is
  latched instead — including for mirrors hydrated from a snapshot before their
  schema attached.
- Local state delivery notified on the provider's scope key while consumers
  subscribed on their own, so a consumer resolved through scope fallback never
  received `setState`. Candidate scope keys are now walked, matching readiness.
- `provide()` mutated the registry before encoding state initials, so a rejected
  initial left a live binding with no announce and partially pushed keys. All
  initials are encoded before any registry mutation, and a failure aborts
  atomically.
- `announceProvided` / `announceUnprovided` bypassed the `stateWrite` guard and
  discarded failing envelopes, so a failed announcement produced silent readiness
  divergence.

**Streams**

- Native `{ok: false}` error terminals were discarded and delivered to JS as clean
  completion. Async iterators now reject with the typed `BridgeError` and
  `subscribe`'s `onError` fires; the local path behaves identically.
- A throwing subscriber callback escaped into the transport callback, starved the
  remaining subscribers and left pending `next()` calls hanging forever. Callbacks
  are isolated per subscriber and waiters always settle.
- A terminal from a closed transport generation could terminate an active
  resubscription and suppress its values.
- `openStreams` diagnostics were decremented only inside `return()`, so naturally
  completed streams leaked the counter; the lease is now idempotent and closes on
  natural completion.
- Buffered values could still be yielded after `return()`.
- The error terminal now clears the replay ring buffer; clean completion still
  drains it.

**React**

- Readiness subscriptions were unstable across re-renders.

**Android**

- `StreamHub` started the upstream provider Flow before the first consumer's
  `SharedFlow` subscription was registered. A provider that emits synchronously
  could run ahead of the consumer that opened it: with `replay = 0` the head of
  the stream was dropped, and a terminal emitted in that window was lost, so the
  consumer hung. The upstream now starts from inside the consumer's collector
  after `onSubscription`.
- A hub entry whose upstream had terminated, or whose last consumer had left,
  could be revived by the next `attach()` for the same key. The late consumer
  received a stale terminal, or joined an entry that the cancelled upstream then
  evicted. Entries are now closed exactly once and never revived; a later attach
  gets a fresh entry and a fresh provider invocation, matching iOS.
- A consumer that received a replayed terminal before `attach()` returned read an
  uninitialised `lateinit` Job and threw `UninitializedPropertyAccessException`
  into the engine scope. Consumers now end themselves from their own collector.
- The 28 unit tests quarantined behind those races (`QUARANTINED(WS-5)`) are
  un-quarantined; the Android suite executes 158/158.

**iOS**

- `Router.isFinalClosed` and `Router.readinessDelta` in the shipped Swift engine
  never compiled — `isFinalClosed` had never compiled at all, and `readinessDelta`
  regressed on 2026-07-04 and stayed broken for 23 days because no CI job builds
  `packages/core/ios`. Both are fixed and the committed `ios-facade` XCFramework
  was regenerated from the repaired sources.
- The committed `ios-facade` `.swiftinterface` files still declared
  `CloseReason.replacingGraceMs` after the dead constant was removed, so the
  `iOS Facade` gate — which `release.yml` depends on — was red on every push to
  `main`. The interface files are back in sync with the source.
- `paramsHash` rendered every non-nil parameter as `Optional("value")` instead
  of `value`, so any stream with a non-null parameter hashed differently on iOS
  and Android. Values are now rendered like Kotlin does, and golden-value tests
  computed with the Kotlin implementation pin the shared hash so a divergence in
  the stream-multiplexing key fails in CI instead of on a device.

**Runtime environment**

- Dev-mode detection read `process.env` directly from the runtime and misdetected
  the environment; it now defaults to production when no Node environment is
  present.
- Typecheck fixtures are excluded from the package output.

## [0.0.1-beta.2] - 2026-06-25

Corresponds to commit `049177c` — exposes the iOS BridgeKit engine as a
C++-clean, SPM-consumable facade.

Nothing further is recorded. This release predates any changelog discipline in
this repository, and its contents beyond that commit are not reconstructable.

## [0.0.1-beta.1] - 2026-06-23

Published from an uncommitted version state: `packages/core/package.json` read
`83.0.0` at the time, so this release cannot be traced to a repository commit and
its contents cannot be reconstructed. Recorded here only so the published version
history is complete.

## [0.0.1-beta.0] - 2026-06-23

First publish of `@malopezr7/bridgekit` to npm. Published from the same
uncommitted version state as `0.0.1-beta.1` (`packages/core/package.json` read
`83.0.0`), so it likewise cannot be traced to a repository commit. Recorded here
only so the published version history is complete.

Note: the npm `latest` dist-tag still points at this version, not at
`0.0.1-beta.2`. Installing without an explicit version resolves to this build.
