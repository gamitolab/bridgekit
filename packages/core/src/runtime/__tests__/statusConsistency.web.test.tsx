// ---------------------------------------------------------------------------
// One status rule for every state read path:
//   `initial` only before the bridge has connected and hydrated readiness; once
//   connected, a contract with no provider is `unprovided`.
//
// Paths compared in every case: useBridgeState, the Contract() hook snapshot,
// Contract(selector), a subscribed getState() handle, and an unobserved getState()
// handle (a second BridgeKitJs on the same fake native, or a second run without
// observers for JS providers).
//
// Native cases go through NitroBridgeTransport with a Nitro fake that behaves like
// StateStore.kt: observe replays only an available value, a provider going away sends
// a map without `v` ({status:'gone'}), stateRead answers {v: value | lastKnown | null}.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';

jest.mock('react-native-nitro-modules', () => {
  const mockFn = () => jest.fn();
  const hostMock = { invoke: mockFn(), invokeSync: mockFn(), connectDispatcher: mockFn() };
  const streamsMock = {
    open: mockFn(),
    close: mockFn(),
    emitFromJs: mockFn(),
    endFromJs: mockFn(),
  };
  const stateMock = { read: mockFn(), observe: mockFn(), unobserve: mockFn(), write: mockFn() };
  return {
    NitroModules: {
      createHybridObject: jest.fn((name: string) => {
        if (name === 'BridgeHost') return hostMock;
        if (name === 'BridgeStreams') return streamsMock;
        if (name === 'BridgeState') return stateMock;
        throw new Error(`Unknown hybrid: ${name}`);
      }),
      _hostMock: hostMock,
      _stateMock: stateMock,
    },
  };
});

import { type BridgeContract, defineContract, t } from '../../contract/contract';
import { State } from '../../contract/markers';
import { BridgeKitProvider, useBridgeState } from '../../react/hooks';
import { BridgeKitJs } from '../bridgekit';
import { LoopbackTransport } from '../loopbackTransport';
import { NitroBridgeTransport } from '../nitroTransport';
import type { Binding } from '../registry';

const C = defineContract('runtime.status-consistency.test', {
  state: {
    language: State(t.literals('ca', 'es'), 'ca'),
  },
});
const asContract = C as unknown as BridgeContract<unknown>;
const GLOBAL = { kind: 'global' } as const;

type Read = { status: string; value: unknown };

function wrapperFor(bridgeKit: BridgeKitJs) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(BridgeKitProvider, { bridgeKit }, children);
  };
}

/** Mounts every observed path on `bk` (each in its own component). */
function observe(bk: BridgeKitJs) {
  const wrapper = wrapperFor(bk);
  const hook = renderHook(() => useBridgeState(asContract, 'language'), { wrapper });
  const full = renderHook(() => C(), { wrapper });
  const selected = renderHook(
    () => C((c) => ({ status: c.state.language.status(), value: c.state.language.get() }) as Read),
    { wrapper },
  );
  const handle = C.getState(bk).state.language;
  const unsub = handle.subscribe(() => {});
  return {
    reads(): Record<string, Read> {
      return {
        useBridgeState: {
          status: hook.result.current.status,
          value: hook.result.current.value,
        },
        'Contract()': {
          status: full.result.current.state.language.status(),
          value: full.result.current.state.language.get(),
        },
        'Contract(selector)': selected.result.current,
        'getState() subscribed': { status: handle.status(), value: handle.get() },
      };
    },
    hook,
    unmount() {
      unsub();
      hook.unmount();
      full.unmount();
      selected.unmount();
    },
  };
}

function unobservedRead(bk: BridgeKitJs): Read {
  const handle = C.getState(bk).state.language;
  return { status: handle.status(), value: handle.get() };
}

function expectAll(reads: Record<string, Read>, expected: Read): void {
  const wanted: Record<string, Read> = {};
  for (const path of Object.keys(reads)) wanted[path] = expected;
  expect(reads).toEqual(wanted);
}

// ---- Nitro fake -------------------------------------------------------------

type Mocks = Record<string, jest.Mock>;
function mocks(): { host: Mocks; state: Mocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Mocks; _stateMock: Mocks };
  };
  return { host: mod.NitroModules._hostMock, state: mod.NitroModules._stateMock };
}

