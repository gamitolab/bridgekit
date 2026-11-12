// ---------------------------------------------------------------------------
// Capability API (G-05): the contract handle's supports(member). Native hosts send a
// `memberHashes` map (keys from memberHashes(descriptor): methods.x, streams.x, state.x)
// inside connect `nativeProvided` entries and inside native `op:'provide'` readiness
// deltas; older hosts send nothing. Everything here crosses NitroBridgeTransport through a
// fake of react-native-nitro-modules.
//
// supports(member):
//   true      the host declares that member with the same hash
//   false     the contract is provided with member info, but the member is absent from it,
//             its hash differs, or the name is not a member of the local contract
//   undefined the contract is not provided natively, or the host sent no (or malformed)
//             member info; also for a contract provided only by a JS provider
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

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

// Import AFTER mock
import { defineContract, t } from '../../contract/contract';
import { memberHashes } from '../../contract/hash';
import { Async, State, Stream } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';
import type { Binding } from '../registry';

type Mocks = Record<string, jest.Mock>;
type AnyMapLike = Record<string, unknown>;

function mocks(): { host: Mocks; state: Mocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Mocks; _stateMock: Mocks };
  };
  return { host: mod.NitroModules._hostMock, state: mod.NitroModules._stateMock };
}

const NativeHost = defineContract('runtime.capability.native-host.test', {
  methods: { greet: Async(t.object({ name: t.string() }), t.string()) },
  streams: { ticks: Stream(t.number()) },
  state: { language: State(t.literals('ca', 'es'), 'ca') },
});
const JsOnly = defineContract('runtime.capability.js-only.test', {
  methods: { ping: Async(t.string()) },
});

const GLOBAL = { kind: 'global' } as const;
const FEATURE_A = { kind: 'feature', feature: 'A' } as const;
const HOST_HASHES = memberHashes(NativeHost.descriptor);

/** A native engine fake: connect returns `nativeProvided`; deltas go through onStateWrite. */
class FakeNative {
  epoch = 0;
  seq = 0;
  nativeProvided: unknown[] = [];
  onStateWrite: ((m: AnyMapLike) => void) | null = null;
  /** Deltas to fire from inside connectDispatcher (before connect returns). */
  duringConnect: AnyMapLike[] = [];

  install(): void {
    const { host, state } = mocks();
    host.connectDispatcher.mockImplementation((...args: unknown[]) => {
      this.epoch += 1;
      this.onStateWrite = args[4] as (m: AnyMapLike) => void;
      for (const delta of this.duringConnect) this.onStateWrite({ ...delta, epoch: this.epoch });
      return { epoch: this.epoch, snapshot: [], nativeProvided: this.nativeProvided };
    });
    state.write.mockImplementation(() => ({ ok: true }));
    state.read.mockImplementation(() => ({ ok: true, value: { v: null } }));
    state.observe.mockImplementation(() => 'o1');
  }

  delta(fields: AnyMapLike): AnyMapLike {
    this.seq += 1;
    return {
      contractId: NativeHost.id,
      scope: GLOBAL,
      epoch: this.epoch,
      seq: this.seq,
      member: '',
      correlationId: '',
      ...fields,
    };
  }

  push(fields: AnyMapLike): void {
    this.onStateWrite?.(this.delta(fields));
  }
}

let native: FakeNative;
const bindings: Binding[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  native = new FakeNative();
  native.install();
});

afterEach(() => {
  for (const b of bindings.splice(0)) {
    try {
      b.close('final');
    } catch {
      /* already closed */
    }
  }
});

function connectJs(): BridgeKitJs {
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  return bk;
}

describe('supports(member) with connect nativeProvided', () => {
  it('new host: every member declared with the same hash is supported (methods, streams, state)', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const host = NativeHost.getState(connectJs());
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBe(true);
    expect(host.supports('ticks')).toBe(true);
    expect(host.supports('language')).toBe(true);
  });

  it('old host without memberHashes: provided but unknown (undefined)', () => {
    native.nativeProvided = [{ contractId: NativeHost.id, scope: GLOBAL }];
    const host = NativeHost.getState(connectJs());
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBeUndefined();
    expect(host.supports('language')).toBeUndefined();
  });

  it('member absent from the host map: false', () => {
    const { 'methods.greet': _omitted, ...rest } = HOST_HASHES;
    native.nativeProvided = [{ contractId: NativeHost.id, scope: GLOBAL, memberHashes: rest }];
    const host = NativeHost.getState(connectJs());
    expect(host.supports('greet')).toBe(false);
    expect(host.supports('ticks')).toBe(true);
  });

  it('changed hash: false', () => {
    native.nativeProvided = [
      {
        contractId: NativeHost.id,
        scope: GLOBAL,
        memberHashes: { ...HOST_HASHES, 'state.language': '00000000' },
      },
    ];
    const host = NativeHost.getState(connectJs());
    expect(host.supports('language')).toBe(false);
    expect(host.supports('greet')).toBe(true);
  });

  it('not provided: undefined', () => {
    native.nativeProvided = [];
    const host = NativeHost.getState(connectJs());
    expect(host.isProvided()).toBe(false);
    expect(host.supports('greet')).toBeUndefined();
  });

  it.each([
    ['a string', 'methods.greet'],
    ['null', null],
    ['an array', [HOST_HASHES['methods.greet']]],
    ['a non-string value', { ...HOST_HASHES, 'methods.greet': 123 }],
    ['a number', 42],
  ])('malformed memberHashes (%s): provided, undefined, never throws', (_label, malformed) => {
    native.nativeProvided = [{ contractId: NativeHost.id, scope: GLOBAL, memberHashes: malformed }];
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBeUndefined();
  });

  // An empty map carries no member info, exactly like a missing one: provided, unknown.
  it('an empty memberHashes map is no member info: provided, undefined', () => {
    native.nativeProvided = [{ contractId: NativeHost.id, scope: GLOBAL, memberHashes: {} }];
    const host = NativeHost.getState(connectJs());
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBeUndefined();
    expect(host.supports('language')).toBeUndefined();
    expect(host.supports('ticks')).toBeUndefined();
    expect(host.supports('missing')).toBeUndefined();
  });

  it('a name that is not a member of the local contract: false with member info, undefined without', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const withInfo = NativeHost.getState(connectJs());
    expect(withInfo.supports('missing')).toBe(false);
    expect(withInfo.supports('toString')).toBe(false);
    expect(withInfo.supports('constructor')).toBe(false);
    expect(withInfo.supports('__proto__')).toBe(false);

    native.nativeProvided = [{ contractId: NativeHost.id, scope: GLOBAL }];
    expect(NativeHost.getState(connectJs()).supports('missing')).toBeUndefined();
  });

  it('a qualified key is not a bare member name', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    expect(NativeHost.getState(connectJs()).supports('methods.greet')).toBe(false);
  });
});

