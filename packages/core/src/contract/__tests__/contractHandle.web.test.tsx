// Imperative contract handle: Contract.getState(bridgekit?) → status(), isProvided(),
// explicit instance routing, reserved member names, and the React hook form resolving
// its instance from BridgeKitProvider. Every test uses real providers on real
// BridgeKitJs instances (createTestBridge / getDefaultBridgeKit); nothing is mocked.

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { act, render, renderHook } from '@testing-library/react';
import { createElement, type ReactNode, useSyncExternalStore } from 'react';
import { BridgeKitProvider, useBridgeState } from '../../react/hooks';
import { BridgeKitJs } from '../../runtime/bridgekit';
import { getDefaultBridgeKit } from '../../runtime/defaultInstance';
import { LoopbackTransport } from '../../runtime/loopbackTransport';
import type { Binding } from '../../runtime/registry';
import type { ConnectResult, JsDispatcher } from '../../runtime/transport';
import { createTestBridge } from '../../testing';
import { type BridgeContract, defineContract, t } from '../contract';
import { Async, State, Stream, Void } from '../markers';
import type { CallEnvelope } from '../protocol';

// Same shape as the production host contract consumed imperatively by the app.
const HostContract = defineContract('contract-handle.host.test', {
  methods: {
    ping: Async(t.object({ n: t.number() }), t.object({ n: t.number(), from: t.string() })),
    dismiss: Void(),
  },
  state: {
    session: State(t.object({ loggedIn: t.boolean(), accessToken: t.optional(t.string()) }), {
      loggedIn: false,
    }),
    language: State(t.literals('ca', 'es'), 'ca'),
  },
  streams: {
    navigate: Stream(t.object({ path: t.string() })),
  },
});

const asContract = HostContract as unknown as BridgeContract<unknown>;

type Session = { loggedIn: boolean; accessToken?: string };

const openBindings: Binding[] = [];
function track(binding: Binding): Binding {
  openBindings.push(binding);
  return binding;
}

afterEach(() => {
  for (const binding of openBindings.splice(0)) {
    try {
      binding.close('final');
    } catch {
      /* already closed */
    }
  }
});

function withBridgeKit(bridgeKit: BridgeKitJs) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(BridgeKitProvider, { bridgeKit }, children);
  };
}

// ---- Frozen: contract hash -------------------------------------------------

describe('contract hash', () => {
  test('hash of an existing fixture is byte-identical (adding handle members is not a wire change)', () => {
    expect(HostContract.hash).toBe('47fa2dae');
  });
});

// ---- status() ----------------------------------------------------------------

