# @gamitolab/bridgekit

Typed, bidirectional communication between React Native and native code.
One TypeScript contract drives the JS types, the runtime metadata and the
generated Kotlin and Swift bindings.

The native transport is a [Nitro Modules](https://nitro.margelo.com) hybrid
object. It carries generic envelopes as Nitro `AnyMap` values, with a codec on
each side that encodes and validates every payload against the contract.

## Platform support

| Platform | Status | Transport |
| -------- | ------ | --------- |
| Android  | Supported | Nitro (Kotlin runtime) |
| iOS      | Supported | Nitro (Swift runtime) |
| Web      | Tests and pure-JS providers | In-memory loopback (no native code) |

> Alpha. The public API may still change before `1.0`. The two native runtimes
> implement the same contract model; the gaps that remain between them are
> listed in [`KNOWN_ISSUES.md`](../../KNOWN_ISSUES.md).

## Installation

```sh
# while in alpha, install the @alpha tag
pnpm add @gamitolab/bridgekit@alpha react-native-nitro-modules

# codegen CLI (dev dependency)
pnpm add -D @gamitolab/bridgekit-cli@alpha
```

BridgeKit is a Nitro module. After installing:

- **iOS** — `cd ios && pod install`
- **Android** — autolinking handles it; no manual steps.

**Peer dependencies:** `react`, `react-native` (>= 0.86), `react-native-nitro-modules` (^0.37).
The host app pins RN and Nitro; this package does not. Dev builds in this repo
use React Native `0.86.3` and `react-native-nitro-modules` `0.37.1`.

## Entry points

| Import | Contents |
| ------ | -------- |
| `@gamitolab/bridgekit` | Runtime + React hooks + contract layer (everything) |
| `@gamitolab/bridgekit/contract` | Contract layer only — zero side effects, safe in Node/Jest/web |
| `@gamitolab/bridgekit/react` | React hooks (`useBridge`, `useBridgeState`, `useBridgeReady`, `useProvideBridge`, `BridgeScopeProvider`) |
| `@gamitolab/bridgekit/test` | Testing helpers (`createTestBridge`, `mockBridge`, `testProviders`) |

An app may import only `@gamitolab/bridgekit/contract` and use the contract hooks:
on React Native (Metro) and in Node CommonJS the contract entry loads the runtime
the first time it is needed. In pure Node ES modules it cannot; a call that needs
the runtime fails with `BRIDGE_NOT_READY` until you add `import '@gamitolab/bridgekit';`
once at startup. The package's `sideEffects` field lists the runtime modules that
register themselves on load, so bundlers that tree-shake keep them.

---

## Quick start

### 1. Define a contract

Markers take schema **values** built with `t`, not type arguments.

```ts
// connect-host.contract.ts — provided by NATIVE, consumed by JS
import { Async, defineContract, State, Stream, t, Void } from '@gamitolab/bridgekit/contract';

export const ConnectHost = defineContract('connect.host', {
  methods: {
    isLoggedIn: Async(t.boolean()),
    installEsim: Async(
      t.object({ url: t.string(), iccId: t.string() }),
      t.literals('success', 'cancelled', 'error'),
    ),
    showLogin: Void(),
  },
  streams: {
    otpCodes: Stream(t.string()),
  },
  state: {
    connectivity: State(t.object({ online: t.boolean() }), { online: false }),
  },
});
```

Marker reference (`packages/core/src/contract/markers.ts`):

| Marker | Kind | Notes |
| ------ | ---- | ----- |
| `Async(result, opts?)` / `Async(params, result, opts?)` | async request/response | `opts.timeoutMs`: a number, or `null` for no timeout |
| `Sync(result)` / `Sync(params, result)` | synchronous read | native-provided only; runs on the JS thread |
| `Void()` / `Void(params)` | fire-and-forget | never throws or rejects (see below) |
| `Stream(value, opts?)` / `Stream(value, params, opts?)` | stream of values | `opts.latestOnly`, `opts.sticky` |
| `State(value, initial)` | observable state | `initial` must match `value` |

`params` is always a `t.object(...)`. A method or stream may not be named
`state`, `isProvided` or `supports`; `defineContract` rejects them.

### 2. Generate native bindings

The codegen lives in [`@gamitolab/bridgekit-cli`](../cli):

```bash
# Android (Kotlin) — default platform
bridgekit generate \
  --contracts 'src/**/*.contract.ts' \
  --out-dir android/src/main/java/com/myapp/bridgekit/generated

# iOS (Swift)
bridgekit generate --platform swift \
  --contracts 'src/**/*.contract.ts' \
  --out-dir ios/MyApp/bridgekit/generated
```

This produces a provider interface, a client interface, data classes or
structs, codecs and a contract object per contract.

### 3. Provide from native

Kotlin:

```kotlin
class ConnectHostProvider : ConnectHost {
  override suspend fun isLoggedIn(): Boolean = session.isLoggedIn()
  override suspend fun installEsim(params: InstallEsimParams): InstallEsimResult = /* ... */
  override fun showLogin() { /* ... */ }
  override fun otpCodes(): Flow<String> = smsRetriever.codes()
  override val connectivity = MutableStateFlow(Connectivity(online = true))
}

BridgeKit.default.provide(ConnectHostContract) { ConnectHostProvider() }
```

Swift:

```swift
final class ConnectHostProvider: ConnectHost {
  func isLoggedIn() async throws -> Bool { session.isLoggedIn }
  func installEsim(_ params: InstallEsimParams) async throws -> InstallEsimResult { /* ... */ }
  func showLogin() { /* ... */ }
  func otpCodes() -> AsyncStream<String> { smsRetriever.codes() }
  let connectivity = BridgeState(Connectivity(online: true))
}

_ = BridgeKitRuntime.default.provide(ConnectHostContract()) { ConnectHostProvider() }
```

Keep the returned `Binding` if you need to close the provider later.

### 4. Consume from React Native

The contract is itself a React hook. Its state handles are typed from the
contract:

```tsx
import { Button } from 'react-native';
import { ConnectHost } from './connect-host.contract';

function LoginButton() {
  const connect = ConnectHost();
  const connectivity = connect.state.connectivity.get();

  return (
    <Button
      title={connectivity.online ? 'Connected' : 'Offline'}
      onPress={() => connect.showLogin()}
    />
  );
}
```

`useBridge(ConnectHost)` returns the methods and streams only, and
`useBridgeState(ConnectHost, 'connectivity')` returns `{ value, status }` with
`value` typed as `unknown`. Prefer the contract hook when you need typed state.

### 5. Provide from React Native (JS → native)

```ts
// lia-feature.contract.ts
import { Async, defineContract, t } from '@gamitolab/bridgekit/contract';

export const LiaFeature = defineContract('lia.feature', {
  methods: { getUnreadCount: Async(t.number()) },
});
```

```tsx
import type { ReactNode } from 'react';
import { useProvideBridge } from '@gamitolab/bridgekit/react';
import { LiaFeature } from './lia-feature.contract';

function LiaProvider({ children }: { children: ReactNode }) {
  useProvideBridge(LiaFeature, {
    getUnreadCount: async () => store.unread,
  });
  return children;
}
```

```kotlin
// inside a coroutine: consume() and the client's methods are suspend functions
val lia = BridgeKit.default.consume(LiaFeatureContract)
val count = lia.getUnreadCount()
```

---

## Contract hook and imperative handle

`defineContract` returns a callable hook. Inside a component, `Contract()`
re-renders when any of the contract's state changes. Outside React,
`Contract.getState(bridgekit?)` returns the same consumer object, bound to the
instance you pass (or the default instance).

```ts
import { Async, defineContract, State, t } from '@gamitolab/bridgekit/contract';

export const UserContract = defineContract('user.contract', {
  methods: {
    getProfile: Async(t.object({ userId: t.string() }), t.object({ name: t.string(), email: t.string() })),
  },
  state: {
    loginStatus: State(t.literals('idle', 'active', 'error'), 'idle'),
  },
});

// In a component:     const user = UserContract();
// Outside React:      const user = UserContract.getState();
const user = UserContract.getState();
user.state.loginStatus.get();     // 'idle' | 'active' | 'error'
user.state.loginStatus.status();  // 'initial' | 'provided' | 'stale' | 'unprovided'
user.isProvided();                // true when a provider exists in this scope
user.getProfile({ userId: 'u1' }); // Promise<{ name: string; email: string }>
```

- `state.<key>.get()` and `state.<key>.status()` read synchronously. While
  something is subscribed, they return the mirrored value. When nothing is
  subscribed and the contract is provided natively, they make one synchronous
  native read, so they return the live native value, not the initial one. When
  the contract is not provided, they make no native call and return the last
  known value with status `'unprovided'` (or `'stale'`).
- `state.<key>.subscribe(cb)` calls `cb` with the current value whenever the
  value or the status changes.
- `status()` is `'initial'` only before the bridge has connected,
  `'unprovided'` once connected with no provider, and `'stale'` while a
  replacement may follow or JS reconnects. The hooks apply the same rule.
- `isProvided()` is about the contract, not a member: it says whether a
  provider (native or JS) exists in the consumer's scope.
- `supports(member)` is about a member of a native host: `true` when the host
  announced it with the same signature, `false` when the host announced its
  members and this one is missing or different, `undefined` when unknown (no
  native provider, or an older host). Gate members newer than your oldest
  supported host on it; see the docs page on contract evolution and OTA, and
  `bridgekit compat` in the [CLI README](../cli/README.md).
- `Contract.scoped({ feature, instance })` returns the same hook bound to a scope.

---

## Calls, streams and state: what to expect

**Errors.** Failed calls reject (`Async`), throw (`Sync`) or end the stream with
a `BridgeError` (`isBridgeError(err, code)`): `VALIDATION_FAILED` when params
fail the schema (checked in JS before anything is sent) or a payload fails to
decode, `METHOD_NOT_FOUND` when the host's binding lacks the member,
`PROVIDER_ERROR` when the provider throws, `CONTRACT_NOT_PROVIDED`, `TIMEOUT`,
`CANCELLED` (an `AbortSignal`; JS-side only, the native provider is not told),
and `BRIDGE_NOT_READY` when the JS runtime reloads under a call.

**Fire-and-forget (`Void`).** Calling a fire method never throws and never
rejects. If the params fail validation, no provider is bound, the member is
missing or the provider throws, the call is dropped. In every build each drop is
counted (`dump().counters.firesDropped`), warned once per member and code, and
passed to `diagnostics.onFireDropped` listeners:

```ts
import { diagnostics } from '@gamitolab/bridgekit';

const off = diagnostics.onFireDropped(({ contractId, member, code }) => {
  console.log(`dropped ${contractId}.${member}: ${code}`);
});
```

Use `Async` (returning `t.void()` if there is no result) whenever the caller
must know the call succeeded or react to a failure.

**Nulls.** `t.nullable(T)` and `t.optional(t.nullable(T))` keep `null`;
`t.optional(T)` means absent. Kotlin and Swift collapse
`optional(nullable(T))` to one `T?`, so absent and null are the same value on
the native side. A provider returning `nil` for a nullable result reaches JS as
`null`.

**Streams.** Closing or replacing a native binding ends every stream open on it
with one `CONTRACT_NOT_PROVIDED` terminal, on both platforms. Subscribe again: a
new subscription reaches the current provider. Behind a slow consumer, delivery
is bounded at 64 values and drops the oldest first; drops are counted.

`latestOnly` and `sticky` mean the same thing in all three runtimes: while the
stream is open, a subscriber that joins late receives the last value first. The
replay value lives only as long as that stream; nothing re-subscribes after a
provider rebind or a JS reload. Anything that must survive those belongs in
`State`.

**Android numbers.** A Kotlin `Long` crosses to JS as a number. A `Long`
beyond `Number.MAX_SAFE_INTEGER` (2^53 − 1) fails that call, state update or
stream with an error instead of losing precision. Carry 64-bit integers as
`t.int64()` (a `bigint` in JS, a decimal string on the wire).

---

## Native API

### Swift state: `BridgeState`

Generated Swift provider protocols expose each state as `BridgeState<T>`
(Kotlin uses `MutableStateFlow<T>`). `BridgeState` is thread-safe: read or
assign `value` from any thread, use `update { }` for an atomic
read-modify-write, and iterate `values` for the current value followed by every
change. An assignment reaches the bridge before the setter returns, in
assignment order. When `T` is `Equatable`, assigning an equal value publishes
nothing, as with Kotlin's `MutableStateFlow`. Generated value types are
`Equatable` when every member is; a type containing `t.json()` is not, so its
state publishes every assignment.

**Breaking for iOS hosts** (next release): regenerate the Swift bindings and
replace each `AsyncStream` state member.

```swift
// Before: the host kept the value, the continuations and the ordering itself
final class SessionHost: AppSessionHost {
  private let lock = NSLock()
  private var current = Session.signedOut
  private var continuations: [UUID: AsyncStream<Session>.Continuation] = [:]
  var session: AsyncStream<Session> { /* register, yield current, onTermination */ }
  func signIn(_ s: Session) { /* lock, store, yield to every continuation */ }
}

// After
final class SessionHost: AppSessionHost {
  let session = BridgeState(Session.signedOut)
  func signIn(_ s: Session) { session.value = s }
}
```

The value a `BridgeState` holds when `provide()` runs is the state's initial
value on the bridge.

### Main-thread providers: `dispatch`

`provide(..., dispatch:)` chooses where BridgeKit runs a native provider's
members. The default (`BridgeDispatch.Engine` / `.engine`) keeps the engine's
own threads.

```kotlin
BridgeKit.default.provide(ConnectHostContract, dispatch = BridgeDispatch.Main) { ConnectHostProvider() }
```

```swift
_ = BridgeKitRuntime.default.provide(ConnectHostContract(), dispatch: .main) { ConnectHostProvider() }
```

With `Main` / `.main`:

| Member | Android | iOS |
| ------ | ------- | --- |
| fire (`Void`) | main thread | main thread |
| stream factory | main thread (emissions are collected on the engine) | main thread |
| async (`Async`) | the `suspend` body runs on Main | started from the main actor; the body stays on main only if the method or provider is `@MainActor` |
| `Sync` | never hopped: runs on the calling JS thread | never hopped: runs on the calling JS thread |
| state | unaffected | unaffected (`BridgeState` publishes on the assigning thread) |

Mark a Swift provider `@MainActor` if its async methods touch UI.

### JS connection listener

`addJsConnectionListener` calls you once per JS dispatcher connection — the
first and every reload — with the new epoch. It is not retroactive: a listener
added after a connection is not called for it. Close the returned handle to
remove it. It runs on a BridgeKit background thread, never the main thread, and
may run before the new bundle's JS providers have registered.

```kotlin
val handle: Closeable = BridgeKit.default.addJsConnectionListener { epoch -> /* ... */ }
```

```swift
let handle: Binding = BridgeKitRuntime.default.addJsConnectionListener { epoch in /* ... */ }
```

---

## Brownfield (native host + packaged RN framework)

The public iOS module is **pure Swift** (`import BridgeKit`). Nitro/C++ lives in
`BridgeKitNitro`, which is what autolinking installs. A packaged RN framework
never imports Nitro, and `provide()` lives in the host, not in the framework.

"Host provides runtime" is a build mode: the host already links public
BridgeKit (Swift package or xcframework), so CocoaPods must not put a second
copy into the RN framework, `BridgeKitNitro` skips its weak seam stubs, and the
framework links with `-Wl,-undefined,dynamic_lookup` so the `BKTransport*` seam
binds from the host at load time. The host needs no symbol list, keep-alive
file, `-Wl,-u` flags or strip settings: the library keeps the seam functions
itself.

Turn the mode on in one of two ways:

- **Expo:** list the config plugin **before** the plugin that creates the
  framework target (Expo runs later plugins' mods first):

  ```json
  {
    "expo": {
      "plugins": [
        ["@gamitolab/bridgekit", { "ios": { "hostProvidesRuntime": true, "targetName": "BrownfieldLib" } }],
        "@callstack/react-native-brownfield"
      ]
    }
  }
  ```

  `ios.targetName` defaults to `BrownfieldLib`. The plugin writes
  `bridgekit.hostProvidesRuntime` to `Podfile.properties.json` and adds
  `-Wl,-undefined,dynamic_lookup` to the target; it throws on an unknown
  option, a missing target or a target that does not inherit `OTHER_LDFLAGS`.
  Without options it only checks that the mode is off.
- **Bare Podfile:** `ENV['BRIDGEKIT_HOST_PROVIDES_RUNTIME'] = '1'` at the top
  of the Podfile. When the variable is set it wins over the plugin's property.

Then:

1. Generate host contracts: `bridgekit generate --platform swift --out-dir ios/HostApp/Generated`
2. Package RN: `pnpm package:ios`
3. In the **host** Xcode project, add the remote package. URL `https://github.com/gamitolab/bridgekit.git`, exact tag `0.3.0-alpha.6`, product `BridgeKit`, package `bridgekit`:

```swift
.package(url: "https://github.com/gamitolab/bridgekit.git", exact: "0.3.0-alpha.6")
.product(name: "BridgeKit", package: "bridgekit")
```

```swift
import BridgeKit

func application(...) -> Bool {
  BridgekitDemoInitializer.configure() // your provide()s, generated contracts
  ReactNativeBrownfield.shared.startReactNative(...)
  return true
}
```

No Podfile in the host. No `NSClassFromString`. Integrated brownfield (pods in
the same app target) autolinks Nitro and injects public BridgeKit in-process.

Checks for this setup, from `packages/core`:

- `scripts/ios-seam-retention-check.sh` — links a host that references only
  `BKTransportInstall` with `-dead_strip`, strips it, and proves every seam
  function is still exported (macOS, seconds, no Xcode project).
- `scripts/ios-nitro-tests.sh` — runs the Nitro-layer `AnyMapCodecTests` on an
  iOS simulator with NitroModules linked. It rewrites `apps/example/ios`'s
  `Podfile.lock` and project; discard that diff and run a plain `pod install`
  afterwards.

---

## Scoping

Use `BridgeScopeProvider` to isolate contracts to a feature or instance:

```tsx
import { BridgeScopeProvider } from '@gamitolab/bridgekit/react';

// Feature scope — multiple instances of the same feature do not cross-talk
<BridgeScopeProvider feature="checkout" instance={cartId}>
  <CheckoutFlow />
</BridgeScopeProvider>
```

---

## Auto-discovery (Android feature modules)

```kotlin
class ConnectBridgeModule : BridgeKitModule {
  override fun register(bridgekit: BridgeKitApi, host: BridgeKitHost) {
    bridgekit.provide(ConnectHostContract) { ConnectHostProvider(host.locate()) }
  }
}
// Register via META-INF/services/com.bridgekit.discovery.BridgeKitModule
```

---

## Testing

**JS.** `createTestBridge()` returns an isolated instance over an in-memory
loopback transport. Bind the contract handle to it with
`Contract.getState(bridgekit)`; for components, `testProviders()` returns a
wrapper that provides its own instance to every hook below it. No `jest.mock`
of the contract module is needed.

```ts
import { createTestBridge } from '@gamitolab/bridgekit/test';
import { ConnectHost } from './connect-host.contract';

const { bridgekit } = createTestBridge();
bridgekit.provide(ConnectHost, { isLoggedIn: async () => true });

const connect = ConnectHost.getState(bridgekit);
expect(connect.isProvided()).toBe(true);
expect(await connect.isLoggedIn()).toBe(true);
```

```ts
import { testProviders } from '@gamitolab/bridgekit/test';
import { ConnectHost } from './connect-host.contract';

const { wrapper, bridgekit } = testProviders();
bridgekit.provide(ConnectHost, { isLoggedIn: async () => true });
// render(<LoginButton />, { wrapper }) with your React testing library
```

**Mock mode outside tests.** `BridgeKitProvider` (from `@gamitolab/bridgekit`
or `@gamitolab/bridgekit/react`) provides any `BridgeKitJs` instance to the
hooks below it. Render a demo build, a design review or an e2e seam under a
`createTestBridge()` instance that holds fake providers, and the app runs with
no native host.

```tsx
import { BridgeKitProvider } from '@gamitolab/bridgekit/react';
import { createTestBridge } from '@gamitolab/bridgekit/test';
import { ConnectHost } from './connect-host.contract';

const { bridgekit } = createTestBridge();
const host = bridgekit.provide(ConnectHost, { isLoggedIn: async () => true, showLogin: () => {} });
host.setState('connectivity', { online: true });

export function MockApp() {
  return (
    <BridgeKitProvider bridgeKit={bridgekit}>
      <LoginButton />
    </BridgeKitProvider>
  );
}
```

**Kotlin.** The generated provider and client are plain interfaces: fake them
and test your code against the fake. `BridgeKit`'s constructor is `internal`,
so an app cannot build an isolated runtime for a test; `BridgeKit.default` is
the only public instance.

```kotlin
val fake = object : ConnectHostClient { /* ... */ }
```

To test host code that registers providers, have it take a `BridgeKitApi`
instead of `BridgeKit.default`, and pass a fake that records the calls:

```kotlin
class RecordingBridgeKit : BridgeKitApi {
  val provided = mutableListOf<String>()
  override fun <P : Any, C : Any> provide(
    definition: BridgeContractDefinition<P, C>,
    scope: Scope,
    eager: Boolean,
    dispatch: BridgeDispatch,
    factory: () -> P,
  ): Binding {
    provided += definition.id
    factory()
    return object : Binding {
      override val contractId = definition.id
      override val scope = scope
      override val isLive = true
      override fun close(reason: CloseReason) {}
    }
  }
  override suspend fun <P : Any, C : Any> consume(definition: BridgeContractDefinition<P, C>, scope: Scope): C =
    error("not consumed in this test")
  override fun <P : Any, C : Any> isProvided(definition: BridgeContractDefinition<P, C>, scope: Scope) = false
  override fun addJsConnectionListener(listener: (epoch: Long) -> Unit): java.io.Closeable = java.io.Closeable {}
}
```

An implementation of `BridgeKitApi` must declare every parameter of
`provide`, `dispatch` included.

**Swift.** The generated protocols are plain protocols; conform a test double.
`BridgeKitApi` is a protocol too (`provide`, `consume`, `isProvided`,
`addJsConnectionListener`), so host code can take `any BridgeKitApi` and tests
can pass a fake.

---

## Diagnostics

JS: `dump()` on a `BridgeKitJs` instance returns live state:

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

Native: `BridgeKit.default.dump()` (Kotlin) and `BridgeKitRuntime.default.dump()`
(Swift) return a `String` with the epoch, the bindings, the open stream pumps,
the park buffer, the state store and the `BridgeKitDiagnostics` counters. Log it
where you need it. `BridgeKitDiagnostics` exists on both platforms: dev tracing
(on in debug builds) of every call as an
`op|contract|member|scope|code|durMs|epoch` line (Logcat on Android, `os.Logger`
on iOS), and counters printed by `dumpCounters()` (`reset()` clears them).
iOS counts calls, errors, stream drops and fire failures. Android counts the
stream values it drops on the JS→native path; its fire-failure counter exists but
nothing increments it yet.

---

## License

MIT © [malopezr7](https://github.com/malopezr7)
