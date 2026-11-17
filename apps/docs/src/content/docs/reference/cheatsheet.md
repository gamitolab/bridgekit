---
title: API cheat sheet
description: Every contract primitive, JS hook, and Kotlin entry point on one page.
sidebar:
  order: 1
---

One-page recall. Follow the links for detail.

## Contract primitives

| Marker | Schema DSL | Kind | Direction |
|---|---|---|---|
| `Sync(result)` / `Sync(params, result)` | `t.querySync(result)` / `t.querySync(params, result)` | sync read | native-provided only |
| `Async(result, opts?)` / `Async(params, result, opts?)` | `t.query(result)` / `t.query(params, result, opts?)` | async call | either |
| `Void()` / `Void(params)` | `t.fire(params?)` | fire-and-forget; never throws or rejects | either |
| `Stream(value, opts?)` / `Stream(value, params, opts?)` | `t.stream(value, opts?)` | stream | either |
| `State(value, initial)` | `t.state(value, initial)` | state | either |

Markers take `t` schemas as values (`Async(t.boolean())`); type arguments
(`Async<boolean>()`) do not compile.

```ts
import { defineContract, t } from '@gamitolab/bridgekit/contract';
// markers too:
import { Async, State, Stream, Sync, Void } from '@gamitolab/bridgekit/contract';
```

## Schema types (`t.*`)

```text
t.string()  t.number()  t.boolean()  t.void()  t.json()
t.literals('a', 'b')          → Kotlin enum class / Swift enum (String wire)
t.object({ ... })             → Kotlin data class / Swift struct
t.array(T)  t.record(T)
t.optional(T)  t.nullable(T)
t.union('tag', { a: ..., b: ... })  → Kotlin sealed class / Swift enum
t.int64()                     → Long / Int64
t.date()                      → java.time.Instant / Date   (epoch ms on the wire)
t.binary()                    → ByteArray / Data   (padded Base64 emitted, padded or unpadded accepted)
t.enum({ ... })               → enum class (Int wire)
t.tuple([A, B])               → data class (v0, v1) / struct
t.oneOf([A, B])               → sealed class (Opt0, Opt1) / enum
```