describe('StateHandle.status()', () => {
  test('reads the same status useBridgeState exposes, before and after a provider', () => {
    const { bridgekit } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;
    const { result } = renderHook(() => useBridgeState(asContract, 'session'), {
      wrapper: withBridgeKit(bridgekit),
    });

    expect(handle.status()).toBe(result.current.status);

    act(() => {
      track(bridgekit.provide(asContract, {}));
    });

    expect(result.current.status).toBe('provided');
    expect(handle.status()).toBe('provided');
  });

  test('a handle taken before the provider registers sees the provider (status, get, subscribe)', () => {
    const { bridgekit } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;
    const seen: Session[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));

    const binding = track(bridgekit.provide(asContract, {}));
    binding.setState('session', { loggedIn: true, accessToken: 'tok' });

    expect(handle.status()).toBe('provided');
    expect(handle.get()).toEqual({ loggedIn: true, accessToken: 'tok' });
    expect(seen.at(-1)).toEqual({ loggedIn: true, accessToken: 'tok' });
    unsub();
  });

  test('subscribe fires when only the status changes; the callback still receives the value', () => {
    const { bridgekit } = createTestBridge();
    const binding = bridgekit.provide(asContract, {});
    binding.setState('session', { loggedIn: true });
    const handle = HostContract.getState(bridgekit).state.session;
    const seen: unknown[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));
    expect(handle.status()).toBe('provided');

    binding.close('final');

    expect(handle.status()).not.toBe('provided');
    expect(seen.length).toBeGreaterThan(0);
    for (const v of seen) {
      expect(v === undefined || typeof v === 'object').toBe(true);
    }
    unsub();
  });

  test('useSyncExternalStore(subscribe, status) re-renders on a status-only change', () => {
    const { bridgekit } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.language;
    const statuses: string[] = [];
    function Probe() {
      const status = useSyncExternalStore(handle.subscribe, handle.status);
      statuses.push(status);
      return null;
    }
    render(createElement(Probe));
    const before = statuses.at(-1);
    expect(before).not.toBe('provided');

    let binding: Binding | null = null;
    act(() => {
      binding = bridgekit.provide(asContract, {});
    });
    expect(statuses.at(-1)).toBe('provided');

    act(() => {
      binding?.close('final');
    });
    expect(statuses.at(-1)).not.toBe('provided');
  });

  test('after the provider closes, the handle reads the same status as useBridgeState', () => {
    const { bridgekit } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;
    const { result } = renderHook(() => useBridgeState(asContract, 'session'), {
      wrapper: withBridgeKit(bridgekit),
    });
    let binding: Binding | null = null;
    act(() => {
      binding = bridgekit.provide(asContract, {});
    });
    act(() => {
      binding?.close('final');
    });
    expect(HostContract.getState(bridgekit).isProvided()).toBe(false);
    expect(handle.status()).toBe(result.current.status);
    expect(handle.get()).toEqual(result.current.value);
  });

  test('native-backed mirror: provided -> stale fires subscribe with the unchanged value', () => {
    const observers: Array<(v: unknown) => void> = [];
    class NativeStateTransport extends LoopbackTransport {
      override connect(dispatcher: JsDispatcher): ConnectResult {
        const result = super.connect(dispatcher);
        return {
          ...result,
          nativeProvided: [{ contractId: HostContract.id, scope: { kind: 'global' } }],
        };
      }
      override stateObserve(env: CallEnvelope, onChange: (value: unknown) => void): string {
        if (env.member === 'language') {
          observers.push(onChange);
          onChange('es');
        }
        return `obs-${observers.length}`;
      }
    }
    const bridgekit = new BridgeKitJs(new NativeStateTransport());
    bridgekit.connect();
    const handle = HostContract.getState(bridgekit).state.language;
    const seen: unknown[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));
    expect(handle.status()).toBe('provided');
    expect(handle.get()).toBe('es');
    const before = seen.length;

    for (const notify of observers) notify(undefined);

    expect(handle.status()).toBe('stale');
    expect(handle.get()).toBe('es');
    expect(seen.length).toBe(before + 1);
    expect(seen.at(-1)).toBe('es');
    unsub();
  });

  test('unsubscribe stops further callbacks', () => {
    const { bridgekit } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.language;
    const seen: unknown[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));
    unsub();
    const binding = track(bridgekit.provide(asContract, {}));
    binding.setState('language', 'es');
    expect(seen).toEqual([]);
  });
});

// ---- isProvided() ------------------------------------------------------------

describe('ContractHandle.isProvided()', () => {
  test('tracks a JS provider in the consumer scope', () => {
    const { bridgekit } = createTestBridge();
    const host = HostContract.getState(bridgekit);
    expect(host.isProvided()).toBe(false);

    const binding = bridgekit.provide(asContract, {});
    expect(host.isProvided()).toBe(true);

    binding.close('final');
    expect(host.isProvided()).toBe(false);
  });

  test('is scoped: a feature-scope provider is not visible to a different feature', () => {
    const { bridgekit } = createTestBridge();
    track(bridgekit.provide(asContract, {}, { scope: { kind: 'feature', feature: 'A' } }));

    expect(HostContract.scoped({ feature: 'A' }).getState(bridgekit).isProvided()).toBe(true);
    expect(HostContract.scoped({ feature: 'B' }).getState(bridgekit).isProvided()).toBe(false);
    expect(HostContract.getState(bridgekit).isProvided()).toBe(false);
  });

  test('tracks a native provider announced by the transport', () => {
    class NativeProvidedTransport extends LoopbackTransport {
      override connect(dispatcher: JsDispatcher): ConnectResult {
        const result = super.connect(dispatcher);
        return {
          ...result,
          nativeProvided: [{ contractId: HostContract.id, scope: { kind: 'global' } }],
        };
      }
    }
    const bridgekit = new BridgeKitJs(new NativeProvidedTransport());
    bridgekit.connect();

    expect(HostContract.getState(bridgekit).isProvided()).toBe(true);
    expect(HostContract.getState(createTestBridge().bridgekit).isProvided()).toBe(false);
  });
});

// ---- getState(bridgekit) -------------------------------------------------------

