---
title: Local-first resolution
description: When a JS provider exists in the same runtime, the consumer resolves locally with zero native crossing — enabling web, standalone and test targets.
sidebar:
  order: 3
---

<span class="dir-pill">JS consumes · JS provides · no bridge</span>

If a contract is **provided by JS** and **consumed by JS in the same runtime**, BridgeKit
never touches the native transport. The consumer proxy and `state()` resolve directly
against the in-runtime registry. This is **local-first resolution**.

## Why it exists

It enables pure-JS providers with no native counterpart:

- **Web target** — there is no native side at all.
- **Standalone / dev mode** — run a feature in isolation with JS-mocked host capabilities.
- **Tests** — feature logic runs in plain Jest with JS providers (`createTestBridge()`), no JSI.

## How it works

In `BridgeKitJs.bridge()`, before any transport call, the proxy checks
`registry.resolve(contractId, scope)`. If a JS-local provider exists (same-runtime JS → JS),
calls dispatch directly:

```text
bridge(C).method()  ─┐
                     ├─►  registry.resolve(id, scope)?
                     │        ├─ hit  → invokeLocalAsync / Fire / Sync / openLocalStream
                     │        └─ miss → cross to native transport
```

The local paths are `invokeLocalAsync`, `invokeLocalFire`, `invokeLocalSync` and
`openLocalStream` (`runtime/localInvoker.ts`). State served by a JS provider comes from a local
mirror.

## The localhost demo

The example app ships a contract that no native code provides, yet `Sync`, `Async` and `State`
all resolve inside JS:

```ts
// localhost.contract.ts — pure JS, local-first
import { Async, defineContract, State, Sync, t } from '@gamitolab/bridgekit/contract';

export const useLocalhost = defineContract('bridgekit.localhost', {
  methods: {
    getMotto: Sync(t.string()),
    greet: Async(t.object({ name: t.string() }), t.string()),
  },
  state: {
    mood: State(t.string(), 'happy'),
  },
});
```

```ts
// providers.ts
export const localhostImpl = {
  getMotto: () => 'Bridge the gap. Own the contract.',
  greet: async ({ name }: { name: string }) => `Hello, ${name}! Resolved entirely in JS.`,
};
```

```ts
// registerHostProviders.ts — imported once at the JS entry point
import { getDefaultBridgeKit } from '@gamitolab/bridgekit';
import { useLocalhost } from './localhost.contract';
import { localhostImpl } from './providers';

const bk = getDefaultBridgeKit();
export const localhostBinding = bk.provide(useLocalhost, localhostImpl);
```

Consuming it looks the same as consuming a native contract:

```tsx
import { useLocalhost } from './localhost.contract';

function Motto() {
  const { getMotto, state } = useLocalhost();
  const motto = getMotto();        // resolved in-runtime, no bridge
  const mood = state.mood.get();   // read from the local mirror
  return null;
}
```

Register the provider before the first consumer renders. The example app does it at module load
so the first snapshot already resolves the local state mirror.

:::tip[Same contract, both modes]
A contract authored for native can be **provided by JS in standalone mode or tests** and **by
Kotlin or Swift on device** — the consumer code does not change. Each call checks the JS
registry first and crosses the bridge only when no JS provider matches.
:::
