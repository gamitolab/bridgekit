---
title: Observability & debugging
description: dump() on JS, Android and iOS, dev tracing, fire-and-forget counters and error context.
sidebar:
  order: 3
---

When a contract "isn't working", call `dump()` on the side that should see the provider first.
It answers the two questions that usually matter: *is the binding present in the scope I'm
resolving?* and *which epoch is current?*

## `dump()`

Every runtime has one.

**JS** — `dump()` on a `BridgeKitJs` instance returns an object:

```ts
import { getDefaultBridgeKit } from '@gamitolab/bridgekit';

const state = getDefaultBridgeKit().dump();
// state.bindings        — JS providers per contract + scope
// state.mirrors         — state mirrors per contract + scope
// state.nativeReadiness — which native contracts JS knows are provided
// state.openStreams     — current count of open stream subscriptions
// state.streamDrops     — values dropped by bounded consumer queues
// state.counters        — { calls, errors, firesDropped }
// state.epoch           — current connection generation
```

**Android and iOS** — `dump()` returns a `String`; it does not log anything by itself. Log it
where you need it:

```kotlin
Log.d("BridgeKit", BridgeKit.default.dump())
```

```swift
print(BridgeKitRuntime.default.dump())
```

Both contain the epoch, the bindings, the open stream pumps, the park buffer, the state
store and a line of `BridgeKitDiagnostics` counters.

## Dev tracing

- **JS** — in dev builds BridgeKit logs one `console.debug('[bridgekit]', event)` per op with
  the op, contract, member, scope key, duration and error code. The default follows `__DEV__` /
  `NODE_ENV`; turn it on or off with `setBridgeKitDevTracing(enabled)`.
- **Android** — `BridgeKit.devTracing` (default: the library's `BuildConfig.DEBUG`) writes one
  logcat line per op under the `BridgeKit` tag:
  `op|contract|member|scope|code|durationMs|epoch`.
- **iOS** — `BridgeKitDiagnostics.devTracing` (on in `DEBUG` builds) writes the same
  `op|contract|member|scope|code|durMs|epoch` line per op to `os.Logger` (subsystem
  `com.bridgekit`). Counters: `callCount`, `errorCount`, `dropCount` (stream values dropped
  behind a slow consumer), `fireFailCount`, `seamEncodeFailureCount`, `decodeFailureCount`;
  `dumpCounters()` and `reset()`.

## Dropped fire-and-forget calls

A `Void` call never throws, so its failures are only visible here. In every build JS warns
once per contract member and error code, counts the drop in `dump().counters.firesDropped`, and
calls every `diagnostics.onFireDropped` listener:

```ts
import { diagnostics } from '@gamitolab/bridgekit';

diagnostics.onFireDropped(({ contractId, member, code, message }) => {
  reportToCrashlytics(`${contractId}.${member} ${code}: ${message}`);
});
```

On iOS, failed native→JS fires count in `BridgeKitDiagnostics.fireFailCount`.

Every call envelope carries a `correlationId`, but the trace lines above do not print it.

## Errors carry their context

Error envelopes and `BridgeError`s carry the contract, member and scope where they are known,
so a failure names the call that failed:

```text
[bridgekit] CONTRACT_NOT_PROVIDED: contract 'app.host' not provided in scope feature:YourApp.Feature within 5000ms
```

See [Wire protocol & errors](/runtime/wire-protocol/) for the codes.

## Fire-and-forget is counted

A JS `Void` call never throws or rejects. When it is dropped (the payload does not encode, no
provider is bound, the member is missing, or the provider throws), it is counted in
`dump().counters.firesDropped`, and dev builds log a warning.

If the caller must know a call succeeded, declare it `Async` (with a `t.void()` result if there
is nothing to return).