describe('Contract.getState(bridgekit)', () => {
  test('methods, streams, state and isProvided all use the given instance, not the default', async () => {
    const defaultBk = getDefaultBridgeKit();
    const defaultBinding = track(
      defaultBk.provide(asContract, {
        ping: async ({ n }: { n: number }) => ({ n, from: 'default' }),
        navigate: () => ({
          subscribe: (cb: (v: unknown) => void) => {
            cb({ path: '/default' });
            return () => {};
          },
        }),
      }),
    );
    defaultBinding.setState('language', 'es');

    const { bridgekit } = createTestBridge();
    const host = HostContract.getState(bridgekit);

    expect(host.isProvided()).toBe(false);
    expect(host.state.language.get()).toBe('ca');
    expect(host.state.language.status()).not.toBe('provided');

    const binding = track(
      bridgekit.provide(asContract, {
        ping: async ({ n }: { n: number }) => ({ n, from: 'test' }),
        navigate: () => ({
          subscribe: (cb: (v: unknown) => void) => {
            cb({ path: '/test' });
            return () => {};
          },
        }),
      }),
    );
    binding.setState('language', 'ca');

    expect(host.isProvided()).toBe(true);
    await expect(host.ping({ n: 1 })).resolves.toEqual({ n: 1, from: 'test' });
    const paths: string[] = [];
    const unsub = host.navigate().subscribe((e) => paths.push(e.path));
    await new Promise((r) => setTimeout(r, 0));
    unsub();
    expect(paths).toEqual(['/test']);
    expect(host.state.language.get()).toBe('ca');
  });

  test('scoped(...).getState(bridgekit) uses the given instance in that scope', async () => {
    const { bridgekit } = createTestBridge();
    track(
      bridgekit.provide(
        asContract,
        { ping: async ({ n }: { n: number }) => ({ n, from: 'scoped' }) },
        { scope: { kind: 'feature', feature: 'S' } },
      ),
    );
    const host = HostContract.scoped({ feature: 'S' }).getState(bridgekit);
    expect(host.isProvided()).toBe(true);
    await expect(host.ping({ n: 2 })).resolves.toEqual({ n: 2, from: 'scoped' });
  });

  test('no-argument getState() still uses the default instance', async () => {
    const defaultBk = getDefaultBridgeKit();
    track(
      defaultBk.provide(asContract, { ping: async ({ n }: { n: number }) => ({ n, from: 'd' }) }),
    );
    const host = HostContract.getState();
    expect(host.isProvided()).toBe(true);
    await expect(host.ping({ n: 3 })).resolves.toEqual({ n: 3, from: 'd' });
  });
});

// ---- Reserved names ------------------------------------------------------------

describe('reserved consumer member names', () => {
  test.each([
    ['method', 'isProvided'],
    ['method', 'state'],
    ['method', 'supports'],
    ['stream', 'isProvided'],
    ['stream', 'state'],
    ['stream', 'supports'],
  ])('defineContract rejects a %s named "%s"', (kind, name) => {
    const shape =
      kind === 'method'
        ? { methods: { [name]: Async(t.string()) } }
        : { streams: { [name]: Stream(t.string()) } };
    expect(() =>
      defineContract(`contract-handle.reserved-${kind}-${name.toLowerCase()}.test`, shape),
    ).toThrow(`reserved`);
  });

  test('the reserved-name error lists every reserved consumer member', () => {
    expect(() =>
      defineContract('contract-handle.reserved-message.test', {
        methods: { supports: Async(t.string()) },
      } as never),
    ).toThrow(
      '[bridgekit] defineContract("contract-handle.reserved-message.test"): methods.supports uses a reserved name. ' +
        'The contract consumer already exposes "isProvided", "state", "supports"; rename this member.',
    );
  });

  test('a state key named supports stays a state handle; supports() is still the capability check', () => {
    const C = defineContract('contract-handle.reserved-state-supports.test', {
      state: { supports: State(t.boolean(), true) },
    });
    const { bridgekit } = createTestBridge();
    const host = C.getState(bridgekit);
    expect(host.state.supports.get()).toBe(true);
    expect(host.supports('supports')).toBeUndefined();
  });

  test('a state key named isProvided stays a state handle (no collision under .state)', () => {
    const C = defineContract('contract-handle.reserved-state-key.test', {
      state: { isProvided: State(t.boolean(), false) },
    });
    const { bridgekit } = createTestBridge();
    const host = C.getState(bridgekit);
    expect(host.state.isProvided.get()).toBe(false);
    expect(host.isProvided()).toBe(false);
  });
});

// ---- React hook form -------------------------------------------------------------