describe('supports(member) scope resolution matches isProvided', () => {
  it('a feature-scoped consumer falls back to the global provider and its member info', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const bk = connectJs();
    const scoped = NativeHost.scoped({ feature: 'A' }).getState(bk);
    expect(scoped.isProvided()).toBe(true);
    expect(scoped.supports('greet')).toBe(true);
  });

  it('the narrowest provided scope wins, as for isProvided', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
      { contractId: NativeHost.id, scope: FEATURE_A },
    ];
    const bk = connectJs();
    expect(NativeHost.scoped({ feature: 'A' }).getState(bk).supports('greet')).toBeUndefined();
    expect(NativeHost.getState(bk).supports('greet')).toBe(true);
    expect(NativeHost.scoped({ feature: 'B' }).getState(bk).supports('greet')).toBe(true);
  });

  it('a contract provided only by a JS provider has no host member info: undefined', () => {
    const bk = connectJs();
    bindings.push(bk.provide(JsOnly, { ping: async () => 'pong' }));
    const consumer = JsOnly.getState(bk);
    expect(consumer.isProvided()).toBe(true);
    expect(consumer.supports('ping')).toBeUndefined();
  });
});

describe('supports(member) with native readiness deltas', () => {
  it('a provide delta with memberHashes after connect makes members supported', () => {
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    expect(host.supports('greet')).toBeUndefined();

    native.push({ op: 'provide', memberHashes: HOST_HASHES });
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBe(true);
  });

  it('unprovide drops member info; a later provide without memberHashes stays unknown', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    expect(host.supports('greet')).toBe(true);

    native.push({ op: 'unprovide' });
    expect(host.isProvided()).toBe(false);
    expect(host.supports('greet')).toBeUndefined();

    native.push({ op: 'provide' });
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBeUndefined();
  });

  it('a provide delta without memberHashes replaces earlier member info (old engine took over)', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const bk = connectJs();
    native.push({ op: 'provide' });
    expect(NativeHost.getState(bk).supports('greet')).toBeUndefined();
  });

  it('a provide delta with malformed memberHashes keeps the contract provided, without member info', () => {
    const bk = connectJs();
    expect(() => native.push({ op: 'provide', memberHashes: 'garbage' })).not.toThrow();
    const host = NativeHost.getState(bk);
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBeUndefined();
  });

  it('a provide delta with an empty memberHashes map is no member info: undefined', () => {
    const bk = connectJs();
    native.push({ op: 'provide', memberHashes: {} });
    const host = NativeHost.getState(bk);
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBeUndefined();
    expect(host.supports('language')).toBeUndefined();
  });

  it('a provide delta with an empty memberHashes map replaces earlier member info', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const bk = connectJs();
    expect(NativeHost.getState(bk).supports('greet')).toBe(true);
    native.push({ op: 'provide', memberHashes: {} });
    expect(NativeHost.getState(bk).supports('greet')).toBeUndefined();
  });

  it('a provide delta queued during connect hydration keeps its memberHashes', () => {
    native.duringConnect = [native.delta({ op: 'provide', memberHashes: HOST_HASHES })];
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    expect(host.isProvided()).toBe(true);
    expect(host.supports('greet')).toBe(true);
  });

  it('a stale (lower seq) provide delta does not change member info', () => {
    native.nativeProvided = [];
    const bk = connectJs();
    native.push({ op: 'provide', memberHashes: HOST_HASHES });
    const stale = native.delta({ op: 'provide', memberHashes: {} });
    native.push({ op: 'provide', memberHashes: HOST_HASHES });
    native.onStateWrite?.(stale);
    expect(NativeHost.getState(bk).supports('greet')).toBe(true);
  });

  it('readiness diagnostics are unchanged by member info', () => {
    native.nativeProvided = [
      { contractId: NativeHost.id, scope: GLOBAL, memberHashes: HOST_HASHES },
    ];
    const bk = connectJs();
    expect(bk.nativeReadiness.dump()).toEqual([
      { contractId: NativeHost.id, provided: true, scopeKey: 'global', seq: 0 },
    ]);
  });
});
