import { defineContract, t } from '../../contract/contract';
import { Async, State } from '../../contract/markers';
import type { BridgeKitProvider as FromRoot } from '../../index';
import { BridgeKitProvider as FromReact, useBridge } from '../index';

const MarkerContract = defineContract('typecheck.use-bridge.marker', {
  methods: { ping: Async(t.string()) },
  state: { count: State(t.number(), 0) },
});
const TStyleContract = defineContract('typecheck.use-bridge.tstyle', {
  methods: { ping: t.query(t.string()) },
  state: { count: t.state(t.number(), 0) },
});

declare function render<T>(fn: () => T): T;

const marker = render(() => useBridge(MarkerContract));
const markerPing: Promise<string> = marker.ping();
// @ts-expect-error useBridge() returns methods and streams only; state is on Contract()/getState()
void marker.state;

const tStyle = render(() => useBridge(TStyleContract));
const tStylePing: Promise<string> = tStyle.ping();
// @ts-expect-error useBridge() returns methods and streams only
void tStyle.state;

// BridgeKitProvider is public from both entries and is the same component.
const same: typeof FromRoot = FromReact;

void markerPing;
void tStylePing;
void same;