/** One native host shared by every BridgeKitJs that connects to it. */
function fakeNative() {
  const { host, state } = mocks();
  const stored = new Map<string, unknown>();
  const lastKnown = new Map<string, unknown>();
  const observers = new Map<string, { member: string; cb: (m: unknown) => void }>();
  const writers: Array<(m: Record<string, unknown>) => void> = [];
  let provided = false;
  let seq = 0;
  let obsCounter = 0;

  host.connectDispatcher.mockImplementation((...args: unknown[]) => {
    writers.push(args[4] as (m: Record<string, unknown>) => void);
    return {
      epoch: BigInt(1),
      snapshot: Array.from(stored.entries()).map(([key, v]) => ({
        contractId: C.id,
        key,
        scope: GLOBAL,
        v,
      })),
      nativeProvided: provided ? [{ contractId: C.id, scope: GLOBAL }] : [],
    };
  });
  state.observe.mockImplementation((env: unknown, cb: unknown) => {
    const member = (env as { member: string }).member;
    const id = `obs-${++obsCounter}`;
    observers.set(id, { member, cb: cb as (m: unknown) => void });
    if (stored.has(member)) (cb as (m: unknown) => void)({ v: stored.get(member) });
    return id;
  });
  state.unobserve.mockImplementation((id: unknown) => {
    observers.delete(id as string);
  });
  state.read.mockImplementation((env: unknown) => {
    const member = (env as { member: string }).member;
    const v = stored.has(member) ? stored.get(member) : (lastKnown.get(member) ?? null);
    return { ok: true, value: { v } };
  });
  state.write.mockReturnValue({ ok: true });

  const notify = (member: string, map: unknown) => {
    for (const o of observers.values()) if (o.member === member) o.cb(map);
  };
  const delta = (op: 'provide' | 'unprovide') => {
    seq += 1;
    for (const w of writers) {
      w({ op, contractId: C.id, member: '', scope: GLOBAL, epoch: BigInt(1), seq: BigInt(seq) });
    }
  };

  return {
    provide() {
      provided = true;
      delta('provide');
    },
    set(member: string, v: unknown) {
      stored.set(member, v);
      lastKnown.set(member, v);
      notify(member, { v });
    },
    /**
     * Native provider closes: StateStore.markUnprovided (one gone) then the readiness
     * delta, as Router.kt:498-508 / Router.swift:798-808 send them; `delta-first`
     * reverses the order.
     */
    unprovide(order: 'gone-first' | 'delta-first' = 'gone-first') {
      provided = false;
      if (order === 'delta-first') delta('unprovide');
      for (const member of Array.from(stored.keys())) {
        stored.delete(member);
        notify(member, { status: 'gone' });
      }
      if (order === 'gone-first') delta('unprovide');
    },
    /** A gone signal with no readiness change (Replacing grace expiry). */
    gone(member: string) {
      notify(member, { status: 'gone' });
    },
    preProvide(values: Record<string, unknown>) {
      provided = true;
      for (const [k, v] of Object.entries(values)) {
        stored.set(k, v);
        lastKnown.set(k, v);
      }
    },
    observerCount: () => observers.size,
  };
}

beforeEach(() => {
  const { host, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(state)]) fn.mockReset();
});

const mounted: Array<{ unmount(): void }> = [];
const bindings: Binding[] = [];
afterEach(() => {
  for (const m of mounted.splice(0)) m.unmount();
  for (const b of bindings.splice(0)) {
    try {
      b.close('final');
    } catch {
      /* closed */
    }
  }
});

function nitroPair() {
  const native = fakeNative();
  const observed = new BridgeKitJs(new NitroBridgeTransport());
  const unobserved = new BridgeKitJs(new NitroBridgeTransport());
  return { native, observed, unobserved };
}

// ---- native (Nitro fake) ----------------------------------------------------

