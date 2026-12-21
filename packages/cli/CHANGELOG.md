# Changelog

All notable changes to this package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

### Changed

### Fixed

## [0.3.0-alpha.6] - 2026-12-21

### Added

### Changed

- **Breaking (iOS hosts):** the Swift emitter generates `BridgeState<T>` for
  provider state and adapters that attach to it synchronously. Hosts must
  regenerate and replace their `AsyncStream` state members.

- Generated Swift value types are `Equatable` when every member is, so a
  `BridgeState` holding one drops an equal re-assignment, as a Kotlin
  `StateFlow` does. Types that carry `t.json()` values stay non-Equatable.
- `bridgekit compat <old.lock> <new.lock>` classifies every contract and
  member change as compatible or breaking, with `--json`. Run it before
  shipping a bundle to hosts that were built with the old lock.
- `--swift-access <internal|public|package>`, `--header` and `--footer`.
- Contract files may import pure fragments through relative imports.
- The lock records its format version, the generator version and platform.
- **Breaking:** `Stream(value, params)` generates the params on both
  platforms; before, they were dropped. Providers of such streams gain a
  parameter.
- Generated Kotlin decode failures throw `BridgeKitDecodeException` with the
  value path. Generated Kotlin no longer uses `android.util.Base64`.
- Generation fails when two generated types collide or shadow a platform
  type, instead of emitting code that does not compile.
- The header marker carries the CLI version.

### Fixed

- Generated Swift decodes nested collections (for example
  `t.record(t.array(t.number()))`) through closures with a stated signature.
  Before, the decoder was one inferred expression and swiftc could fail with
  "unable to type-check this expression in reasonable time" on older
  toolchains or slower machines. Regenerate Swift bindings.
- Generated Swift always imports Foundation. A contract with a nullable member
  used `NSNull` without it and failed to compile in a host target that had no
  other Foundation import.
- Generated Swift codecs decode an explicit `null` as nil for nullable and
  optional slots at every depth (object fields, array items, record values,
  tuple slots, union fields). A present key holding nil, `NSNull`, a nil
  boxed in `Any` and an absent key all decode as nil. Before, an explicit
  `null` sent by JS made the decoder throw. Hosts must regenerate their Swift
  bindings.
- The Swift 6 compile gate now uses `swiftc -c -wmo` (region isolation is
  SIL-only; `-typecheck` was a false negative). Generated Swift 6 adapters
  pump State/streams with `AsyncStream.makeStream()` plus an
  `@unchecked Sendable` adapter; host protocols are not `Sendable`. Swift 5
  output is unchanged.
- `t.json()` inside an object, array or state compiles in Swift 6.
- A contract with no members generates Swift that compiles.
- `--check` verifies the `--into` mirror, and the lock comparison covers
  members and platform.
- Unknown members throw the engine's dedicated error from generated Swift.

## [0.3.0-alpha.5] - 2026-10-30

### Changed

- Version aligned with `@gamitolab/bridgekit` 0.3.0-alpha.5.

## [0.3.0-alpha.4] - 2026-09-22

### Changed

- Version aligned with `@gamitolab/bridgekit` 0.3.0-alpha.4.

## [0.3.0-alpha.3] - 2026-09-18

### Changed

- Published name is now `@gamitolab/bridgekit-cli`.

### Fixed

- Generated Swift marks contract classes, `init`/`inbound`/`outbound`, adapters,
  and provider/client protocols `nonisolated` under `#if swift(>=6.0)` so a
  host with `SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor` can paste the file.
  Each `#if` wraps a **complete** type (Swift cannot split `class Foo {` across
  `#endif`). Swift 5 is unchanged. Do not use `#if compiler(>=6)` — a Swift 6
  toolchain in language mode 5 would still emit `nonisolated` and fail.
  Data structs/enums are `Sendable`.

## [0.3.0-alpha.2] - 2026-09-17

### Changed

- Version aligned with `@gamitolab/bridgekit` 0.3.0-alpha.2.

## [0.3.0-alpha.1] - 2026-09-17

### Added

- `bridgekit generate --module <Name>` sets the Swift `import` (default `BridgeKit`).

## [0.2.0-alpha.1] - 2026-09-17

### Changed

- Version aligned with `@gamitolab/bridgekit` 0.2.0-alpha.1 (RN >= 0.86 / Nitro 0.37 peers).

## [0.1.0-alpha.1] - 2026-09-01

### Breaking

- **Generated code and lock files produced by `0.0.1-beta.0` are not compatible.**
  The contract hash written into `bridgekit.lock` and emitted into generated
  Kotlin and Swift is computed by a different algorithm over a different
  projection — see `@gamitolab/bridgekit` 0.1.0-alpha.1 — and the emitted codecs
  changed wire format: `oneOf` uses stable `@t: "<kind>:<hash8hex>"` tags instead
  of the positional `@k` index, `int64` is emitted and parsed as a decimal string,
  and `descriptorVersion` is gone.
- **There is no migration path and no compatibility shim.** Delete the generated
  output and `bridgekit.lock`, then re-run `bridgekit generate` against
  `@gamitolab/bridgekit@0.1.0-alpha.1`. Regenerate every platform in the same
  pass and ship them together — a peer still running `0.0.1-beta.0` output will be
  rejected as contract skew.
- **Generated filenames can change.** Contracts whose IDs normalize to the same
  base name now emit `<Base>_<hash8(id)>Contract` instead of silently overwriting
  one another. Re-run generation rather than renaming files by hand; a forced
  second-level collision is now a hard error naming both IDs.
