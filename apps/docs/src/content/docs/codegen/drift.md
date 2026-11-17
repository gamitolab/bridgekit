---
title: Contract evolution & OTA
description: How to change a contract when the JS bundle ships over the air and native hosts ship through the stores — bridgekit compat in CI, supports(member) at runtime, what counts as breaking, and what a skewed call gets.
sidebar:
  order: 4
---

The JS bundle and the native host ship **independently**: the bundle over the air (OTA), the
host through the app stores. A new bundle therefore runs against every host version users
still have installed. Skew is normal; this page is how to keep it safe.

## The workflow

1. **Commit the generated output with each host.** `bridgekit generate` writes
   `bridgekit.lock` next to the bindings; commit it in the host repository so every host
   release tag holds the lock that host was built with.
2. **Before shipping a bundle, run `bridgekit compat` against every supported host.** It
   compares each old host lock with the lock your new contracts produce and exits `1` when
   a change is breaking.
3. **At runtime, gate new members with `supports(member)`.** A bundle may add members; it
   must not call them on a host that does not have them.

```bash
LOCK=android/app/src/main/java/com/myapp/bridgekit/generated/bridgekit.lock
for tag in android-v1.4.0 android-v1.5.0; do
  git show "$tag:$LOCK" > "old-$tag.lock"
  bridgekit compat "old-$tag.lock" "$LOCK" || exit 1
done
```

Run the same loop for the iOS lock: hosts on both platforms must accept the bundle.

## What counts as breaking

`bridgekit compat <old.lock> <new.lock> [--json]` classifies every contract and member
change (`packages/cli/src/compat.ts`):

| Change | Verdict |
|---|---|
| member added | compatible — older hosts lack it, so the bundle must check `supports()` before using it |
| contract added | compatible |
| member removed | breaking — a call from either side gets `METHOD_NOT_FOUND` |
| member hash changed | breaking — the member's signature changed |
| contract removed | breaking — as a removed member, for every member |

A member's hash covers its kind and its params, result and value schemas
(`packages/core/src/contract/hash.ts`). So a renamed field, a changed type, a field made
required or optional, a member turned from `Void` into `Async`, and **a literal or enum value
added** where an older host decodes it are all hash changes, and all breaking: generated
native decoders reject a value their enum does not list. A state's initial value, a
`timeoutMs` and the stream flags (`latestOnly`, `sticky`) are not in the hash, so changing
them is not reported. Locks without member hashes
fall back to the contract hash and report a breaking `contract-changed`.

Exit codes: `0` nothing breaking, `1` something breaking, `2` a lock could not be read.
`--json` prints only the report.

The rule that follows: **add, never remove or change.** To change a member, add a new one
(or a new contract id) and keep the old one until no supported host lacks the new one.

## `supports(member)`: does this host have it?

Native hosts announce each contract's member hashes when JS connects and when a native
provider is registered. The contract handle compares them with the bundle's own:

```ts
import { Async, defineContract, t } from '@gamitolab/bridgekit/contract';

export const AppHost = defineContract('app.host', {
  methods: {
    openUrl: Async(t.object({ url: t.string() }), t.boolean()),
    openUrlInApp: Async(t.object({ url: t.string() }), t.boolean()), // added later
  },
});

const host = AppHost.getState();
async function open(url: string): Promise<boolean> {
  return host.supports('openUrlInApp') === true
    ? host.openUrlInApp({ url })
    : host.openUrl({ url });
}
```

| `supports(member)` | Meaning |
|---|---|
| `true` | the native host declares the member with the same hash |
| `false` | the host sent member info and the member is absent or its hash differs (or it is not a member of this contract) |
| `undefined` | unknown: no native provider in this scope, the provider is a JS one, or the host sent no member info (older hosts; an empty map counts as none) |

Treat `undefined` as "do not rely on new members". The check reads at call time and costs
no native call. `supports` is a reserved consumer name, like `state` and `isProvided`.