describe('status consistency through a Nitro fake', () => {
  test('before connect every path reads initial; connecting moves a mounted hook to unprovided', () => {
    const { observed, unobserved } = nitroPair();
    const paths = observe(observed);
    mounted.push(paths);

    expectAll(paths.reads(), { status: 'initial', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'initial', value: 'ca' });

    act(() => {
      observed.connect();
      unobserved.connect();
    });

    expectAll(paths.reads(), { status: 'unprovided', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'unprovided', value: 'ca' });
  });

  test('connected, never provided: unprovided everywhere', () => {
    const { observed, unobserved } = nitroPair();
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);

    expectAll(paths.reads(), { status: 'unprovided', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'unprovided', value: 'ca' });
  });

  test('native-provided at connect with a stored value: provided everywhere', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);

    expectAll(paths.reads(), { status: 'provided', value: 'es' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'provided', value: 'es' });
  });

  test('native provides after connect: provided everywhere', () => {
    const { native, observed, unobserved } = nitroPair();
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);

    act(() => {
      native.set('language', 'es');
      native.provide();
    });

    expectAll(paths.reads(), { status: 'provided', value: 'es' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'provided', value: 'es' });
  });

  test('native-provided with nothing stored: provided with the descriptor initial', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({});
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);

    expectAll(paths.reads(), { status: 'provided', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'provided', value: 'ca' });
  });

  test('native provider goes away: unprovided with the descriptor initial everywhere', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    unobserved.connect();
    // The unobserved instance read once while provided, then nobody observes it.
    expect(unobservedRead(unobserved)).toEqual({ status: 'provided', value: 'es' });
    const paths = observe(observed);
    mounted.push(paths);

    act(() => {
      native.unprovide();
    });

    expectAll(paths.reads(), { status: 'unprovided', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'unprovided', value: 'ca' });
    // A runtime that connects (and takes its handle) after the close agrees.
    const late = new BridgeKitJs(new NitroBridgeTransport());
    late.connect();
    expect(unobservedRead(late)).toEqual({ status: 'unprovided', value: 'ca' });
  });

  test('a mirror hydrated from the connect snapshot and first read after the close: descriptor initial', () => {
    const { native, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    unobserved.connect();

    native.unprovide();

    expect(unobservedRead(unobserved)).toEqual({ status: 'unprovided', value: 'ca' });
  });

  test('native provider goes away, readiness delta before the gone: same result', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    unobserved.connect();
    expect(unobservedRead(unobserved)).toEqual({ status: 'provided', value: 'es' });
    const paths = observe(observed);
    mounted.push(paths);

    act(() => {
      native.unprovide('delta-first');
    });

    expectAll(paths.reads(), { status: 'unprovided', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'unprovided', value: 'ca' });
  });

  test('native provider goes away before anyone read it: unprovided with the descriptor initial', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);
    // A handle taken (mirror created) but never read nor subscribed.
    const handle = C.getState(unobserved).state.language;

    act(() => {
      native.unprovide();
    });

    expectAll(paths.reads(), { status: 'unprovided', value: 'ca' });
    expect({ status: handle.status(), value: handle.get() }).toEqual({
      status: 'unprovided',
      value: 'ca',
    });
  });

  test('observed: a gone with no readiness loss is stale; a second gone (grace expiry) moves it to unprovided, value kept', () => {
    // The JS-provided Replacing path (epoch swap or JS unprovide): native pushed the
    // value with no native readiness, then gone, 250 ms, gone, and no readiness delta.
    const { native, observed } = nitroPair();
    observed.connect();
    const paths = observe(observed);
    mounted.push(paths);
    act(() => {
      native.set('language', 'es');
    });
    expectAll(paths.reads(), { status: 'provided', value: 'es' });

    act(() => {
      native.gone('language');
    });
    expectAll(paths.reads(), { status: 'stale', value: 'es' });

    act(() => {
      native.gone('language');
    });
    expectAll(paths.reads(), { status: 'unprovided', value: 'es' });
  });

  test('close then re-provide before the value push: provided with the descriptor initial', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);
    act(() => {
      native.unprovide();
    });

    act(() => {
      native.provide();
    });

    expectAll(paths.reads(), { status: 'provided', value: 'ca' });
  });

  test('a native provider that returns is provided again everywhere', () => {
    const { native, observed, unobserved } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    unobserved.connect();
    const paths = observe(observed);
    mounted.push(paths);
    act(() => {
      native.unprovide();
    });

    act(() => {
      native.set('language', 'ca');
      native.provide();
    });

    expectAll(paths.reads(), { status: 'provided', value: 'ca' });
    expect(unobservedRead(unobserved)).toEqual({ status: 'provided', value: 'ca' });
  });
});

// ---- JS providers (loopback) ------------------------------------------------

