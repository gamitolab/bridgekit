---
title: Core concepts
description: The vocabulary of BridgeKit — contract, provider, consumer, scope, binding, state, stream, epoch — defined precisely.
sidebar:
  order: 3
---

BridgeKit has a small, precise vocabulary. Learn these eight words and the rest of the docs
read cleanly.

## Contract

A typed surface with a **stable string id** and no implementation. Ids are dot-separated
lowercase segments, `<owner>.<surface>` (e.g. `example.host`, `bridgekit.demo-host`);
`defineContract` rejects any id that does not match `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`. A contract declares three kinds of members:
**methods**, **streams**, and **state**.

A contract is a runtime-introspectable value, not just a type. That single fact buys a lot:
typed mocks, codegen that loads the contract module and reads its descriptor (no AST
parsing), and schema-driven encoding at the boundary.

## Provider

The **implementation** of a contract. It can live in Kotlin, in Swift, or in JS. The rule is strict: **exactly one live binding
per `(contract, scope)`**.

## Consumer

The other end — it resolves a **typed proxy** from the provider. A consumer can be on the
opposite side (native consumes a JS provider) or the **same** side (JS consumes a JS
provider, resolved locally without crossing the bridge).

## Scope

Where a binding lives and how it's resolved:

- `global` — one provider for the whole app.
- `feature(name)` — scoped to a feature.
- `instance(feature, tag)` — scoped to one instance of a feature surface.

Resolution walks **instance → feature → global**, so a feature-specific override falls back
to a global default automatically.

## Binding

A provider registered in a scope. It has a **handle**; closing is handle-scoped. Closing a
native binding ends every stream open on it with one `CONTRACT_NOT_PROVIDED` terminal, and
consumers see its state as unprovided.

## State

A **provider-owned** value that is observable and synchronously readable by the other side.
It is single-writer: the native state store rejects a JS write with `NOT_PROVIDER` when native
owns the binding. Its initial value is required in the contract, which seeds both the native
store and the JS mirror, so reads return a value before any provider exists. Native consumers
see availability as part of the value:

```text
BridgeValue<T> = Available(value) | Initial(value) | Replacing(lastKnown) | Unprovided(lastKnown)
```

JS consumers read the value with `get()` and the availability with `status()`
(`'initial'` only before the bridge connects, `'unprovided'` once connected with no provider,
`'provided'`, and `'stale'` while a replacement may follow), and whether the host has a given
member with `supports(member)`.

## Stream

A typed, cancellable flow of values. It replaces both events and polling. Values are
buffered, not conflated (Android and a JS `for await` consumer keep 64 and drop the oldest;
iOS does not bound its buffer). `latestOnly` / `sticky` replay the last value to a subscriber
that joins while the stream is open. Native shares one upstream collection per contract,
member, scope and parameters across subscribers.

## Epoch

One **JS-runtime connection generation**. The JS runtime can be recreated during the app's
life, so connecting the dispatcher is an *epoch swap*, not a one-time event. Prior-epoch
streams and calls are ended or rejected, and JS-provided contracts are unprovided until the new
bundle registers them. Nothing re-subscribes for you.

---

## How they fit together

```text
        defineContract('app.host', { methods, streams, state })
                                │
                 ┌──────────────┴───────────────┐
            PROVIDER                         CONSUMER
       (one per scope)                  (typed proxy)
   Kotlin, Swift or JS impl             C() / consume(C)
                                │
                          a BINDING in a SCOPE
                                │
                     STATE · STREAMS · METHODS
                                │
                     all tied to an EPOCH
```

With the vocabulary in hand, head to **[Defining a contract](/contracts/defining/)** to see
how methods, streams and state are declared, or the **[Quick start](/start/quickstart/)**
for an end-to-end round trip.
