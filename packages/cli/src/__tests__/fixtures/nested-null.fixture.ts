import type { BridgeContract } from '@gamitolab/bridgekit/contract';
import { defineContract, t } from '@gamitolab/bridgekit/contract';

// B-02: a null nested at every level the Swift codec walker handles.
const shape = t.object({
  top: t.nullable(t.string()),
  opt: t.optional(t.string()),
  inner: t.object({ name: t.nullable(t.string()) }),
  list: t.array(t.nullable(t.string())),
  dict: t.record(t.nullable(t.number())),
  pair: t.tuple([t.nullable(t.string()), t.number()]),
  variant: t.union('kind', { filled: t.object({ label: t.nullable(t.string()) }) }),
});

export const NestedNullFixture: BridgeContract<unknown> = defineContract('compile.nested-null', {
  methods: { echo: t.query(shape, shape) },
});
