// ---------------------------------------------------------------------------
// LoopbackTransport must not let tests pass that fail on device.
//
// (a) Every value crosses the same wire as NitroBridgeTransport: a Nitro AnyMap whose
//     values are AnyValue (null | boolean | number | int64 BigInt | string | array |
//     plain object). JSIConverter+AnyMap.hpp copies plain objects key by key (a Date,
//     Map or Set has no own enumerable keys and arrives as {}; a Uint8Array arrives as
//     {"0":..}), throws on undefined, functions, ArrayBuffers and BigInts outside int64.
//     Stream values and state values are wrapped {v}; the receiver unwraps v.
// (b) connect hydrates `snapshot` and `nativeProvided` from native-held state and
//     native providers, like Router.connectDispatcher (JS-pushed state is not native's).
// (c) invokeSync reaches a native Sync implementation (Router.invokeSync resolves native
//     bindings only): CONTRACT_NOT_PROVIDED when no native provider serves it.
// ---------------------------------------------------------------------------

import { describe, expect, jest, test } from '@jest/globals';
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
      _streamsMock: streamsMock,
      _stateMock: stateMock,
    },
  };
});

import { type BridgeContract, defineContract, t } from '../../contract/contract';
import { Async, State, Sync } from '../../contract/markers';
import type { CallEnvelope } from '../../contract/protocol';
import { BridgeKitProvider, useBridgeState } from '../../react/hooks';
import { createTestBridge } from '../../testing';
import { BridgeKitJs } from '../bridgekit';
import { LoopbackTransport } from '../loopbackTransport';
import { NitroBridgeTransport } from '../nitroTransport';
import type { JsDispatcher } from '../transport';

const GLOBAL = { kind: 'global' } as const;

const WireContract = defineContract('runtime.loopback-fidelity.wire', {
  methods: {
    echo: Async(t.json()),
  },
  state: {
    blob: State(t.json(), null),
    at: State(t.date(), new Date(0)),
  },
  streams: {
    ticks: t.stream(t.json()),
  },
});

const NativeHost = defineContract('runtime.loopback-fidelity.native', {
  methods: {
    getMotto: Sync(t.string()),
    nextDay: Sync(t.object({ from: t.date() }), t.date()),
  },
  state: {
    language: State(t.literals('ca', 'es'), 'ca'),
  },
});
const asNativeHost = NativeHost as unknown as BridgeContract<unknown>;

function env(partial: Partial<CallEnvelope> & Pick<CallEnvelope, 'op' | 'member'>): CallEnvelope {
  return {
    contractId: WireContract.id,
    scope: GLOBAL,
    correlationId: 'c',
    epoch: 1,
    ...partial,
  };
}

// ---- (a) wire fidelity ------------------------------------------------------