function jsBridge(connect = true) {
  const transport = new LoopbackTransport();
  const bk = new BridgeKitJs(transport);
  if (connect) bk.connect();
  return { bk, transport };
}

describe('status consistency with JS providers', () => {
  test.each([
    ['observed', true],
    ['unobserved', false],
  ])('%s: initial before connect, unprovided after', (_name, withObservers) => {
    const { bk } = jsBridge(false);
    const paths = withObservers ? observe(bk) : null;
    if (paths) mounted.push(paths);
    const read = () => (paths ? paths.reads() : { 'getState()': unobservedRead(bk) });

    expectAll(read(), { status: 'initial', value: 'ca' });
    act(() => {
      bk.connect();
    });
    expectAll(read(), { status: 'unprovided', value: 'ca' });
  });

  test.each([
    ['observed', true],
    ['unobserved', false],
  ])('%s: JS-provided state is provided with its value', (_name, withObservers) => {
    const { bk } = jsBridge();
    const paths = withObservers ? observe(bk) : null;
    if (paths) mounted.push(paths);
    const read = () => (paths ? paths.reads() : { 'getState()': unobservedRead(bk) });

    act(() => {
      const binding = bk.provide(asContract, {});
      bindings.push(binding);
      binding.setState('language', 'es');
    });
    expectAll(read(), { status: 'provided', value: 'es' });
  });

  test.each([
    ['observed', true],
    ['unobserved', false],
  ])('%s: after the only JS provider closes, unprovided with the descriptor initial', (_name, withObservers) => {
    const { bk } = jsBridge();
    const paths = withObservers ? observe(bk) : null;
    if (paths) mounted.push(paths);
    const read = () => (paths ? paths.reads() : { 'getState()': unobservedRead(bk) });

    let binding: Binding | null = null;
    act(() => {
      binding = bk.provide(asContract, {});
      binding.setState('language', 'es');
    });
    act(() => {
      binding?.close('final');
    });

    expect(C.getState(bk).isProvided()).toBe(false);
    expectAll(read(), { status: 'unprovided', value: 'ca' });
  });

  test('a transport mirror that cached provided while unobserved reads unprovided after close', () => {
    // The transport mirror is observed while provide() pushes (it caches `provided`),
    // then unobserved when the close pushes undefined.
    const { bk } = jsBridge();
    const mirror = bk.state(asContract, 'language');
    const unsub = mirror.subscribe(() => {});
    const binding = bk.provide(asContract, {});
    binding.setState('language', 'es');
    unsub();
    binding.close('final');

    expect(unobservedRead(bk)).toEqual({ status: 'unprovided', value: 'ca' });
    const { result } = renderHook(() => useBridgeState(asContract, 'language'), {
      wrapper: wrapperFor(bk),
    });
    expect(result.current).toEqual({ status: 'unprovided', value: 'ca' });
  });
});

// ---- referential stability ------------------------------------------------

describe('useSyncExternalStore snapshot stability', () => {
  test('useBridgeState returns the same object between renders when nothing changed', () => {
    const { bk } = jsBridge();
    const { result, rerender } = renderHook(() => useBridgeState(asContract, 'language'), {
      wrapper: wrapperFor(bk),
    });
    const first = result.current;
    expect(first.status).toBe('unprovided');
    rerender();
    expect(result.current).toBe(first);
    expect(bk.state(asContract, 'language').get()).toBe(bk.state(asContract, 'language').get());
  });

  test('a mapped status (initial -> provided by readiness) is still one stable object', () => {
    const { native, observed } = nitroPair();
    native.preProvide({});
    observed.connect();
    const mirror = observed.state(asContract, 'language');
    const a = mirror.get();
    expect(a).toEqual({ status: 'provided', value: 'ca' });
    expect(mirror.get()).toBe(a);
  });

  test('the snapshot changes identity when the status changes', () => {
    const { native, observed } = nitroPair();
    native.preProvide({ language: 'es' });
    observed.connect();
    const { result } = renderHook(() => useBridgeState(asContract, 'language'), {
      wrapper: wrapperFor(observed),
    });
    const before = result.current;
    act(() => {
      native.unprovide();
    });
    expect(result.current).not.toBe(before);
    expect(result.current).toEqual({ status: 'unprovided', value: 'ca' });
  });
});
