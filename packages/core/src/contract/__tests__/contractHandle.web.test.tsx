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
    ['stream', 'isProvided'],
    ['stream', 'state'],
  ])('defineContract rejects a %s named "%s"', (kind, name) => {
    const shape =
      kind === 'method'
        ? { methods: { [name]: Async(t.string()) } }
        : { streams: { [name]: Stream(t.string()) } };
    expect(() =>
      defineContract(`contract-handle.reserved-${kind}-${name.toLowerCase()}.test`, shape),
    ).toThrow(`reserved`);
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
// LoopbackTransport.notifyStateChange is the loopback's native-held state store (what a
// native provider's pushes land in). Loopback cannot announce native readiness, so
// isProvided() stays false in these tests; only the state read path is exercised.

describe('unobserved handle reads (native-held state)', () => {
  const GLOBAL = { kind: 'global' } as const;

  test('an unobserved read returns the latest native value and provided', () => {
    const { bridgekit, transport } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;

    transport.notifyStateChange(HostContract.id, GLOBAL, 'session', { loggedIn: true });
    expect(handle.get()).toEqual({ loggedIn: true });
    expect(handle.status()).toBe('provided');

    transport.notifyStateChange(HostContract.id, GLOBAL, 'session', { loggedIn: false });
    expect(handle.get()).toEqual({ loggedIn: false });
  });

  test('agrees with useBridgeState on the same value', () => {
    const { bridgekit, transport } = createTestBridge();
    transport.notifyStateChange(HostContract.id, GLOBAL, 'language', 'es');
    const handle = HostContract.getState(bridgekit).state.language;
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('provided');

    const { result } = renderHook(() => useBridgeState(asContract, 'language'), {
      wrapper: withBridgeKit(createTestBridgeWithState('language', 'es')),
    });
    expect(result.current).toEqual({ value: 'es', status: 'provided' });
  });

  test('an unobserved read on an unprovided contract returns the initial and unprovided', () => {
    const { bridgekit } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;
    expect(handle.get()).toEqual({ loggedIn: false });
    expect(handle.status()).toBe('unprovided');
  });

  test('repeated unobserved reads are referentially stable until the native value changes', () => {
    const { bridgekit, transport } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;
    transport.notifyStateChange(HostContract.id, GLOBAL, 'session', { loggedIn: true });
    const first = handle.get();
    expect(handle.get()).toBe(first);
    transport.notifyStateChange(HostContract.id, GLOBAL, 'session', { loggedIn: false });
    expect(handle.get()).not.toBe(first);
  });

  test('a read never starts an observation', () => {
    const { bridgekit, transport } = createTestBridge();
    const observe = jest.spyOn(transport, 'stateObserve');
    const handle = HostContract.getState(bridgekit).state.session;
    handle.get();
    handle.status();
    expect(observe).not.toHaveBeenCalled();
  });

  test('observed path is unchanged: no stateRead, cached snapshot, stable between pushes', () => {
    const { bridgekit, transport } = createTestBridge();
    const read = jest.spyOn(transport, 'stateRead');
    const handle = HostContract.getState(bridgekit).state.session;
    const unsub = handle.subscribe(() => {});
    transport.notifyStateChange(HostContract.id, GLOBAL, 'session', { loggedIn: true });

    const first = handle.get();
    expect(first).toEqual({ loggedIn: true });
    expect(handle.get()).toBe(first);
    expect(handle.status()).toBe('provided');
    expect(read).not.toHaveBeenCalled();

    transport.notifyStateChange(HostContract.id, GLOBAL, 'session', { loggedIn: false });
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
    ['returns an undecodable value', () => ({ ok: true as const, value: { loggedIn: 'nope' } })],
  ])('a stateRead that %s falls back to the mirror snapshot', (_name, impl) => {
    const { bridgekit, transport } = createTestBridge();
    const handle = HostContract.getState(bridgekit).state.session;
    jest.spyOn(transport, 'stateRead').mockImplementation(impl as never);
    expect(() => handle.get()).not.toThrow();
    expect(handle.get()).toEqual({ loggedIn: false });
    expect(handle.status()).toBe('initial');
  });
});

function createTestBridgeWithState(key: string, value: unknown): BridgeKitJs {
  const { bridgekit, transport } = createTestBridge();
  transport.notifyStateChange(HostContract.id, { kind: 'global' }, key, value);
  return bridgekit;
}
