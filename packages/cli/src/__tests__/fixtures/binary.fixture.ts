import type { BridgeContract } from '@gamitolab/bridgekit/contract';
import { defineContract, t } from '@gamitolab/bridgekit/contract';

// t.binary() Base64 rule (all runtimes): emit standard padded Base64; accept
// padded or unpadded input; reject anything else.
export const BinaryFixture: BridgeContract<unknown> = defineContract('compile.binary', {
  methods: {
    echo: t.query(t.object({ blob: t.binary() }), t.binary()),
  },
});
