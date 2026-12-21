// ---------------------------------------------------------------------------
// A JS provider closing never sends `undefined` across the transport.
//
// Real JSI cannot carry `undefined` inside a Nitro AnyMap: the call fails. "Provider
// gone" is the readiness announcement {op:'unprovide'} (Router.kt stateWrite branch on
// op 'unprovide' -> jsProvidedContracts.remove + StateStore.markJsContractsUnprovided,
// Router.swift stateWrite op 'unprovide' -> markJsContractUnprovided), which moves the
// contract's native state to Replacing (gone to native observers, last known kept) and
// to Unprovided after the grace window. No per-key write is part of that signal.
//
// The Nitro fake below rejects `undefined` anywhere in any hybrid call argument, like
// real JSI, and records each rejection so a swallowed failure still fails the test.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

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
import { State } from '../../contract/markers';
import type { CallEnvelope } from '../../contract/protocol';
import { BridgeKitJs } from '../bridgekit';
import { LoopbackTransport } from '../loopbackTransport';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
function mocks(): { host: Mocks; streams: Mocks; state: Mocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Mocks; _streamsMock: Mocks; _stateMock: Mocks };
  };
  return {
    host: mod.NitroModules._hostMock,
    streams: mod.NitroModules._streamsMock,
    state: mod.NitroModules._stateMock,
  };
}

/** Throws like JSI when `value` holds `undefined` at any depth (map values, array items). */
function assertNoUndefined(value: unknown, path: string): void {
  if (value === undefined) throw new TypeError(`JSI: undefined is not an AnyMap value at ${path}`);
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      assertNoUndefined(item, `${path}[${i}]`);
    });
    return;
  }
  for (const [key, item] of Object.entries(value)) assertNoUndefined(item, `${path}.${key}`);
}

const C = defineContract('runtime.provider-close-wire.test', {
  state: {
    language: State(t.literals('ca', 'es'), 'ca'),
    count: State(t.number(), 0),
  },
});
const asContract = C as unknown as BridgeContract<unknown>;
const GLOBAL = { kind: 'global' } as const;

/** Strict Nitro fake: every map argument of every hybrid call is checked. */
function strictNative() {
  const { host, streams, state } = mocks();
  const rejected: string[] = [];
  const writes: Array<Record<string, unknown>> = [];
  const strict = (name: string, fn: jest.Mock, impl: (...args: unknown[]) => unknown) => {
    fn.mockImplementation((...args: unknown[]) => {
      args.forEach((arg, i) => {
        if (typeof arg === 'function') return;
        try {
          assertNoUndefined(arg, `${name}#${i}`);
        } catch (err) {
          rejected.push(String(err));
          throw err;
        }
      });
      return impl(...args);
    });
  };
  strict('connectDispatcher', host.connectDispatcher, () => ({
    epoch: BigInt(1),
    snapshot: [],
    nativeProvided: [],
  }));
  strict('invoke', host.invoke, () => Promise.resolve({ ok: true, value: { v: null } }));
  strict('invokeSync', host.invokeSync, () => ({ ok: true, value: { v: null } }));
  for (const [name, fn] of Object.entries(streams)) strict(name, fn, () => 'stream-1');
  strict('read', state.read, () => ({ ok: true, value: { v: null } }));
  strict('observe', state.observe, () => 'obs-1');
  strict('unobserve', state.unobserve, () => undefined);
  strict('write', state.write, (map) => {
    writes.push(map as Record<string, unknown>);
    return { ok: true };
  });
  return { rejected, writes };
}

beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
});

describe('JS provider close through a strict Nitro fake', () => {
  it.each([
    ['final'],
    ['replacing'],
  ] as const)("close('%s') sends only the unprovide announcement, never an undefined value", (reason) => {
    const native = strictNative();
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    const binding = bk.provide(asContract, {});
    binding.setState('language', 'es');
    native.writes.length = 0;

    binding.close(reason);

    expect(native.rejected).toEqual([]);
    expect(native.writes).toEqual([
      {
        op: 'unprovide',
        contractId: C.id,
        member: '',
        correlationId: '',
        epoch: 1,
        scope: GLOBAL,
      },
    ]);
  });

  it('provide and setState still cross with their {v} values', () => {
    const native = strictNative();
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    const binding = bk.provide(asContract, {});
    binding.setState('count', 3);

    expect(native.rejected).toEqual([]);
    const counts = native.writes.filter((w) => w.member === 'count').map((w) => w.payload);
    expect(counts).toEqual([{ v: 0 }, { v: 3 }]);
    expect(native.writes.filter((w) => w.op === 'provide')).toHaveLength(1);
    binding.close('final');
  });

  it('after close every read path reads unprovided with the descriptor initial', () => {
    strictNative();
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    const handle = C.getState(bk).state.language;
    const seen: string[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));
    const binding = bk.provide(asContract, {});
    binding.setState('language', 'es');
    expect(handle.get()).toBe('es');

    binding.close('final');

    expect(C.getState(bk).isProvided()).toBe(false);
    expect({ status: handle.status(), value: handle.get() }).toEqual({
      status: 'unprovided',
      value: 'ca',
    });
    expect(bk.state(asContract, 'language').get()).toEqual({ status: 'unprovided', value: 'ca' });
    unsub();
  });

  it('a stale second close sends nothing', () => {
    const native = strictNative();
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    const binding = bk.provide(asContract, {});
    binding.close('final');
    native.writes.length = 0;

    binding.close('final');

    expect(native.writes).toEqual([]);
    expect(native.rejected).toEqual([]);
  });
});

describe('JS provider close through LoopbackTransport (crossWire rejects undefined)', () => {
  it('close produces no failed stateWrite and native observers get the gone signal', () => {
    const transport = new LoopbackTransport();
    const bk = new BridgeKitJs(transport);
    bk.connect();
    const binding = bk.provide(asContract, {});
    binding.setState('language', 'es');

    const results: Array<{ op: string; ok: boolean }> = [];
    const original = transport.stateWrite.bind(transport);
    jest.spyOn(transport, 'stateWrite').mockImplementation((env: CallEnvelope) => {
      const result = original(env);
      results.push({ op: env.op, ok: result.ok });
      return result;
    });
    const nativeSeen: unknown[] = [];
    transport.stateObserve(
      {
        op: 'stateObserve',
        contractId: C.id,
        member: 'language',
        scope: GLOBAL,
        correlationId: 'native-observer',
        epoch: 0,
      },
      (raw) => nativeSeen.push(raw),
    );
    nativeSeen.length = 0;

    binding.close('final');

    expect(results).toEqual([{ op: 'unprovide', ok: true }]);
    expect(nativeSeen).toEqual([undefined]);
  });
});
