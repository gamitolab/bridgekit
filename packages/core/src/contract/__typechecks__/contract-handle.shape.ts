import type { BridgeKitJs } from '../../runtime/bridgekit';
import type { MirrorStatus } from '../../runtime/stateMirror';
import { type ContractShape, defineContract, t } from '../contract';
import { Async, type ConsumerOf, type DerivedConsumer, State, Stream, Void } from '../markers';

const HandleContract = defineContract('typecheck.contract-handle', {
  methods: { ping: Async(t.string()), dismiss: Void() },
  streams: { navigate: Stream(t.object({ path: t.string() })) },
  state: { session: State(t.object({ loggedIn: t.boolean() }), { loggedIn: false }) },
});

type Consumer = ConsumerOf<typeof HandleContract>;
declare const consumer: Consumer;
declare const bridgekit: BridgeKitJs;

// status() is the mirror status type; get()/subscribe() keep their value types.
const status: MirrorStatus = consumer.state.session.status();
const loggedIn: boolean = consumer.state.session.get().loggedIn;
consumer.state.session.subscribe((v) => {
  const b: boolean = v.loggedIn;
  void b;
});
// @ts-expect-error status() is not a value of the state schema
const notValue: { loggedIn: boolean } = consumer.state.session.status();

// isProvided() on the consumer, getState(bridgekit) and scoped().getState(bridgekit).
const provided: boolean = consumer.isProvided();
const viaInstance: Consumer = HandleContract.getState(bridgekit);
const viaDefault: Consumer = HandleContract.getState();
const viaScoped: Consumer = HandleContract.scoped({ feature: 'f' }).getState(bridgekit);
const fromHook: boolean = HandleContract((c) => c.isProvided());
// @ts-expect-error getState takes a BridgeKitJs, not a scope
HandleContract.getState({ feature: 'f' });

// DerivedConsumer and ConsumerOf agree.
type Derived = DerivedConsumer<{
  methods: { ping: ReturnType<typeof Async<ReturnType<typeof t.string>>> };
}>;
declare const derived: Derived;
const derivedProvided: boolean = derived.isProvided();

// supports(member) is on the consumer (handle and hook) and returns boolean | undefined.
const supported: boolean | undefined = consumer.supports('ping');
const fromHookSupports: boolean | undefined = HandleContract((c) => c.supports('session'));
const derivedSupports: boolean | undefined = derived.supports('ping');
// @ts-expect-error supports() may be undefined (no member info)
const notBoolean: boolean = consumer.supports('ping');
// @ts-expect-error supports takes a member name
consumer.supports();

// isProvided is consumer-only: not part of the provider/proxy shape, not accepted by useProvide.
type Shape = ContractShape<typeof HandleContract>;
// @ts-expect-error the provider shape has no isProvided
type NoIsProvided = Shape['isProvided'];
const noIsProvided: NoIsProvided | undefined = undefined;
type UseProvideImpl = Parameters<typeof HandleContract.useProvide>[0];
// @ts-expect-error useProvide does not accept isProvided
const provideImpl: UseProvideImpl = { isProvided: () => true };
// @ts-expect-error the provider shape has no supports
type NoSupports = Shape['supports'];
const noSupports: NoSupports | undefined = undefined;
// @ts-expect-error useProvide does not accept supports
const provideSupports: UseProvideImpl = { supports: () => true };

// Reserved names are a compile-time error in both defineContract overloads.
defineContract('typecheck.reserved-marker-method', {
  // @ts-expect-error `isProvided` is reserved
  methods: { isProvided: Async(t.boolean()) },
});
defineContract('typecheck.reserved-marker-stream', {
  // @ts-expect-error `state` is reserved
  streams: { state: Stream(t.string()) },
});
defineContract('typecheck.reserved-marker-supports-method', {
  // @ts-expect-error `supports` is reserved
  methods: { supports: Async(t.boolean()) },
});
defineContract('typecheck.reserved-marker-supports-stream', {
  // @ts-expect-error `supports` is reserved
  streams: { supports: Stream(t.string()) },
});
defineContract('typecheck.reserved-t-method', {
  // @ts-expect-error `state` is reserved
  methods: { state: t.query(t.string()) },
});
// A state key with a reserved name is fine: it lives under `.state`.
const stateKey = defineContract('typecheck.reserved-state-key', {
  state: { isProvided: State(t.boolean(), false) },
});
const nested: boolean = stateKey.getState().state.isProvided.get();

void status;
void loggedIn;
void notValue;
void provided;
void viaInstance;
void viaDefault;
void viaScoped;
void fromHook;
void derivedProvided;
void nested;
void noIsProvided;
void provideImpl;
void supported;
void fromHookSupports;
void derivedSupports;
void notBoolean;
void noSupports;
void provideSupports;