- **Generated Swift decoders no longer call `fatalError` and no longer force-cast
  with `as!` / `as?`.** Contract skew previously aborted the iOS process, or — on
  optional results — coerced a type mismatch to `nil` indistinguishable from an
  absent value. Skew now raises `BridgeKitDecodeError`; on `AsyncStream`-shaped
  stream and state surfaces, where the generated API cannot throw, it is reported
  through `bridgeKitReportDecodeError`.
- `engines.node` is now `>=22.15.0`.

### Added

- Real-compiler verification of the emitted bindings. Generated Swift is
  typechecked with `swiftc` against the shipped `BridgeKit` framework and
  generated Kotlin is compiled with Gradle, so emitter regressions fail before
  they reach a consumer.
- Deterministic filename disambiguation on contract-ID collision:
  `<Base>_<hash8(id)>Contract`, stable and order-independent across
  regenerations.
- The contract loader transports rich state initials across its out-of-band
  channel: `bigint`, `Date`, `Uint8Array` and `ArrayBuffer` now survive the
  round-trip. Previously `JSON.stringify` threw on a `bigint` initial — the only
  initial `defineContract` accepts for `t.int64()` state — making `t.int64()`
  state unusable through the CLI entirely.
- Package metadata, a README, and the MIT `LICENSE` shipped in the tarball.

### Changed

- The contract loader communicates its token over a dedicated file descriptor
  (fd 3) rather than stdout, so logging from a contract file can no longer corrupt
  the loader protocol. This protects against accidental interference only:
  hardening against a maliciously authored contract is an explicit non-goal —
  `bridgekit generate` executes contract files as arbitrary code by design, and a
  hostile contract can forge the channel. The non-goal is documented in
  `src/load.ts`.
- The loader payload is bounded: 1 MiB, 64 levels of nesting, 10,000 nodes, with a
  matching spawn buffer. Deeply nested or oversized payloads now fail with a
  `CliError` instead of overflowing the parent decoder or hitting an implicit
  `ENOBUFS`.
- `generate` determines which generated files it owns from the previous
  `bridgekit.lock` rather than by sniffing file contents, so orphan cleanup can
  only delete files it can prove it wrote.
- The hash used for the lock and for emitted bindings comes from a single shared
  implementation in `@gamitolab/bridgekit`; the per-member copies in `lock.ts` and
  `emit/types.ts` are gone.
- Generated codec output no longer carries trailing whitespace on blank lines, so
  regenerated files diff cleanly.

### Fixed

- Swift enum-result boundary decode emitted unbalanced parentheses and an
  unwrapped `Int(exactly:)`, producing code that did not compile or silently
  mis-decoded.
- State-channel values were emitted with no schema-aware codec. Both platforms now
  encode on the provider side and decode on the caller side.
- `t.date()` and `t.binary()` state initials generated corrupt native code.
  The JSON round-trip turned a `Date` into an ISO string and a `Uint8Array` into
  an index map, while the emitters only special-cased `int64`; generation exited
  `0` and native decode threw at runtime. Initials are now emitted in wire form —
  epoch milliseconds for dates, Base64 for binary.
- Epoch literals for `date` initials boxed as Swift `Int` while the decoder
  accepted `Int64` / `Double`, so the initial was unavailable even though the code
  compiled.
- Empty collection initials were untyped: Kotlin `mapOf()` / `listOf()` could not
  infer their type arguments, and an empty Swift object emitted `[]` (array)
  instead of `[:]` (dictionary).
- `-0` was normalized to `+0` in transit, so a signed-zero initial silently became
  positive zero.
- Caller `Params` type names collided with other generated types; they are now
  suffixed through the name allocator.
- Generated identifiers and literals are escaped against the target language:
  Kotlin `$` interpolation, the Kotlin `L` int64 suffix, and Swift `\u{XX}`
  sequences.
- `generate --check` passed on an empty contract glob; it now fails closed, so a
  misconfigured path can no longer report a clean drift check.
- CLI flags given without a value resolved to `''` and were used as if provided;
  they now fail.
- The purity checker missed relative imports spread across multiple lines and
  `require()` calls.
- Non-JSON rich values inside `t.json()` initials — `Date`, `Uint8Array`,
  `bigint` — were silently emitted as maps or `nil`; they are now rejected
  explicitly.
- The generated-Swift compile harness re-declared `BridgeKitDecodeError` and
  `bridgeKitThrow` by hand and had drifted from the runtime, typechecking
  generated code against an API that no longer existed — a gate that could not
  fail. It now inlines the shipped source verbatim.
- The negative Kotlin Gradle gate returned early and reported green when its
  opt-in environment variable was unset, downgrading a compiler proof to a passing
  no-op. It now skips explicitly.
- The committed generated Swift bindings in the example apps had gone stale
  against the emitter; all 15 files were regenerated.

## [0.0.1-beta.0] - 2026-06-23

First and only publish of `@malopezr7/bridgekit-cli` on the `0.0.1-beta` line.

Published from an uncommitted version state: `packages/cli/package.json` read
`0.0.0` on this date, and the string `0.0.1-beta.0` was only written into the repo
on 2026-07-03 (`aeb9678`). This release therefore cannot be traced to a repository
commit and its contents cannot be reconstructed. Recorded here only so the
published version history is complete.

Note: the npm `latest` dist-tag points at this version.