describe('values cross the Nitro AnyMap wire', () => {
  test('a JS provider result reaches the native caller as a copy carried by AnyValue', async () => {
    const { bridgekit, transport } = createTestBridge();
    const inner = { n: 1, at: new Date(5), list: [1, 'a', null] };
    bridgekit.provide(WireContract, { echo: async () => inner });

    const result = await transport.invoke(env({ op: 'invoke', member: 'echo' }));

    expect(result).toEqual({ ok: true, value: { n: 1, at: {}, list: [1, 'a', null] } });
    const value = (result as { value: { list: unknown[] } }).value;
    expect(value).not.toBe(inner);
    expect(value.list).not.toBe(inner.list);
  });

  test('a JS-provider state push reaches a native observer as {v} unwrapped, never by reference', () => {
    const { bridgekit, transport } = createTestBridge();
    const seen: unknown[] = [];
    transport.stateObserve(env({ op: 'stateObserve', member: 'blob' }), (v) => seen.push(v));
    const binding = bridgekit.provide(WireContract, {});
    const value = { tags: new Set(['x']), when: new Date(1), bytes: new Uint8Array([7, 8]) };

    binding.setState('blob', value);

    expect(seen.at(-1)).toEqual({ tags: {}, when: {}, bytes: { '0': 7, '1': 8 } });
    expect(seen.at(-1)).not.toBe(value);
    binding.close('final');
  });

  test('a stream value reaches the native consumer as a copy', async () => {
    const { bridgekit, transport } = createTestBridge();
    const emitted = { at: new Date(2), nested: { a: [1] } };
    bridgekit.provide(WireContract, {
      ticks: () =>
        (async function* () {
          yield emitted;
        })(),
    });
    const received: unknown[] = [];
    await new Promise<void>((resolve) => {
      transport.openStream(
        env({ op: 'streamOpen', member: 'ticks' }),
        (v) => received.push(v),
        () => resolve(),
      );
    });
    expect(received).toEqual([{ at: {}, nested: { a: [1] } }]);
    expect(received[0]).not.toBe(emitted);
  });

  test('a decoded schema value is rebuilt from the wire (t.date round-trips through a number)', () => {
    const { bridgekit, transport } = createTestBridge();
    const mirror = bridgekit.state(WireContract as unknown as BridgeContract<unknown>, 'at');
    const unsub = mirror.subscribe(() => {});
    const raw: unknown[] = [];
    transport.stateObserve(env({ op: 'stateObserve', member: 'at' }), (v) => raw.push(v));
    const binding = bridgekit.provide(WireContract, {});
    const date = new Date(1234);

    binding.setState('at', date);

    expect(raw.at(-1)).toBe(1234);
    expect(mirror.get().value).toEqual(date);
    expect(mirror.get().value).not.toBe(date);
    unsub();
    binding.close('final');
  });

  test('BigInt in int64 range crosses as BigInt; out of range is rejected like JSI', () => {
    const { transport } = createTestBridge();
    expect(
      transport.stateWrite(env({ op: 'stateWrite', member: 'blob', payload: { v: 5n } })),
    ).toEqual({ ok: true });
    expect(transport.stateRead(env({ op: 'stateRead', member: 'blob' }))).toEqual({
      ok: true,
      value: 5n,
    });
    const tooBig = transport.stateWrite(
      env({ op: 'stateWrite', member: 'blob', payload: { v: 2n ** 70n } }),
    );
    expect(tooBig).toMatchObject({ ok: false, code: 'PROVIDER_ERROR' });
  });

  test('undefined, functions and ArrayBuffers cannot cross: the call fails like Nitro', async () => {
    const { bridgekit, transport } = createTestBridge();
    for (const bad of [[1, undefined], { f: () => 1 }, new ArrayBuffer(2)]) {
      expect(
        transport.stateWrite(env({ op: 'stateWrite', member: 'blob', payload: { v: bad } })),
      ).toMatchObject({ ok: false, code: 'PROVIDER_ERROR' });
    }
    bridgekit.provide(WireContract, { echo: async () => ({ f: () => 1 }) });
    // The provider result is sanitised by encode (functions dropped), so it crosses.
    await expect(transport.invoke(env({ op: 'invoke', member: 'echo' }))).resolves.toEqual({
      ok: true,
      value: {},
    });
  });

  test('a JS provider closing sends a gone signal to native observers (no {v: undefined} write)', () => {
    const { bridgekit, transport } = createTestBridge();
    const seen: unknown[] = [];
    transport.stateObserve(env({ op: 'stateObserve', member: 'blob' }), (v) => seen.push(v));
    const binding = bridgekit.provide(WireContract, {});
    binding.setState('blob', { a: 1 });
    binding.close('final');

    expect(seen.at(-1)).toBeUndefined();
    // Native lastKnown survives the provider: stateRead keeps answering it.
    expect(transport.stateRead(env({ op: 'stateRead', member: 'blob' }))).toEqual({
      ok: true,
      value: { a: 1 },
    });
  });
});

// ---- (b) connect hydration --------------------------------------------------

