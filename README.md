<h1 align="center">BridgeKit</h1>

<p align="center">
  Typed, bidirectional communication between React Native and native code.<br/>
  One TypeScript contract drives JS types, runtime metadata, and generated Kotlin/Swift.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@gamitolab/bridgekit"><img src="https://img.shields.io/npm/v/@gamitolab/bridgekit/alpha.svg" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/platforms-android%20%7C%20ios-blue.svg" alt="platforms" />
  <img src="https://img.shields.io/badge/license-MIT-green.svg" alt="license" />
</p>

---

## What is BridgeKit?

BridgeKit lets you define a **single TypeScript contract** and call across the
React Native ↔ native boundary with type safety in both directions — methods,
fire-and-forget calls, typed streams, and observable state. The native transport
is a [Nitro Modules](https://nitro.margelo.com) hybrid object: every call crosses
as a generic envelope in a Nitro `AnyMap`, and a codec on each side encodes and
validates the payload against the contract.

```ts
import { Async, defineContract, State, Stream, t } from '@gamitolab/bridgekit/contract';

export const ConnectHost = defineContract('connect.host', {
  methods: { isLoggedIn: Async(t.boolean()) },
  streams: { otpCodes: Stream(t.string()) },
  state:   { connectivity: State(t.object({ online: t.boolean() }), { online: false }) },
});
```

From that one definition you get typed JS proxies and React hooks, and
generated Kotlin **and** Swift bindings — interfaces, data classes or structs,
and codecs.

## Platform support

| Platform | Status | Transport |
| -------- | ------ | --------- |
| Android  | Supported | Nitro (Kotlin runtime) |
| iOS      | Supported | Nitro (Swift runtime) |
| Web      | Tests and pure-JS providers | In-memory loopback |

> **Alpha.** The public API may still change before `1.0`.
>
> The two native runtimes implement the same contract model. The gaps that
> remain between them — for example, the iOS engine builds in the Swift 5
> language mode — are tracked in
> [`KNOWN_ISSUES.md`](KNOWN_ISSUES.md).
>
> CI runs the JS, Kotlin (JVM) and Swift (host) unit tests, the generated-code
> compile checks, `generate --check`, the Expo plugin tests and the iOS seam
> retention check on every pull request; pull requests that touch the iOS Nitro
> transport also run its XCTests on a simulator. The Callstack brownfield example
> is packaged and its native host built in Release when packaging inputs change,
> on `main` and before every core release. CI does not run the example apps on a
> device or simulator. The iOS facade (`packages/core/ios-facade`) still ships
> but is no longer checked by CI; its check runs on demand.
>
> Ship JS bundles over the air with `bridgekit compat` in CI and
> `supports(member)` at runtime; see
> [contract evolution & OTA](apps/docs/src/content/docs/codegen/drift.md).

## Packages

| Package | Description |
| ------- | ----------- |
| [`@gamitolab/bridgekit`](packages/core) | The library: contract layer, JS runtime, React hooks, and the native Android/iOS modules. |
| [`@gamitolab/bridgekit-cli`](packages/cli) | Code generation — emits Kotlin & Swift bindings from your TypeScript contracts. |

## Version policy

The host app chooses React Native and Nitro. BridgeKit declares peer ranges
(`react-native` >= 0.86, `react-native-nitro-modules` ^0.37) and does not pin
those versions. Codegen (`nitrogen`) matches the Nitro peer minor.

## Install

```sh
pnpm add @gamitolab/bridgekit@alpha
pnpm add -D @gamitolab/bridgekit-cli@alpha
cd ios && pod install   # iOS only; Android autolinks
```

See the [core package README](packages/core/README.md) for the Marker API,
React integration, scoping, testing, diagnostics, and **brownfield
(Callstack / Expo)** host setup (`import BridgeKit` on the native host).

## Development

This is a [pnpm](https://pnpm.io) workspace.

```sh
pnpm install          # install all workspaces
pnpm -r build         # build every package (builder-bob / tsc)
pnpm -r typecheck     # type-check every package
pnpm -r check         # lint with Biome
```

Example apps live under [`apps/`](apps) (standalone and brownfield integrations) and
consume the library via `workspace:*`.

## License

MIT © [malopezr7](https://github.com/malopezr7)
