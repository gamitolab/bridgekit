import type { BridgeContract } from '@gamitolab/bridgekit/contract';
import { defineContract, t } from '@gamitolab/bridgekit/contract';

const item = t.object({
  id: t.int64(),
  at: t.date(),
  // Optional: android.util.Base64 is a null-returning stub in JVM unit tests.
  blob: t.optional(t.binary()),
  counts: t.record(t.int64()),
  pair: t.tuple([t.string(), t.int64()]),
});

const shape = t.union('kind', {
  circle: t.object({ radius: t.number() }),
  square: t.object({ side: t.number() }),
});

export const DecodeErrorsFixture: BridgeContract<unknown> = defineContract(
  'compile.decode-errors',
  {
    methods: {
      save: t.query(
        t.object({
          items: t.array(item),
          grid: t.array(t.array(t.int64())),
          shape,
          mode: t.literals('fast', 'slow'),
          level: t.enum({ Low: 0, High: 1 }),
          choice: t.oneOf([t.object({ name: t.string() }), t.int64()] as const),
        }),
        t.string(),
      ),
      count: t.query(t.number()),
      maybeCount: t.query(t.nullable(t.number())),
      large: t.query(t.int64()),
      mode: t.query(t.literals('fast', 'slow')),
      level: t.query(t.enum({ Low: 0, High: 1 })),
      shape: t.query(shape),
      items: t.query(t.array(item)),
    },
    streams: {
      ticks: t.stream(t.number()),
    },
  },
);
