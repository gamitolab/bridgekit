// ---------------------------------------------------------------------------
// Demo-host contract — provided by NATIVE (Android/iOS), consumed by JS.
//
// Covers:
//   ping        — Async round-trip (JS sends message, native replies)
//   increment   — Async mutation (native bumps counter state)
//   ticker      — Stream<number> native emits ~1 value/s
//   counter     — State<number> observable, mutated via increment()
//   say         — Void (JS sends text to native fire-and-forget)
//   echoes      — Stream<string> native transforms + echoes text back (bidirectional showcase)
//   echoNulls   — Async round-trip of nulls nested in an object and an array, both ways
//   lastNote    — Sync query whose nullable result native returns as nil (top-level null)
//   flags       — Sync query whose result carries booleans
// ---------------------------------------------------------------------------

import { Async, defineContract, State, Stream, Sync, t, Void } from '@gamitolab/bridgekit/contract';

/** A payload with a null nested in an object (`inner.note`) and in an array (`items`). */
const nestedNulls = t.object({
  inner: t.object({ label: t.string(), note: t.nullable(t.string()) }),
  items: t.array(t.nullable(t.number())),
});

export const useDemoHost = defineContract('bridgekit.demo-host', {
  methods: {
    /** Async query: JS sends a message, native replies with pong + server epoch. */
    ping: Async(
      t.object({ message: t.string() }),
      t.object({ reply: t.string(), epoch: t.number() }),
    ),

    /** Async mutation: native increments the shared counter by 1. */
    increment: Async(t.number()),

    /** Fire-and-forget: JS sends text to native for echo processing. */
    say: Void(t.object({ text: t.string() })),

    /**
     * Nested-null round trip: native echoes the payload back with one more null
     * appended to `items`, and reports how many nulls it received.
     */
    echoNulls: Async(
      nestedNulls,
      t.object({ echoed: nestedNulls, nullsReceived: t.number() }),
    ),

    /** Sync query with a top-level nullable result; native always returns nil. */
    lastNote: Sync(t.nullable(t.string())),

    /** Sync query with booleans in its result; native returns { on: true, off: false }. */
    flags: Sync(t.object({ on: t.boolean(), off: t.boolean() })),
  },
  streams: {
    /** Native emits an incrementing integer ~once per second. */
    ticker: Stream(t.number()),

    /** Native echoes back received 'say' payloads (uppercased). Bidirectional showcase. */
    echoes: Stream(t.string()),
  },
  state: {
    /** Shared counter. Initial value 0. Mutated via increment(). */
    counter: State(t.number(), 0),
  },
});
