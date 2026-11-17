---
title: Roadmap
description: The acceptance scenarios BridgeKit is built against, what CI checks, the first adoption, and what is still open.
sidebar:
  order: 3
---

The roadmap is anchored to a concrete set of acceptance scenarios. The example
apps under `apps/` exercise them by hand on a device; CI does not run them on a
device or simulator. What CI does check on every pull request: the JS, Kotlin
(JVM) and Swift (host) unit tests, the generated-code compile checks,
`generate --check` for the example apps, the Expo plugin tests and the iOS seam
retention check; changes to the iOS Nitro transport also run its XCTests on a
simulator, and packaging changes (plus `main` and every core release) package the Callstack
brownfield example and build its host in Release.

## Acceptance scenarios

| # | Scenario |
|---|---|
| 1 | Native→RN typed query **and** RN→native typed query (bidirectional round trip). |
| 2 | Stream native→JS **and** JS→native (collection + cancellation reaching the JS producer's teardown). |
| 3 | State: first-render read of a global value; observe on both sides; `Unprovided` on close; re-provide reset. |
| 4 | **Runtime reload mid-stream** — provider stream cancelled, no dead-callback pumping, new epoch, mirrors re-hydrate. |
| 5 | **Two simultaneous instances** of one feature — instance-scoped providers isolated. |
| 6 | ServiceLoader discovery in a **minified release build** (R8 consumer rules, Android). |
| 7 | Payload with `{ a: undefined }` crosses safely (encoding runs in every build). |
| 8 | Skew: a newer bundle calls a member an older host lacks and gets an error for that call (see [Drift](/codegen/drift/) for the per-platform code). |
| 9 | Kotlin `consume` from a coroutine on the main thread works and does not block it. |
| 10 | `dump()` shows live bindings / streams / state / epoch — on Android and iOS. |

## First adoption — shipped

The first real-world adoption is done, not planned:

1. **Adoption & freeze.** The legacy action API / ad-hoc `appGet*` getters / raw native event
   emitters are frozen — no new actions or modules.
2. **First stream.** The highest-value, smallest-surface case (a native polling flow) moved to a
   typed stream.
3. **Feature-owned contract.** A pilot feature owns a feature-scoped contract, provided natively
   at `Scope.Feature("YourApp.Feature")`; shared capabilities like localisation and analytics
   consume the global `example.host`; genuinely host-level actions stay on the app's existing
   dispatcher. Runtime-proven (a `Sync` `isLoggedIn` JS→native returned `true`; an analytics
   call fired end-to-end).
4. **SPM end-state.** The host app iOS integration is **pure SPM** — no CocoaPods, no C++
   interop in the app target (`@_implementationOnly import BridgeKit`). This is the target
   end-state for all the host app feature integrations.

The full before/after is in [Migrating a feature to BridgeKit](/guides/migration/).

## Platform expansion

| Target | Status |
|---|---|
| **Android** | Kotlin runtime + codegen. |
| **iOS** | Swift runtime + codegen; the host app end-state is pure SPM. Remaining gaps with Android are in `KNOWN_ISSUES.md`. |
| **Web** | The open frontier. `LoopbackTransport` already runs pure-JS providers in-process; a **formal web transport** is the remaining work. |

:::tip[Where to verify status]
The code and the contract are the authority on what's landed. This page reflects current
state; check the package and the changelog before depending on anything described as future.
:::
