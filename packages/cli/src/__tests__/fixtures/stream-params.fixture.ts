import type { BridgeContract } from '@gamitolab/bridgekit/contract';
import { defineContract, Stream, t } from '@gamitolab/bridgekit/contract';

// B-31: stream params must reach the provider and be sent by the client.
export const StreamParamsFixture: BridgeContract<unknown> = defineContract(
  'compile.stream-params',
  {
    streams: {
      items: Stream(
        t.object({ n: t.number() }),
        t.object({ topic: t.string(), limit: t.optional(t.number()) }),
      ),
      ticks: Stream(t.number(), t.object({ every: t.number() })),
      labels: t.stream(t.string(), { params: t.object({ prefix: t.string() }) }),
      plain: Stream(t.string()),
    },
  },
);
