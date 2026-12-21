---
title: The schema DSL
description: The t.* type namespace — primitives, objects, collections, literal unions, discriminated unions, and the json escape hatch.
sidebar:
  order: 2
---

The `t` namespace is the schema language. It is the input to both TypeScript inference and
boundary encoding, and it maps cleanly onto Kotlin and Swift types in generated code. The
surface was derived from a real app's action inventory, so it is intentionally small.

## Primitives

| `t.*` | TypeScript | Kotlin | Swift |
|---|---|---|---|
| `t.string()` | `string` | `String` | `String` |
| `t.number()` | `number` | `Double` | `Double` |
| `t.boolean()` | `boolean` | `Boolean` | `Bool` |
| `t.void()` | `void` | `Unit` | `Void` / no return |

## Objects

```ts
import { t } from '@gamitolab/bridgekit/contract';

const SaveFileParams = t.object({
  url: t.string(),
  name: t.string(),
});
```

Generates a Kotlin `data class` and a Swift `struct` (with its implicit memberwise initializer).
Objects can be hoisted to a `const`, named, and reused — the generator emits one type and
references it everywhere.

## Collections & modifiers

| `t.*` | TypeScript | Kotlin | Swift |
|---|---|---|---|
| `t.array(T)` | `T[]` | `List<T>` | `Array<T>` |
| `t.record(T)` | `Record<string, T>` | `Map<String, T>` | `Dictionary<String, T>` |
| `t.optional(T)` | `T \| undefined` (an optional key `k?: T` in an object) | `T?` | `Optional<T>` |
| `t.nullable(T)` | `T \| null` | `T?` | `Optional<T>` |

## Null and absent values

JS has two "no value"s, `undefined` (absent) and `null`; Kotlin and Swift have one (`null` /
`nil`). The schema decides what JS sees (`packages/core/src/contract/codec.ts`):

| Schema | JS sends | JS receives a wire `null` as |
|---|---|---|
| `t.nullable(T)` | `null` as an explicit null | `null` |
| `t.optional(T)` (T does not admit null) | `undefined` as an absent key; `null` is a validation error | `undefined` (absent) |
| `t.optional(t.nullable(T))` | `undefined` absent, `null` as an explicit null | `null` |
| `t.json()` | values as they are | `null` |

This holds at every position: params, results, state and stream values, object fields, array
items, record values, tuple slots and union fields. Arrays and tuples have no absent slot on
the wire, so an `undefined` `optional(nullable(T))` item reads back as `null`.

**The native limit.** Generated Kotlin and Swift map `optional(nullable(T))` to a single
`T?` / `T?`, and their object encoders leave out a field whose value is `null` / `nil`. So on the
native side absent and null are the same value: a native provider cannot tell them apart, and
JS receives a field the native side left `nil` as absent (`undefined`). If the difference
matters, model it explicitly, for example with `t.union` or a separate boolean.

A **top-level** `null` — a provider returning `nil` for a `Sync(t.nullable(t.string()))` or
`Async` result, or emitting a `nil` stream or state value — reaches JS as `null` on both
platforms when the schema admits `null` (`nullable`, `json` or `optional(nullable)`). For a
schema that does not, it is an error.

## Literal unions

```ts
import { t } from '@gamitolab/bridgekit/contract';

const SaveResult = t.literals('success', 'already-exists', 'cancelled', 'error');
```

A string-literal union. Generates a Kotlin `enum class` and a Swift `enum` (String raw
value). Kotlin literal values are mangled to `UPPER_SNAKE`; Swift cases are lowercamelCase.
Generation **fails loudly** on mangling collisions. Generated enums have no
fallback case: decoding a value the enum does not list fails, so adding a literal
is not forward-compatible for an older host.

## Discriminated unions

```ts
import { t } from '@gamitolab/bridgekit/contract';

const PickResult = t.union('kind', {
  picked: t.object({ uri: t.string(), mime: t.string() }),
  failed: t.object({ error: t.string(), source: t.optional(t.string()) }),
});
```

The discriminant key (`kind` here) is added by BridgeKit; a variant must not
declare it, or `t.union` throws.

A tagged union keyed by a discriminant field. Generates a Kotlin **sealed class** (one
subtype per variant) and a Swift **enum with associated values**. This is required by real
contracts — e.g. a media picker whose result is `PickedFile | { error, source? }`.

## Extended scalar types

| `t.*` | TypeScript | Kotlin | Swift | Notes |
|---|---|---|---|---|
| `t.int64()` | `bigint` | `Long` | `Int64` | Requires `bigint` at JS level; validates rejects plain `number`. |
| `t.date()` | `Date` | `java.time.Instant` | `Date` | Wire: epoch ms. Decode handles bigint Nitro path. |
| `t.binary()` | `Uint8Array` | `ByteArray` | `Data` | Wire: standard Base64 string. Every runtime emits padded Base64 and accepts padded or unpadded input; any other character (whitespace and URL-safe `-` `_` included), padding in the middle, a wrong pad count or a length of 4n+1 is rejected with `VALIDATION_FAILED`. |
| `t.enum(members)` | union of numeric values | `enum class` (wireValue: Int) | `enum` (Int raw value) | Generated decoders fail on a value the enum does not list. |
| `t.tuple(items)` | readonly tuple | `data class` (v0, v1, …) | positional struct | Positional JSON array on the wire. |
| `t.oneOf(options)` | union of all option types | `sealed class` (Opt0, Opt1, …) | Swift enum with associated values | Wire: `{ "@t": tag, "@v": value }`; encoding picks the first option whose schema accepts the value. Decode throws on a malformed envelope. |

## The json escape hatch

```ts
import { t } from '@gamitolab/bridgekit/contract';

const TrackEventParams = t.object({ name: t.string(), params: t.json() });
```

Explicit untyped payload: `unknown` in TypeScript, `Any?` in Kotlin and Swift.
Encoding **sanitizes** the value but validation is **skipped**. Use it only where a payload
genuinely has no fixed shape — e.g. an analytics `trackEvent` params bag.

## Type utilities

```ts
import {
  defineContract,
  t,
  type ContractShape,
  type Infer,
  type MethodParams,
  type MethodResult,
  type StateValue,
  type StreamValue,
} from '@gamitolab/bridgekit/contract';

const connectivitySchema = t.object({ online: t.boolean() });
const AppHost = defineContract('app.host', {
  methods: { saveFile: t.query(t.object({ url: t.string() }), t.string()) },
  streams: { notifications: t.stream(t.string()) },
  state: { connectivity: t.state(connectivitySchema, { online: false }) },
});

type Net = Infer<typeof connectivitySchema>;

// Derive types from a whole contract:
type Shape  = ContractShape<typeof AppHost>;
type Params = MethodParams<typeof AppHost, 'saveFile'>;
type Result = MethodResult<typeof AppHost, 'saveFile'>;
type Code   = StreamValue<typeof AppHost, 'notifications'>;
type State  = StateValue<typeof AppHost, 'connectivity'>;
```

:::tip[Encoding is always on]
Schema-driven encoding runs in **every** build, production included. The codec walks
*declared fields only*, skipping `undefined` and functions — so raw user objects never reach
the AnyMap converter. The JS runtime also validates inbound payloads and state
values against the schema in every build; a mismatch fails with `VALIDATION_FAILED`. See [Threading model](/runtime/threading/).
:::
