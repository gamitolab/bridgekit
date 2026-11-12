# @gamitolab/bridgekit-cli

Code-generation CLI for [BridgeKit](../core). It reads your TypeScript **contract**
files and emits native bindings — Kotlin for Android, Swift for iOS — that match the
runtime wire protocol exactly.

## Requirements

- **Node ≥ 22.6** — the CLI loads `*.contract.ts` files directly using Node's native
  TypeScript support (`--experimental-strip-types`), so no separate build step or
  TS loader is needed for your contracts.

## Install

```sh
pnpm add -D @gamitolab/bridgekit-cli@alpha
```

This exposes a `bridgekit` binary.

## Usage

```sh
bridgekit generate [options]
```

Emit native files from contract definitions.

| Option | Default | Description |
| ------ | ------- | ----------- |
| `--contracts <glob>` | `**/*.contract.ts` | Glob for contract files |
| `--out-dir <path>` | `bridgekit/generated` | Output directory |
| `--platform <k\|s>` | `kotlin` | Target platform: `kotlin` or `swift` |
| `--package <pkg>` | derived from contract id | Kotlin package override (ignored for Swift) |
| `--module <Name>` | `BridgeKit` | Swift only: the module the generated files `import` |
| `--into <path>` | — | Copy the generated output (including `bridgekit.lock`) to a second, existing directory |
| `--check` | — | Regenerate in memory and compare with `out-dir` instead of writing; exits `1` on drift |

The default `--contracts` glob skips `node_modules` and `dist`.

A contract file may import only `@gamitolab/bridgekit/contract`. Relative
imports, other packages, dynamic `import()` and `require()` are rejected before
the file runs, so contracts cannot pull in app code.

### What `--check` fails on

`--check` compares bytes, not compatibility. It exits `1` when a generated file
is missing, differs from what the current contracts produce, or is left over
from a contract that no longer exists; when `bridgekit.lock` is missing,
malformed or disagrees on a contract hash, a member hash, the member list or
the platform; or when the glob matches no contract. It does not classify a
change as additive or breaking.

### `bridgekit.lock`

```json
{
  "lockVersion": 2,
  "generator": "0.3.0",
  "platform": "kotlin",
  "contracts": {
    "app.profile": { "hash": "1a2b3c4d", "members": { "methods.get": "5e6f7a8b" } }
  }
}
```

`generator` is the CLI version that wrote the lock and `lockVersion` its
layout. Both are metadata: `--check` never compares them, so upgrading the CLI
does not fail `--check` by itself. Locks written before `lockVersion` 2 (no
`lockVersion`, no `generator`, sometimes no `platform`) still read; `--check`
skips the fields they lack and compares the rest. The next `generate` rewrites
the lock in the current layout.

### Examples

```sh
# Android (Kotlin) — default platform
bridgekit generate \
  --contracts "src/**/*.contract.ts" \
  --out-dir android/app/src/main/java/com/myapp/bridgekit/generated

# iOS (Swift)
bridgekit generate --platform swift \
  --contracts "src/**/*.contract.ts" \
  --out-dir ios/MyApp/bridgekit/generated

# CI guard — fail if generated output is stale
bridgekit generate --check

# Generate locally and mirror into a host native app
bridgekit generate --into ../MyNativeApp/features/myfeature/bridgekit
```

## How it works

`generate` loads each contract in a child Node process (using native type
stripping), collects the contract descriptors, and runs the platform emitter
(`kotlin` or `swift`). `bridgekit.lock` in the output directory records each
contract's hash and per-member hashes, so `--check` can detect drift in CI. The
CLI is self-contained — its only runtime dependency is
`chalk`.

The worker sends descriptors over a private, versioned tagged protocol on fd 3.
This CLI-owned process protocol is separate from BridgeKit's schema-dependent
runtime wire codec: the CLI must first transport the schema descriptor before it
can apply that codec. Loader payloads are limited to 1 MiB of UTF-8 JSON and 64
nested value levels. Generation fails with a CLI diagnostic when either limit is
exceeded.

State initials declared with `t.json()` must contain JSON-compatible values.
`Date`, `Uint8Array`, `ArrayBuffer`, and `BigInt` are rejected with their value path
instead of being silently coerced or dropped. Use `t.date()`, `t.binary()`, or
`t.int64()` when those carriers are intended.

## Swift output and `BridgeState`

The Swift emitter generates provider state as `BridgeState<T>`; earlier
releases generated `AsyncStream<T>`. iOS hosts must regenerate and hold each
state in a `BridgeState`; see the
[core README](../core/README.md#swift-state-bridgestate).

## License

MIT © [malopezr7](https://github.com/malopezr7)