describe('Contract() hook form', () => {
  test('resolves the instance from BridgeKitProvider and exposes isProvided/status', () => {
    const { bridgekit } = createTestBridge();
    const { result } = renderHook(() => HostContract(), { wrapper: withBridgeKit(bridgekit) });
    expect(result.current.isProvided()).toBe(false);
    expect(result.current.state.session.status()).not.toBe('provided');

    let binding: Binding | null = null;
    act(() => {
      binding = track(bridgekit.provide(asContract, {}));
    });
    expect(result.current.isProvided()).toBe(true);
    expect(result.current.state.session.status()).toBe('provided');

    act(() => {
      binding?.setState('session', { loggedIn: true });
    });
    expect(result.current.state.session.get()).toEqual({ loggedIn: true });
    expect(getDefaultBridgeKit().isProvided(asContract)).toBe(false);
  });

  test('selector form resolves the instance from BridgeKitProvider', () => {
    const { bridgekit } = createTestBridge();
    track(bridgekit.provide(asContract, {}));
    const { result } = renderHook(() => HostContract((c) => c.isProvided()), {
      wrapper: withBridgeKit(bridgekit),
    });
    expect(result.current).toBe(true);
  });

  test('snapshot identity is stable between renders and changes after a push', () => {
    const { bridgekit } = createTestBridge();
    const binding = track(bridgekit.provide(asContract, {}));
    const { result, rerender } = renderHook(() => HostContract(), {
      wrapper: withBridgeKit(bridgekit),
    });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);

    act(() => {
      binding.setState('language', 'es');
    });
    expect(result.current).not.toBe(first);
    expect(result.current.state.language.get()).toBe('es');
  });

  test('useProvide registers on the BridgeKitProvider instance', () => {
    const { bridgekit } = createTestBridge();
    renderHook(() => HostContract.useProvide({}), { wrapper: withBridgeKit(bridgekit) });
    expect(bridgekit.isProvided(asContract)).toBe(true);
    expect(getDefaultBridgeKit().isProvided(asContract)).toBe(false);
  });
});

// ---- Unobserved reads go through transport.stateRead ---------------------------
// A loopback that behaves like a native host: the contract is announced as native-provided
// at connect (nativeProvided) and its state lives in the loopback store, which answers
// stateRead the way native does (bare value, null when nothing stored, last known after
// the provider left). Status comes from readiness, never from the read.

const RtContract = defineContract('contract-handle.read-through.loopback.test', {
  state: {
    session: State(t.object({ loggedIn: t.boolean() }), { loggedIn: false }),
    language: State(t.literals('ca', 'es'), 'ca'),
    blob: State(t.json(), null),
    note: State(t.nullable(t.string()), 'none'),
  },
});
const RT_GLOBAL = { kind: 'global' } as const;

class NativeHostLoopback extends LoopbackTransport {
  dispatcher: JsDispatcher | null = null;
  constructor(private readonly provided: boolean) {
    super();
  }
  override connect(dispatcher: JsDispatcher): ConnectResult {
    this.dispatcher = dispatcher;
    const result = super.connect(dispatcher);
    return {
      ...result,
      nativeProvided: this.provided ? [{ contractId: RtContract.id, scope: RT_GLOBAL }] : [],
    };
  }
  setNative(key: string, value: unknown): void {
    this.notifyStateChange(RtContract.id, RT_GLOBAL, key, value);
  }
  unprovideNative(): void {
    for (const key of Object.keys(RtContract.descriptor.state)) {
      this.notifyStateChange(RtContract.id, RT_GLOBAL, key, undefined);
    }
    this.dispatcher?.onStateWrite({
      op: 'unprovide',
      contractId: RtContract.id,
      member: '',
      scope: RT_GLOBAL,
      correlationId: '',
      epoch: this.currentEpoch,
      seq: 2,
    });
  }
}

function nativeHost(provided = true) {
  const transport = new NativeHostLoopback(provided);
  const bridgekit = new BridgeKitJs(transport);
  bridgekit.connect();
  return { bridgekit, transport };
}

describe('LoopbackTransport.stateRead answers like native', () => {
  const env = (member: string) => ({
    op: 'stateRead' as const,
    contractId: RtContract.id,
    member,
    scope: RT_GLOBAL,
    correlationId: 'c',
    epoch: 0,
  });

  test('null when nothing stored, the value when stored, last known after unprovide', () => {
    const { transport } = nativeHost();
    expect(transport.stateRead(env('language'))).toEqual({ ok: true, value: null });
    transport.setNative('language', 'es');
    expect(transport.stateRead(env('language'))).toEqual({ ok: true, value: 'es' });
    transport.unprovideNative();
    expect(transport.stateRead(env('language'))).toEqual({ ok: true, value: 'es' });
  });
});

