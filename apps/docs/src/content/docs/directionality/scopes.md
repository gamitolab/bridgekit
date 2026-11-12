---
title: Scopes, bindings & epochs
description: How a provider is located (scope resolution), how bindings are managed, and how epochs keep cross-bridge resources consistent across JS runtime reloads.
sidebar:
  order: 4
---

Three mechanisms govern *where* a provider lives, *how long* it lives, and *what happens
when the JS runtime restarts*.

## Scopes

A scope answers "which provider serves this call?". It travels in every wire envelope as
`{ kind, feature?, instance? }`.

| Scope | JS | Kotlin | Swift |
|---|---|---|---|
| global | `{ kind: 'global' }` | `Scope.Global` | `.global` |
| feature | `{ kind: 'feature', feature }` | `Scope.Feature(name)` | `.feature(name)` |
| instance | `{ kind: 'instance', feature, instance }` | `Scope.Instance(feature, tag)` | `.instance(feature:tag:)` |

Resolution walks **instance → feature → global**, so a feature-specific provider falls back to
a global one when the narrower scope has none.

On the JS side, `BridgeScopeProvider` sets the scope for a subtree, and every hook below it uses
that scope unless you pass `{ scope }` explicitly:

```tsx
<BridgeScopeProvider feature="YourApp.Feature" instance={instanceId}>
  {children}
</BridgeScopeProvider>
```

Pick an instance tag that both sides know, for example an id the native screen passes to its
React Native surface as an initial prop.

On the native side there is no scope object: provide with the scope when the surface starts and
close the returned `Binding` when it goes away (`onDestroyView` on Android; `viewDidDisappear`,
`deinit` or SwiftUI `.onDisappear` on iOS).

## Bindings

A **binding** is a provider registered in a scope. Rules:

- **Exactly one live binding** per `(contract, scope)`.
- A second `provide` for an occupied slot **replaces** the first (JS also logs a dev warning).
- `Binding.close()` is handle-scoped and does nothing if the binding was already closed or
  replaced, so a late close cannot remove its successor.
- Closing or replacing a native binding ends every stream open on it with one
  `CONTRACT_NOT_PROVIDED` terminal.

```kotlin
val binding = BridgeKit.default.provide(AppHostContract, scope) { AppHostProvider(deps) }
binding.close()
```

On Android the factory is lazy (resolved on first use) unless `eager = true` or the contract
has state; on iOS it always runs inside `provide`.

## Epochs

An **epoch** is one JS-runtime connection generation. The JS runtime can be destroyed and
recreated during the app's life (a ReactHost restart, a dev reload), so connecting the JS
dispatcher is an **epoch swap**, not a one-time event.

On each connect the native core takes a new, increasing epoch id and supersedes the previous
dispatcher. On Android, the swap:

- cancels prior-epoch stream pumps and their `Flow` collections;
- ends prior-epoch JS → native streams with `BRIDGE_NOT_READY`;
- releases native calls that were waiting for readiness;
- marks every JS-provided contract unprovided until the new bundle registers it again.

A request that still carries a prior epoch is rejected with `BRIDGE_NOT_READY`.

The connect returns a **state snapshot** of the natively provided state and the list of native
contracts, so JS mirrors and readiness start from native values. Readiness is **not
monotonic**: it drops when a provider goes away and comes back when it is provided again.

Nothing re-subscribes a stream for you across an epoch swap. To run native code on every new
connection (re-push a cache, reset host state), register an `addJsConnectionListener`; see
[Kotlin](/usage/kotlin/#js-connection-listener) or [Swift](/usage/swift/#js-connection-listener).