describe('connect hydrates native state and native providers', () => {
  test('a native provider seeded before connect is provided with its state on connect', () => {
    const transport = new LoopbackTransport();
    transport.provideNative(NativeHost.id, { state: { language: 'es' } });
    const bk = new BridgeKitJs(transport);
    bk.connect();

    expect(bk.isProvided(asNativeHost)).toBe(true);
    const handle = NativeHost.getState(bk).state.language;
    expect({ status: handle.status(), value: handle.get() }).toEqual({
      status: 'provided',
      value: 'es',
    });
    expect(bk.dump().mirrors).toContainEqual(
      expect.objectContaining({ contractId: NativeHost.id, key: 'language', value: 'es' }),
    );
  });

  test('createTestBridge seeds native providers before it connects', () => {
    const { bridgekit } = createTestBridge({
      native: [{ contract: NativeHost, state: { language: 'es' } }],
    });
    const { result } = renderHook(() => useBridgeState(asNativeHost, 'language'), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(BridgeKitProvider, { bridgeKit: bridgekit }, children),
    });
    expect(result.current).toEqual({ status: 'provided', value: 'es' });
  });

  test('a native provider after connect announces readiness and pushes state', () => {
    const { bridgekit, transport } = createTestBridge();
    const { result } = renderHook(() => useBridgeState(asNativeHost, 'language'), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(BridgeKitProvider, { bridgeKit: bridgekit }, children),
    });
    expect(result.current.status).toBe('unprovided');

    act(() => {
      transport.provideNative(NativeHost.id, { state: { language: 'es' } });
    });
    expect(bridgekit.isProvided(asNativeHost)).toBe(true);
    expect(result.current).toEqual({ status: 'provided', value: 'es' });

    act(() => {
      transport.setNativeState(NativeHost.id, 'language', 'ca');
    });
    expect(result.current).toEqual({ status: 'provided', value: 'ca' });

    act(() => {
      transport.unprovideNative(NativeHost.id);
    });
    expect(bridgekit.isProvided(asNativeHost)).toBe(false);
    expect(result.current).toEqual({ status: 'unprovided', value: 'ca' });
  });

  test('reconnect hydrates native state again; JS-pushed state is not in the snapshot', () => {
    const transport = new LoopbackTransport();
    transport.provideNative(NativeHost.id, { state: { language: 'es' } });
    const connect = jest.spyOn(transport, 'connect');
    const bk = new BridgeKitJs(transport);
    bk.connect();
    bk.provide(WireContract, {}).setState('blob', { a: 1 });
    bk.connect();

    const last = connect.mock.results.at(-1)?.value as ReturnType<LoopbackTransport['connect']>;
    expect(last.nativeProvided).toEqual([{ contractId: NativeHost.id, scope: GLOBAL }]);
    expect(last.snapshot).toEqual([
      { contractId: NativeHost.id, key: 'language', scope: GLOBAL, value: 'es' },
    ]);
  });
});

// ---- (c) invokeSync ---------------------------------------------------------

describe('invokeSync reaches a native Sync implementation', () => {
  test('a Sync call returns the native result decoded through the schema', () => {
    const { bridgekit } = createTestBridge({
      native: [
        {
          contract: NativeHost,
          methods: {
            getMotto: () => 'from native',
            // A native adapter sees wire values: t.date() is epoch millis.
            nextDay: (payload) => (payload as { from: number }).from + 86_400_000,
          },
        },
      ],
    });
    const host = bridgekit.bridge(NativeHost) as unknown as {
      getMotto(): string;
      nextDay(p: { from: Date }): Date;
    };
    expect(host.getMotto()).toBe('from native');
    expect(host.nextDay({ from: new Date(0) })).toEqual(new Date(86_400_000));
  });

  test('no native provider: CONTRACT_NOT_PROVIDED (native does not route invokeSync to JS)', () => {
    const { bridgekit } = createTestBridge();
    const host = bridgekit.bridge(NativeHost) as unknown as { getMotto(): string };
    expect(() => host.getMotto()).toThrow(
      expect.objectContaining({ code: 'CONTRACT_NOT_PROVIDED' }),
    );
  });

  test('a member the native provider does not implement: METHOD_NOT_FOUND', () => {
    const { bridgekit } = createTestBridge({ native: [{ contract: NativeHost, methods: {} }] });
    const host = bridgekit.bridge(NativeHost) as unknown as { getMotto(): string };
    expect(() => host.getMotto()).toThrow(expect.objectContaining({ code: 'METHOD_NOT_FOUND' }));
  });

  test('a throwing native implementation: PROVIDER_ERROR', () => {
    const { bridgekit } = createTestBridge({
      native: [
        {
          contract: NativeHost,
          methods: {
            getMotto: () => {
              throw new Error('native boom');
            },
          },
        },
      ],
    });
    const host = bridgekit.bridge(NativeHost) as unknown as { getMotto(): string };
    expect(() => host.getMotto()).toThrow(expect.objectContaining({ code: 'PROVIDER_ERROR' }));
  });

  test('before connect: BRIDGE_NOT_READY', () => {
    const transport = new LoopbackTransport();
    transport.provideNative(NativeHost.id, { methods: { getMotto: () => 'x' } });
    expect(
      transport.invokeSync({
        op: 'invokeSync',
        contractId: NativeHost.id,
        member: 'getMotto',
        scope: GLOBAL,
        correlationId: 'c',
        epoch: 0,
      }),
    ).toMatchObject({ ok: false, code: 'BRIDGE_NOT_READY' });
  });

  test('a JS Sync provider on the same instance stays local-first (no transport)', () => {
    const { bridgekit } = createTestBridge();
    bridgekit.provide(NativeHost, { getMotto: () => 'local' });
    const host = bridgekit.bridge(NativeHost) as unknown as { getMotto(): string };
    expect(host.getMotto()).toBe('local');
  });
});