describe('unobserved handle reads through a native-like loopback', () => {
  test('object state with a live value', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('session', { loggedIn: true });
    const handle = RtContract.getState(bridgekit).state.session;
    expect(handle.get()).toEqual({ loggedIn: true });
    expect(handle.status()).toBe('provided');
    transport.setNative('session', { loggedIn: false });
    expect(handle.get()).toEqual({ loggedIn: false });
  });

  test('primitive state', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('language', 'es');
    const handle = RtContract.getState(bridgekit).state.language;
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('provided');
  });

  test('t.json() state returns the bare value', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('blob', { a: [1, 2] });
    const handle = RtContract.getState(bridgekit).state.blob;
    expect(handle.get()).toEqual({ a: [1, 2] });
    expect(handle.status()).toBe('provided');
  });

  test('nullable state holding null is a real value', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('note', null);
    const handle = RtContract.getState(bridgekit).state.note;
    expect(handle.get()).toBeNull();
    expect(handle.status()).toBe('provided');
  });

  test('no provider: initial value, unprovided, no stateRead', () => {
    const { bridgekit, transport } = nativeHost(false);
    const read = jest.spyOn(transport, 'stateRead');
    transport.setNative('language', 'es');
    const handle = RtContract.getState(bridgekit).state.language;
    expect(handle.get()).toBe('ca');
    expect(handle.status()).toBe('unprovided');
    expect(read).not.toHaveBeenCalled();
  });

  test('after unprovide: unprovided with the descriptor initial, like an observer', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('language', 'es');
    const host = RtContract.getState(bridgekit);
    expect(host.state.language.get()).toBe('es');
    transport.unprovideNative();
    expect(host.isProvided()).toBe(false);
    expect(host.state.language.status()).toBe('unprovided');
    expect(host.state.language.get()).toBe('ca');
  });

  test('agrees with useBridgeState on a provided value', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('language', 'es');
    expect(RtContract.getState(bridgekit).state.language.get()).toBe('es');
    const other = nativeHost();
    other.transport.setNative('language', 'es');
    const { result } = renderHook(
      () => useBridgeState(RtContract as unknown as BridgeContract<unknown>, 'language'),
      { wrapper: withBridgeKit(other.bridgekit) },
    );
    expect(result.current).toEqual({ value: 'es', status: 'provided' });
  });

  test('repeated reads are referentially stable until the native value changes', () => {
    const { bridgekit, transport } = nativeHost();
    transport.setNative('session', { loggedIn: true });
    const handle = RtContract.getState(bridgekit).state.session;
    const first = handle.get();
    expect(handle.get()).toBe(first);
    transport.setNative('session', { loggedIn: false });
    expect(handle.get()).not.toBe(first);
  });

  test('a read never starts an observation', () => {
    const { bridgekit, transport } = nativeHost();
    const observe = jest.spyOn(transport, 'stateObserve');
    const handle = RtContract.getState(bridgekit).state.session;
    handle.get();
    handle.status();
    expect(observe).not.toHaveBeenCalled();
  });

  test('observed path is unchanged: no stateRead, cached snapshot, stable between pushes', () => {
    const { bridgekit, transport } = nativeHost();
    const read = jest.spyOn(transport, 'stateRead');
    const handle = RtContract.getState(bridgekit).state.session;
    const unsub = handle.subscribe(() => {});
    transport.setNative('session', { loggedIn: true });
    const first = handle.get();
    expect(first).toEqual({ loggedIn: true });
    expect(handle.get()).toBe(first);
    expect(handle.status()).toBe('provided');
    transport.setNative('session', { loggedIn: false });
    expect(handle.get()).toEqual({ loggedIn: false });
    expect(read).not.toHaveBeenCalled();
    unsub();
  });

  test('JS-provided state keeps the local path with no stateRead', () => {
    const { bridgekit, transport } = createTestBridge();
    const read = jest.spyOn(transport, 'stateRead');
    const binding = track(bridgekit.provide(asContract, {}));
    binding.setState('language', 'es');
    const handle = HostContract.getState(bridgekit).state.language;
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('provided');
    expect(read).not.toHaveBeenCalled();
  });

  test.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    [
      'returns an error',
      () => ({ ok: false as const, code: 'PROVIDER_ERROR' as const, message: 'x' }),
    ],
    [
      'returns a value that fails validation',
      () => ({ ok: true as const, value: { loggedIn: 'nope' } }),
    ],
    ['returns null for a non-nullable schema', () => ({ ok: true as const, value: null })],
  ])('a stateRead that %s falls back to the mirror snapshot', (_name, impl) => {
    const { bridgekit, transport } = nativeHost();
    const handle = RtContract.getState(bridgekit).state.session;
    jest.spyOn(transport, 'stateRead').mockImplementation(impl as never);
    expect(() => handle.get()).not.toThrow();
    expect(handle.get()).toEqual({ loggedIn: false });
    // Connected and provided by readiness: never `initial` once connected.
    expect(handle.status()).toBe('provided');
  });
});