Nulls: `t.nullable(T)` and `t.optional(t.nullable(T))` keep `null`; `t.optional(T)` means
absent. Natively both collapse to one `T?`, so absent and null are the same there. See
[the schema DSL](/contracts/schema/#null-and-absent-values).

## Stream options

```text
t.stream(T, { params: t.object({ ... }), latestOnly: true })
Stream(T, t.object({ ... }), { latestOnly: true })
```

`latestOnly` and `sticky` are the same: a late subscriber gets the last value
first while the stream is open. Neither survives a provider rebind or a JS
reload; use state for that.

## JS API

| Symbol | Purpose |
|---|---|
| `useBridge(C, opts?)` | typed proxy of methods and streams (React) |
| `BridgeKitProvider` | provide a `BridgeKitJs` instance (test or mock mode) to the hooks below |
| `useBridgeState(C, key)` | `{ value, status }`; `value` is `unknown` |
| `useBridgeReady(C)` | reactive readiness gate |
| `useProvideBridge(C, impl)` | provide from JS, auto-unregister |
| `getDefaultBridgeKit()` | the singleton instance |
| `bk.bridge(C, opts?)` / `bk.provide(C, impl, opts?)` | imperative forms, off the singleton |
| `binding.close(reason?)` / `binding.setState(key, v)` | handle returned by `bk.provide` |
| `streamSource((emit, end) => teardown)` | JS-provided stream source |
| `isBridgeError(e, code?)` | duck-typed error check |
| `BridgeScopeProvider` | ambient feature/instance scope |
| Marker hook: `C()`, `C(sel)`, `C.getState(bk?)`, `C.scoped(s)`, `C.useProvide(impl)` | Zustand-style |
| `consumer.state.<key>.get()` / `.status()` / `.subscribe(cb)` | typed state handle; unsubscribed reads go to native |
| `consumer.isProvided()` | the contract has a provider in this scope |
| `consumer.supports(member)` | `true` / `false` when the native host announced its members, else `undefined` |
| `diagnostics.onFireDropped(listener)` | observe dropped `Void` calls (`{ contractId, member, code, message }`) |
| `createTestBridge()` / `testProviders()` / `mockBridge(C, impl)` | testing (`@gamitolab/bridgekit/test`) |

## Kotlin API

| Symbol | Purpose |
|---|---|
| `BridgeKit.default` | shared instance |
| `provide(Contract, scope?, dispatch = BridgeDispatch.Engine) { impl }` | register a provider (the factory runs inside the call); `BridgeDispatch.Main` runs fire, async and stream factories on main |
| `consume(Contract)` | typed proxy (suspend, readiness-bounded) |
| `tryConsume(C)` / `isProvided(C)` | non-suspending alternatives |
| `awaitProvided(C, scope?, timeoutMs = 30_000)` | suspend until provided; `false` on timeout |
| `addJsConnectionListener { epoch -> }` | called on each JS connection and reload; returns `Closeable` |
| `binding.close(reason?)` | handle-scoped close (defaults to `CloseReason.Final`) |
| `BridgeKit.default.initialize(host)` | ServiceLoader discovery |
| `BridgeKit.default.dump()` | live snapshot |
| `BridgeValue<T>` | `Available` / `Initial` / `Replacing` / `Unprovided` |
| `OutboundCaller` | the frozen native→JS engine interface |

## Swift API

| Symbol | Purpose |
|---|---|
| `BridgeKitRuntime.default` | shared instance (installs itself as the native delegate) |
| `provide(Contract(), scope:, dispatch:) { impl }` | register a provider; returns a `Binding`; `dispatch: .main` runs fire and stream factories on main |
| `consume(Contract(), scope:)` | typed consumer proxy (native→JS) |
| `isProvided(C())` / `awaitProvided(C(), timeoutMs:)` | readiness checks |
| `binding.close(reason:)` / `binding.close()` | de-register the provider |
| `BridgeValue<T>` | `.available` / `.initial` / `.replacing` / `.unprovided` |
| `BridgeState<T>` | native-provided state holder (`value`, `update`, `values`) |
| `AsyncStream<T>` | stream values; client state is `AsyncStream<BridgeValue<T>>` |
| `addJsConnectionListener { epoch in }` | called on each JS connection and reload; returns a `Binding` |
| `BridgeKitRuntime.default.dump()` | live snapshot, with the `BridgeKitDiagnostics` counters |
| `BridgeKitDiagnostics` | `devTracing`, `callCount`, `errorCount`, `dropCount`, `fireFailCount`, `dumpCounters()`, `reset()` |

Import surface: `import BridgeKit`. The generated Swift files declare the contract objects,
provider protocols and structs directly in your app target — there is no separate generated
module to import. Default scope is `.global`; also `.feature(name)` and
`.instance(feature:tag:)`. See [Swift: provide & consume](/usage/swift/).

## CLI

```bash
bridgekit generate \
  --contracts 'src/**/*.contract.ts' \
  --out-dir bridgekit/generated \
  --platform kotlin \                # or: --platform swift
  [--package <pkg>] [--module <Name>] [--swift-access internal|public|package] \
  [--header <text|@file>] [--footer <text|@file>] [--check] [--into <existing-path>]

bridgekit compat <old.lock> <new.lock> [--json]   # exit 1 when the change is breaking
```

`--platform` is `kotlin` (default) or `swift`. Run it once per target with its own
`--out-dir`; each output directory has its own `bridgekit.lock`.

## Error codes

```text
CONTRACT_NOT_PROVIDED  METHOD_NOT_FOUND  INCOMPATIBLE_CONTRACT  NOT_PROVIDER
TIMEOUT  CANCELLED  PROVIDER_ERROR  VALIDATION_FAILED  BRIDGE_NOT_READY
```
