---
title: Wire protocol & errors
description: The call and result envelopes that every operation uses in both directions, and the full error-code taxonomy.
sidebar:
  order: 2
---

Every operation in either direction uses the same two envelopes. There is one wire format,
used symmetrically.

## Call envelope

Sent for every op, both directions (`CallEnvelope` in `packages/core/src/contract/protocol.ts`):

```jsonc
{
  "op": "invoke | invokeSync | streamOpen | streamClose | stateRead | stateObserve | stateWrite | provide | unprovide",
  "contractId": "app.host",
  "member": "saveFile",
  "scope": { "kind": "global | feature | instance", "feature": "...", "instance": "..." },
  "payload": { /* encoded params, declared fields only */ },
  "correlationId": "…",
  "epoch": 7,
  "contractHash": "…",            // optional: the caller's contract hash
  "latestOnly": true,             // optional, streamOpen only
  "sticky": true                  // optional, streamOpen only
}
```

`provide` and `unprovide` announce that a provider appeared or went away. A native host's
`provide` delta, and each `nativeProvided` entry the connect returns, may carry
`memberHashes` (a `{ "methods.<name>": "<hash>", ... }` map); JS uses it for `supports(member)`,
and a peer that does not know the field ignores it. iOS hosts send it. The receiver
compares `contractHash` with the one it knows, but only observes a mismatch (JS warns once in
dev, Android traces it); it does not reject the call.

## Result envelope

```jsonc
// success
{ "ok": true, "value": /* encoded result */ }

// failure
{
  "ok": false,
  "code": "CONTRACT_NOT_PROVIDED",
  "message": "…",                 // human-readable reason
  "contractId": "app.host",
  "member": "saveFile",
  "scope": { "kind": "feature", "feature": "YourApp.Feature" },
  "readiness": "…",               // optional
  "details": { /* optional */ }
}
```

Errors carry the contract, member and scope where they are known, so the message says which
call failed and where.

## Error codes

| Code | Meaning |
|---|---|
| `CONTRACT_NOT_PROVIDED` | No provider for `(contract, scope)` within the readiness timeout, or the native binding closed or was replaced (open streams end with it). |
| `METHOD_NOT_FOUND` | The provider does not have that member (for example a newer JS calling an older host). An unknown stream member ends with it on iOS and with `PROVIDER_ERROR` on Android. |
| `INCOMPATIBLE_CONTRACT` | Contract hashes differ and strict checking is on. Strict checking is internal and off on every runtime, so this code is not returned by default. |
| `NOT_PROVIDER` | JS tried to write state that native owns (single-writer). |
| `TIMEOUT` | The call exceeded its call timeout. |
| `CANCELLED` | The JS caller aborted through its `AbortSignal`. |
| `PROVIDER_ERROR` | The provider implementation threw. |
| `VALIDATION_FAILED` | A payload or result did not match the schema. Runs in production. |
| `BRIDGE_NOT_READY` | The JS dispatcher is not connected, or the request belongs to a prior epoch. |

On iOS, a native `Sync` call into JS fails with `BridgeKitError` code `NOT_SUPPORTED`; on
Android it throws `UnsupportedOperationException`. Neither crosses the wire.

## Errors are duck-typed, never `instanceof`

BridgeKit can exist in more than one copy in a bundle (different package versions), so match
errors by their stable `code`, not by class:

```ts
import { isBridgeError } from '@gamitolab/bridgekit';
import { AppHost } from './app-host.contract';

try {
  await AppHost.getState().saveFile({ url: 'https://example.com/a.pdf', name: 'a.pdf' });
} catch (e) {
  if (isBridgeError(e, 'TIMEOUT')) console.log('retry later');
  else if (isBridgeError(e, 'CONTRACT_NOT_PROVIDED')) console.log('show fallback');
  else throw e;
}
```

The JS dispatcher that serves native → JS calls **never rejects** at the transport level: it
catches everything and resolves `{ ok: false, ... }`. Native maps those results, timeouts and
dead-runtime failures to error codes.

## Payloads

Payloads cross as Nitro `AnyMap` values: JSON-like data. Encoding always runs and walks the
**declared fields only**, so `undefined` and functions in a user object are skipped rather
than crashing the converter. Carry 64-bit integers as `t.int64()` (a decimal string on the
wire); on Android a plain `Long` beyond `Number.MAX_SAFE_INTEGER` fails the call.