Hosts on iOS announce member hashes (`packages/core/ios/engine/Router.swift`). Check the
release notes for Android before relying on `supports()` returning `true` there; until a host
announces, it returns `undefined`.

## What a skewed call gets

When a bundle calls a member the host's generated binding does not have, the call fails on
its own; nothing else is affected:

| Member kind | What JS gets |
|---|---|
| `Async` | the promise rejects with `METHOD_NOT_FOUND` |
| `Sync` | the call throws `METHOD_NOT_FOUND` |
| `Stream` | the stream ends with an error (see below) |
| `Void` | dropped, warned and reported through `diagnostics.onFireDropped` |
| `State` | no error; the host never writes the key, so JS keeps the contract's initial value |

An unknown stream member ends with `METHOD_NOT_FOUND` on iOS. Older Android engines end it
with `PROVIDER_ERROR`; see the release notes.

A changed signature is worse than a missing member: the call reaches the provider and fails
to decode (`VALIDATION_FAILED`), or decodes into the wrong shape. That is why
`bridgekit compat` treats a hash change as breaking.

## JS from this release on a 0.3.0-alpha.5 host

`packages/core/src/runtime/__tests__/alpha5Compat.native.test.ts` pins this JS against a fake
host that follows the 0.3.0-alpha.5 engine:

- The 64-bit `epoch` and `seq` the host sends (BigInt in JS) are accepted, and its readiness
  deltas drive `isProvided()`. Such a host sends no member hashes, so `supports()` returns
  `undefined`.
- Calls, streams and state reads work. State observation replays the current value, and
  provider loss marks an observed value `'stale'` while keeping it.
- Streams get **no terminal** when the native provider binding closes: the
  `CONTRACT_NOT_PROVIDED` terminal needs a newer host.
- Use **one `BridgeKitJs` instance per JS runtime**. When a second instance connects, the
  host moves to a newer epoch and rejects the older instance's invokes, stream opens and
  state writes with `BRIDGE_NOT_READY`.

## The contract hash

A 32-bit hash over the normalized descriptor is baked into the generated native binding and
the JS descriptor, and every call envelope carries the caller's hash. The receiver only
observes a mismatch: JS logs it once per contract and hash pair in dev builds, Android traces
it, iOS ignores it. Rejecting skewed calls (`INCOMPATIBLE_CONTRACT`) exists behind an
internal switch that is off. Use `bridgekit compat` before shipping and `supports()` at
runtime instead.

## `bridgekit.lock`

`generate` writes one lock into `--out-dir` (so Kotlin and Swift outputs each have their own):

```json
{
  "lockVersion": 2,
  "generator": "0.3.0-alpha.6",
  "platform": "kotlin",
  "contracts": {
    "app.host": {
      "hash": "8e552bd7",
      "members": { "methods.openUrl": "fb545690" }
    }
  }
}
```

`hash` is the contract hash and `members` the per-member hashes, keyed `methods.<name>`,
`streams.<name>`, `state.<name>`. `--check` compares the contract hash, the member list and
hashes, and the platform; `lockVersion` and `generator` are metadata it ignores, and older
locks without them still read. The lock lets the host's CI verify its bindings and run
`bridgekit compat` without the contracts' TypeScript sources.

## `--into <path>` — tool-owned cross-repo copy

When the contracts live in one repo and the bindings must land in another, `--into` copies
everything `generate` wrote (lock included) into an existing directory:

```bash
bridgekit generate \
  --platform swift \
  --out-dir ios/contracts/generated \
  --into ../my-ios-app/inbox/contracts
```

`--check --into <path>` checks both locations, so a stale mirror (the copy the host compiles)
fails CI too.

:::caution[Binary compatibility, separately]
Contract evolution is about contracts. The native ABI between BridgeKit and
`react-native-nitro-modules` is separate: the host app chooses React Native and Nitro,
BridgeKit declares peer ranges (`react-native` >= 0.86, `react-native-nitro-modules` ^0.37),
and its Nitrogen output matches the Nitro peer minor. A Nitro minor bump needs a BridgeKit
release.
:::
