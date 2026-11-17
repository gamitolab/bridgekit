---
title: Limitations & non-goals
description: An honest accounting of what BridgeKit is today, what is still deferred, and the transport's hard limits.
sidebar:
  order: 2
---

Read this before you build something that assumes a capability BridgeKit doesn't have yet.
The line between *built*, *deferred*, and *out of scope* matters.

## Built today

Bidirectional and cross-platform, on **both** Android (Kotlin) and iOS (Swift).
CI runs the unit tests of each runtime, the generated-code compile checks, and
(for iOS transport changes) the Nitro-layer XCTests on a simulator; it does not
run the example apps on a device:

- The **Kotlin runtime** — registry, router, epoch manager, park buffer, state store,
  ServiceLoader discovery.
- The **Swift runtime** — `Router`, `StateStore`, `StreamHub`, `OutboundCaller`, the Nitro
  C++/Swift seam, `BridgeState`, `BridgeKitDiagnostics`, and `BridgeKitRuntime.default`.
  The remaining gaps with Android are listed in `KNOWN_ISSUES.md`.
- The **TypeScript runtime** — registry, dispatcher, typed proxies, state mirrors, React
  hooks, marker contract hooks.
- The **code generator** for **both** targets — `bridgekit generate --platform kotlin`
  and `--platform swift`, both schema (`t.*`) and marker authoring styles, with hash parity,
  `bridgekit.lock`, drift `--check`, and `--into`.
- **All four markers in both directions**: Async / Void / Stream / State, native→JS and
  JS→native, including JS→native state push.
- **Local-first resolution** for pure-JS providers.
- The generic **Nitro transport** (the single Nitrogen-built component) on both platforms.
- **Shared and feature-owned host contracts** — a globally-provided host contract plus
  contracts owned and provided by a single feature at `Scope.Feature(...)`. See
  [migrating a feature](/guides/migration/).

## Still deferred

Part of the design and the API is shaped to accommodate them, but **not** built today:

| Area | Status |
|---|---|
| **Web transport** | Deferred. `LoopbackTransport` runs pure-JS providers in-process (web / test / standalone), but there is **no** formal web bridge yet. Local-first resolution already enables a pure-JS web target without a native side; a real transport is the remaining work. |
| **Binary payloads** | `t.binary()` crosses as a Base64 string with one decode rule in every runtime (padded or unpadded accepted, padded emitted). There is no raw binary channel: the wire protocol carries no blobs, so large payloads pay the Base64 size and copy cost. |
| **Gradle-plugin discovery** | Discovery is ServiceLoader-based on Android and explicit registration at app init on iOS; a Gradle plugin remains a non-goal. |

## Incremental adoption

BridgeKit is built to land in an existing app **incrementally**. You can move a feature onto a
BridgeKit contract a few actions at a time and leave the rest on whatever bridge mechanism the
app already uses — the two coexist at runtime, so a migration never has to be a big-bang
rewrite. The [migration guide](/guides/migration/) walks through moving a feature one contract
at a time.

## Explicit non-goals

Stated outright in the design and still true:

- A **web transport** today (see above) and raw binary payloads (`t.binary()` is Base64 text).
- Full version negotiation. Evolution is additive: `bridgekit compat` checks a bundle
  against host locks before shipping, and `supports(member)` checks a host at runtime; see
  [Contract evolution & OTA](/codegen/drift/).
- **More than one JS runtime per process.** A second JS dispatcher connecting replaces the
  first: the first gets nothing more, its streams stop and its calls fail with
  `BRIDGE_NOT_READY`. Use one `BridgeKitJs` instance per runtime.
- Multi-React-instance beyond instance scoping.

## Hard transport limits

These are properties of the wire format, shared by both platforms — not roadmap items:

- **No binary payloads** in AnyMap (no blobs / `ArrayBuffer`; a top-level `ArrayBuffer` param is
  a possible *future* extension). `AnyMap` is **map-only** — scalars and arrays cross wrapped
  as `{ v: <value> }`.
- **No nested functions** in payloads.
- **No sync path native→JS** — `onInvoke` is Promise-returning. `querySync` is
  **native-provided only**; JS cannot be called synchronously from native. The
  provider runs on the calling JS thread, so keep it to an in-memory lookup
  (nothing measures or enforces this).
- **Stream buffers.** Delivery behind a slow consumer is bounded at 64 values and drops
  the oldest first, on both platforms and for a JS `for await` consumer. Drops are counted
  (`dump().streamDrops` in JS, `BridgeKitDiagnostics.dropCount` on iOS; Android counts the
  JS→native path only).
- **Readiness timeout defaults to 5000 ms.** JS callers can override it per call
  (`awaitProvided(C, { timeoutMs })`); the native engines' value is not
  configurable. The native `awaitProvided` (Kotlin and Swift) defaults to 30 s.
- **Replacing a native provider does not hold in-flight calls.** A call that races
  a re-provide may fail with `CONTRACT_NOT_PROVIDED` (KNOWN_ISSUES RT-CORE-01).
  Mirrored state shows `Replacing` for a 250 ms grace window before `Unprovided`.
  The JS registry has its own 1500 ms grace window for JS providers.
- **Fire-and-forget is unconfirmed.** A `Void` call never throws or rejects; a
  failure is warned, counted (`dump().counters.firesDropped`) and reported to
  `diagnostics.onFireDropped` listeners, but the caller cannot react to it.
- **`AbortSignal` is JS-side only.** Aborting an `Async` call rejects it with `CANCELLED`
  and discards a late result; the native provider is not told and keeps running.

## Correctness notes worth knowing

A few state/epoch edge cases to keep in mind:

- Subscribing to native state replays the current value (iOS and Android), and an
  unsubscribed JS `get()` / `status()` on a natively provided contract reads
  through to native.
- State status: `'initial'` only before the bridge connects, `'unprovided'` once connected
  with no provider, `'stale'` while a replacement may follow or JS reconnects. The hooks and
  the handle apply the same rule.
- On iOS, a native→JS call in flight when JS reloads fails at once with `BRIDGE_NOT_READY`.
  On Android it waits for its call timeout.
- Stream replay (`latestOnly` / `sticky`) lasts only while the stream is open.
  Values that must survive a provider rebind or a JS reload belong in state.

:::note[How to read this page]
It's here so you size your work against what's *real today* versus what the
design still reserves room for. `KNOWN_ISSUES.md` in the repository is the
detailed list of open gaps.
:::
