// Type-level pins for B-26: `t.optional(...)` fields infer OPTIONAL keys (`k?: T`),
// in objects and in union variants, while non-key positions keep `T | undefined`.

import type { BridgeKitJs } from '../../runtime/bridgekit';
import {
  type ContractShape,
  defineContract,
  type MethodParams,
  type StateValue,
  t,
} from '../contract';
import { Async, type ConsumerOf, State, Stream } from '../markers';
import type { Infer } from '../schema';

type Equal<A, B> =
  (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
function assertType<_T extends true>(): void {}

// ---- objects ---------------------------------------------------------------

const Profile = t.object({
  name: t.string(),
  age: t.optional(t.number()),
  note: t.optional(t.nullable(t.string())),
  tags: t.nullable(t.array(t.string())),
});
type ProfileT = Infer<typeof Profile>;

assertType<
  Equal<
    ProfileT,
    {
      name: string;
      tags: string[] | null;
      age?: number | undefined;
      note?: string | null | undefined;
    }
  >
>();

const onlyRequired: ProfileT = { name: 'a', tags: null };
const withOptional: ProfileT = { name: 'a', tags: ['x'], age: 1, note: null };
// exactOptionalPropertyTypes is off in this project: an explicit undefined is accepted.
const explicitUndefined: ProfileT = { name: 'a', tags: null, age: undefined, note: undefined };

// @ts-expect-error a missing required key is still an error
const missingRequired: ProfileT = { tags: null };
// @ts-expect-error a nullable (non-optional) key is still required
const missingNullable: ProfileT = { name: 'a' };
// @ts-expect-error an optional key keeps its value type
const wrongOptionalType: ProfileT = { name: 'a', tags: null, age: 'one' };

// Nested objects get the same treatment.
const Nested = t.object({ inner: t.object({ id: t.string(), extra: t.optional(t.boolean()) }) });
assertType<Equal<Infer<typeof Nested>, { inner: { id: string; extra?: boolean | undefined } }>>();
const nestedOk: Infer<typeof Nested> = { inner: { id: 'x' } };

// An object with no optional fields is unchanged.
const Plain = t.object({ a: t.string(), b: t.number() });
assertType<Equal<Infer<typeof Plain>, { a: string; b: number }>>();

// ---- non-key positions keep T | undefined ----------------------------------

const OptString = t.optional(t.string());
assertType<Equal<Infer<typeof OptString>, string | undefined>>();
const OptArray = t.array(t.optional(t.number()));
assertType<Equal<Infer<typeof OptArray>, (number | undefined)[]>>();

// ---- union variants ----------------------------------------------------------

const Shape = t.union('type', {
  circle: t.object({ radius: t.number(), label: t.optional(t.string()) }),
  square: t.object({ side: t.number() }),
});
type ShapeT = Infer<typeof Shape>;

assertType<
  Equal<
    ShapeT,
    | { type: 'circle'; radius: number; label?: string | undefined }
    | { type: 'square'; side: number }
  >
>();
const circleNoLabel: ShapeT = { type: 'circle', radius: 1 };
// @ts-expect-error a missing required variant key is still an error
const circleNoRadius: ShapeT = { type: 'circle', label: 'x' };

// ---- marker consumers (MethodSig) --------------------------------------------

const Notes = defineContract('typecheck.optional-keys', {
  methods: {
    save: Async(t.object({ id: t.string(), note: t.optional(t.nullable(t.string())) }), t.void()),
  },
});
declare const notes: ConsumerOf<typeof Notes>;
void notes.save({ id: 'a' });
void notes.save({ id: 'a', note: null });
// @ts-expect-error the required param key is still required through the marker
void notes.save({ note: 'x' });

// ---- handle, stream, state and t-style (ContractTShape) consumers ---------------

const NoteParams = t.object({ id: t.string(), note: t.optional(t.nullable(t.string())) });
const Feed = defineContract('typecheck.optional-keys.feed', {
  methods: { save: Async(NoteParams, t.void()) },
  streams: {
    notes: Stream(NoteParams, t.object({ room: t.string(), since: t.optional(t.number()) })),
  },
  state: { draft: State(NoteParams, { id: 'd' }) },
});
declare const bridgekit: BridgeKitJs;
const feed = Feed.getState(bridgekit);
void feed.save({ id: 'a' });
// @ts-expect-error the handle still requires the required param key
void feed.save({ note: null });
const feedSource = feed.notes({ room: 'r' });
// @ts-expect-error the stream params still require the required key
feed.notes({ since: 1 });
feedSource.subscribe((v) => {
  assertType<Equal<typeof v, { id: string; note?: string | null | undefined }>>();
});
assertType<
  Equal<ReturnType<typeof feed.state.draft.get>, { id: string; note?: string | null | undefined }>
>();

const TStyle = defineContract('typecheck.optional-keys.t-style', {
  methods: { save: t.query(NoteParams, t.void()) },
  streams: { notes: t.stream(NoteParams, { params: t.object({ since: t.optional(t.number()) }) }) },
  state: { draft: t.state(NoteParams, { id: 'd' }) },
});
type TStyleShape = ContractShape<typeof TStyle>;
declare const tStyle: TStyleShape;
void tStyle.save({ id: 'a' });
// @ts-expect-error the t-style method still requires the required param key
void tStyle.save({ note: 'x' });
tStyle.notes({});
assertType<
  Equal<MethodParams<typeof TStyle, 'save'>, { id: string; note?: string | null | undefined }>
>();
assertType<
  Equal<
    ReturnType<StateValue<typeof TStyle, 'draft'>['get']>,
    { id: string; note?: string | null | undefined }
  >
>();

export {
  circleNoLabel,
  circleNoRadius,
  explicitUndefined,
  missingNullable,
  missingRequired,
  nestedOk,
  onlyRequired,
  withOptional,
  wrongOptionalType,
};
