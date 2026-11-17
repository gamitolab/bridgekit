---
title: Threading model
description: Where provider code runs on Android and iOS, main-thread dispatch, the JS connection listener thread, timeouts and cancellation.
sidebar:
  order: 3
---

By default BridgeKit runs native provider members on its own engine threads and never hops to
the main thread for you. If a provider touches UI, either hop yourself or register it with
`dispatch: Main` / `.main`. `Sync` members always run on the calling JS thread, so keep them to
in-memory reads.

## Encoding and validation

- **Encoding** always runs. The codec walks the declared fields only, skipping `undefined` and
  functions, so raw user objects never reach the `AnyMap` converter.
- **Validation** also runs in production on the inbound side: a payload that does not match
  the schema fails with `VALIDATION_FAILED` and the field path, instead of being coerced.
  Wire skew between JS and native builds is a production concern.

## Android — Kotlin

With the default `BridgeDispatch.Engine`, async (`suspend`) members, fire members and stream
collection run on the engine (`Dispatchers.Default`). `Sync` members run on the calling JS
thread. Provider factories run where BridgeKit first needs them, unmoved by `dispatch`.

Calling a JS-provided contract from the main thread is supported: the client's methods are
`suspend` functions, so `lifecycleScope.launch { client.foo() }` suspends instead of blocking.
Do not wrap BridgeKit calls in `runBlocking` on the main thread; that blocks it like any other
`runBlocking`.

```kotlin
lifecycleScope.launch {
  val inbox = BridgeKit.default.consume(InboxFeatureContract)
  val count = inbox.getUnreadCount()
}
```

A native fire into JS (`Void`) runs in the background and swallows errors. A `Sync` call into
JS throws `UnsupportedOperationException`: JS cannot be called synchronously from native.

## iOS — Swift

With the default `.engine`, provider members run on BridgeKit's own threads and tasks; the
engine hops to the main actor only for providers registered with `dispatch: .main`. `Sync`
members run on the calling JS thread.

`Router` is guarded by an `NSRecursiveLock`, not an actor. `Sync` calls arrive on the JS thread
through the Nitro seam and must return on that thread; an actor hop would park the call on
another executor and deadlock. The recursive lock lets sync paths nest on the same thread.

The outbound call path and the readiness waiters wrap their continuations in
`OnceContinuation`, which ignores a second resume instead of crashing.

A `Sync` call into JS throws `BridgeKitError` with code `NOT_SUPPORTED`.

```swift
// Consuming a JS-provided contract from Swift:
let client: any BridgekitDemoReverseClient = BridgeKitRuntime.default.consume(BridgekitDemoReverseContract())
let greeting = try await client.greetFromJs(GreetFromJsParams(name: "iOS"))

// State: iterate in a Task, hop to the main actor for UI.
Task {
    for await bv in client.jsStatus {
        await MainActor.run { self.render(bv) }
    }
}
```

## Main-thread providers: `dispatch`

`provide(..., dispatch:)` chooses where BridgeKit runs a native provider's members. The default
keeps the engine's threads. With `Main` / `.main`:

| Member | Android | iOS |
| --- | --- | --- |
| fire (`Void`) | main thread | main thread |
| stream factory | main thread (emissions collected on the engine) | main thread |
| async (`Async`) | the `suspend` body runs on Main | started from the main actor; the body stays on main only if the method or provider is `@MainActor` (or the module defaults to `nonisolated(nonsending)`) |
| `Sync` | never hopped: the calling JS thread | never hopped: the calling JS thread |
| state | unaffected | unaffected (`BridgeState` publishes on the assigning thread) |
| `factory()` | not moved | not moved |

## JS connection listener thread

`addJsConnectionListener` callbacks run on a BridgeKit background thread (Android: a serial lane
over `Dispatchers.Default`; iOS: a private serial queue), never on the main thread and never on
the JS thread. They may run before the new bundle's JS providers have registered. Hop to the
main thread yourself if you touch UI.

## Timeouts

Two separate budgets:

- **Readiness timeout** — how long a call waits before it can be sent. On the JS side a call
  into a contract that is not provided yet waits up to 5000 ms by default (overridable per
  call). On the native side a call into JS waits for the JS dispatcher to connect, up to the
  runtime's readiness timeout (5000 ms by default on iOS).
- **Call timeout** — how long the provider has to produce a result once the call is sent. On
  native it defaults to 30 s. In JS, `Async(..., { timeoutMs })` sets it per method and `null`
  disables it; a call can override it with `{ timeoutMs }`.

A JS-side binding closed with `'replacing'` holds incoming calls for the JS registry's grace
window. Native bindings have no such window: replacing a native provider does not park calls.

## Cancellation

JS calls accept an `AbortSignal`:

```ts
import { AppHost } from './app-host.contract';

const controller = new AbortController();
const p = AppHost.getState().saveFile(
  { url: 'https://example.com/a.pdf', name: 'a.pdf' },
  { signal: controller.signal, timeoutMs: 30_000 },
);
controller.abort(); // p rejects with CANCELLED
```

Aborting rejects the JS promise with `CANCELLED`. The envelope has no cancel operation, so the
abort is JS-side only: it does not reach a native provider that is already running, and that
provider's late result is discarded. A signal that is already aborted rejects before anything is
sent.

On the native consume side, cancelling the collecting coroutine or `Task` closes the stream,
and the JS producer's teardown runs.

## The dispatcher never rejects

The JS dispatcher that serves native → JS calls catches everything and resolves
`{ ok: false, … }`; it never throws at the transport level. Native maps those results, timeouts
and dead-runtime failures to error codes.
