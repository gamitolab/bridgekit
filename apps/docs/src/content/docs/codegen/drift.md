---
title: Drift & cross-repo delivery
description: What a newer JS bundle gets from an older host, what the contract hash and bridgekit.lock do, and the additive-only evolution rule.
sidebar:
  order: 4
---

In a real deployment the JS bundle and the native binaries ship **independently** — the bundle is
often renovate-ignored, so skew between them is normal. This page says what
BridgeKit does about it today, which is less than a version negotiation.

## What a skewed call gets

Write contracts so that a newer bundle can run against an older host: add
members, never remove or rename them, and check `isProvided()` before relying on
a contract the host may not ship yet. There is no member-set negotiation: when a
newer JS bundle calls a member the host's generated binding does not have, the
call itself fails.

| Member kind | Android host | iOS host |
|---|---|---|
| `Async` | the promise rejects with `METHOD_NOT_FOUND` | the promise rejects with `VALIDATION_FAILED` |
| `Sync` | the call throws `METHOD_NOT_FOUND` | the call throws `VALIDATION_FAILED` |
| `Void` | dropped and counted in `dump().counters.firesDropped`; dev builds log a warning | same |
| `Stream` | the stream ends with a `PROVIDER_ERROR` terminal | the stream completes at once with no values |
| `State` | no error; the host never writes the key, so JS keeps the contract's initial value | same |

The two platforms differ because the generated Kotlin adapter reports an
unknown member as such, while the generated Swift adapter reports it as a
decode failure and returns an empty stream.

## JS from this release on a 0.3.0-alpha.5 host

A bundle shipped over the air can reach a host that still carries the
0.3.0-alpha.5 native engine. `packages/core/src/runtime/__tests__/alpha5Compat.native.test.ts`
pins this JS against a fake host that follows alpha.5:

- The 64-bit `epoch` and `seq` the host sends (BigInt in JS) are accepted, and
  its readiness deltas drive `isProvided()`.
- Calls, streams and state reads work. State observation replays the current
  value, and provider loss marks an observed value `'stale'` while keeping it.
- Streams get **no terminal** when the native provider binding closes: the
  `CONTRACT_NOT_PROVIDED` terminal described on this site needs a newer host.
- Use **one `BridgeKitJs` instance per JS runtime**. When a second instance
  connects, the host moves to a newer epoch and rejects the older instance's
  invokes, stream opens and state writes with `BRIDGE_NOT_READY`.

## The contract hash

A 32-bit hash over the normalized descriptor is baked into **both** the generated
native binding and the JS descriptor, and every call envelope carries the
caller's hash. The receiver compares it with its own:

- **JS** (receiving a native call): a mismatch is traced and, in dev builds,
  logged once per contract and hash pair.
- **Android**: a mismatch is traced (`hashSkew` in the diagnostics trace).
- **iOS**: a mismatch is not recorded.

In all three runtimes the check only observes. Rejecting skewed calls
(`INCOMPATIBLE_CONTRACT`) exists behind an internal `strictHashCheck` switch
that is off and not exposed. The generated per-member hashes (`memberHashes`)
are written into the bindings and `bridgekit.lock` but nothing reads them at
runtime.

## `bridgekit.lock`

A generated `contract id → hash` map, committed next to the generated bindings in the consuming
repo. It lets the native repo's CI verify internal consistency **without a Node toolchain** —
no need to run the TypeScript generator on the native CI.

The lock carries a `platform` field recording which emitter produced it:

```jsonc
{
  "platform": "kotlin",       // or "swift"
  "contracts": {
    "example.host": {
      "hash": "8e552bd7",
      "members": {
        "methods.getAppVersion":         "71ff3fa0",
        "methods.getCountryAndLanguage": "27aee930",
        "methods.getLiteral":            "494175a7",
        "methods.openUrl":               "fb545690",
        "methods.trackEvent":            "99cf4370"
      }
    }
  }
}
```

The lock is written into `--out-dir`, so Kotlin and Swift outputs each get their own.

## `--into <path>` — tool-owned cross-repo copy

When the contracts live in one repo and the generated bindings must land in another (e.g.
`my-android-app/features/inbox/bridgekit/`), `--into` makes that copy **tool-owned** rather
than a manual `cp`:

```bash
bridgekit generate \
  --contracts 'src/**/*.contract.ts' \
  --out-dir bridgekit/generated \
  --into ../my-android-app/features/inbox/bridgekit
```

The same applies to Swift:

```bash
bridgekit generate \
  --platform swift \
  --out-dir ios/contracts/generated \
  --into ../my-ios-app/inbox/contracts
```

## Evolution rule: additive only

> **Additive only.** New optional fields, new methods, new streams, new state keys are fine.
> **Removals and renames require a new contract id.**

This is a convention; no tool enforces it. `--check` regenerates the bindings
and fails when the files on disk or `bridgekit.lock` differ from what the
current contracts produce, which catches stale bindings, not breaking changes.
Review contract diffs for removals and renames yourself.

## Feature detection at runtime

The readiness APIs tell you whether a **contract** has a provider in a scope.
They do not tell you whether a given member exists; for that, add the member
under a new contract id, or catch `METHOD_NOT_FOUND`.

- JS: `useBridgeReady(Contract)`, `Contract().isProvided()`,
  `bridgekit.isProvided(Contract)` and `bridgekit.awaitProvided(Contract, { timeoutMs })`
- Kotlin: `BridgeKit.default.isProvided(contract)` and the suspending
  `awaitProvided(contract, timeoutMs = ...)` (default 30 s)
- Swift: `BridgeKitRuntime.default.isProvided(Contract())` and
  `awaitProvided(Contract(), timeoutMs:)` (default timeout 30 s)

:::caution[Binary compatibility, separately]
The contract hash governs **contract-level** skew. The native ABI between the BridgeKit
runtime and `react-native-nitro-modules` is governed separately by **exact version pinning**
(C++ ABI):

- The host app chooses React Native and Nitro; BridgeKit declares peer ranges
  (`react-native` >= 0.86, `react-native-nitro-modules` ^0.37) and its Nitrogen
  output matches the Nitro peer minor. A Nitro minor bump needs a BridgeKit
  release.
- **Android**: the generated-code API is marked `@BridgeKitGeneratedApiV1`.

`--check --platform swift` catches stale Swift bindings the same way `--check`
(default Kotlin) does for Android.
:::
