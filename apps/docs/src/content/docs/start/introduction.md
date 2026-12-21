---
title: What is BridgeKit
description: A typed, bidirectional contract layer between React Native and native code that replaces ad-hoc bridges, event emitters and manual codecs.
sidebar:
  order: 1
---

**BridgeKit** (`@gamitolab/bridgekit`) is a typed, bidirectional communication system between
React Native (JavaScript) and native code. A single TypeScript **contract** is the source
of truth for every crossing of the JS ↔ native boundary. From that one file you get:

- A **typed consumer** on the JS side: the contract is itself a hook (`Contract()`).
- A generated **Kotlin interface** and **Swift protocol** to implement natively.
- **Streams** with sharing and cancellation.
- **Observable, synchronously readable state**.
- A **code generator** (`bridgekit generate`) whose `--check` mode fails when the committed
  native bindings no longer match the contracts.

The contract is simultaneously TypeScript types, runtime metadata, and codegen input — so
the types you write are the types you get on both sides, and the wire encoding is derived
from the same schema.

## The problem it solves

In the classic React Native setup, every native ↔ JS crossing is hand-built:

- A Nitro module (or `NativeModule`) defined per surface.
- Hand-written codec logic to marshal arguments and results.
- A **separate** `NativeEventEmitter` registration for anything push-based.
- **No type safety across the boundary** — a typo in an event name or a renamed field is a
  runtime crash, not a compile error.

That boilerplate multiplies per feature, drifts out of sync between platforms, and produces
a recurring class of bugs: `sanitizeParams` crashes on unexpected payloads, dead-callback
emitters after a runtime reload, and render code gated on "is the value ready yet?".

BridgeKit collapses all of that to a single workflow:

```text
define one TypeScript contract  →  run the code generator  →  implement the generated interface
```

The native crossing is handled by **one fixed, generic transport** compiled inside BridgeKit
(three Nitro hybrid objects). Your feature code never touches a Nitro type, and Nitrogen is used
only to build that transport, never for feature contracts.

## What makes it different

#### Bidirectional by design

The same four primitives — **async** call, **fire**-and-forget, **stream**, and **state** —
work whether native provides and JS consumes, or JS provides and native consumes. This is
not two systems bolted together; it's one wire protocol used symmetrically.

#### Streams instead of events

A stream is a typed, cancellable flow of values. It replaces both the `EventEmitter` pattern
(push) and polling (pull). Values are buffered, not conflated; the buffer limits per runtime
are described in [JS → Native](/directionality/js-to-native/#streams-native--js).

#### State you can read synchronously

State is provider-owned and observable, and its initial value is **required** in the
contract. That seeds both the native store and the JS mirror before any provider binds, so
`get()` always returns a value of the declared type, and render code does not have to gate on
readiness.

#### Survives the real lifecycle

The JS runtime can be destroyed and recreated during the app's life (a ReactHost restart, not
just a dev reload). BridgeKit models this as an **epoch** swap: prior-epoch streams and calls
are ended, JS-provided contracts are marked unprovided until the new bundle registers them, and
native code can react through `addJsConnectionListener`.

## Where to go next

- New to the ideas? Read **[Core concepts](/start/concepts/)**.
- Ready to build? Jump to the **[Quick start](/start/quickstart/)**.