// ---- parity with NitroBridgeTransport ---------------------------------------
// The same native situation, once as a Nitro fake answering what Router.kt answers and
// once as the loopback: the transport results JS sees must be identical.

type Mocks = Record<string, jest.Mock>;
function nitroMocks(): { host: Mocks; state: Mocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Mocks; _stateMock: Mocks };
  };
  return { host: mod.NitroModules._hostMock, state: mod.NitroModules._stateMock };
}

const idleDispatcher: JsDispatcher = {
  onInvoke: async () => ({ ok: true }),
  onStreamOpen: () => {},
  onStreamClose: () => {},
  onStateWrite: () => ({ ok: true }),
};

function nativeEnv(op: CallEnvelope['op'], member: string, contractId = NativeHost.id) {
  return { op, contractId, member, scope: GLOBAL, correlationId: 'c', epoch: 1 };
}

describe('loopback answers like NitroBridgeTransport over the native Router', () => {
  test('connect, stateRead, invokeSync and the {v} state write agree', () => {
    const { host, state } = nitroMocks();
    for (const fn of [...Object.values(host), ...Object.values(state)]) fn.mockReset();
    host.connectDispatcher.mockReturnValue({
      epoch: BigInt(1),
      snapshot: [{ contractId: NativeHost.id, key: 'language', scope: GLOBAL, v: 'es' }],
      nativeProvided: [{ contractId: NativeHost.id, scope: GLOBAL }],
    });
    state.read.mockReturnValue({ ok: true, value: { v: 'es' } });
    host.invokeSync.mockImplementation((map: unknown) =>
      (map as { member: string }).member === 'getMotto'
        ? { ok: true, value: 'from native' }
        : { ok: false, code: 'METHOD_NOT_FOUND', message: 'x' },
    );
    state.write.mockReturnValue({ ok: true });
    const nitro = new NitroBridgeTransport();

    const loop = new LoopbackTransport();
    loop.provideNative(NativeHost.id, {
      state: { language: 'es' },
      methods: { getMotto: () => 'from native' },
    });

    expect(loop.connect(idleDispatcher)).toEqual(nitro.connect(idleDispatcher));
    const read = nativeEnv('stateRead', 'language');
    expect(loop.stateRead(read)).toEqual(nitro.stateRead(read));
    const sync = nativeEnv('invokeSync', 'getMotto');
    expect(loop.invokeSync(sync)).toEqual(nitro.invokeSync(sync));
    const missing = nativeEnv('invokeSync', 'nextDay');
    expect(loop.invokeSync(missing)).toMatchObject({
      ok: false,
      code: (nitro.invokeSync(missing) as { code: string }).code,
    });

    // JS provider state: Nitro sends {v: value}; the loopback stores v like Router.stateWrite.
    nitro.pushProviderState(WireContract.id, GLOBAL, 'blob', { a: 1 });
    expect((state.write.mock.calls.at(-1)?.[0] as { payload: unknown }).payload).toEqual({
      v: { a: 1 },
    });
    loop.pushProviderState(WireContract.id, GLOBAL, 'blob', { a: 1 });
    expect(loop.stateRead(nativeEnv('stateRead', 'blob', WireContract.id))).toEqual({
      ok: true,
      value: { a: 1 },
    });
  });
});
