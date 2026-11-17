// LoopbackTransport carries a native provider's raw `memberHashes` the way the device does
// (inside connect `nativeProvided` entries and inside `op:'provide'` readiness deltas) and
// reads it with the same rules as NitroBridgeTransport. Parity: the same raw maps go
// through a Nitro fake and through the loopback, and supports() must answer the same.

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
      _stateMock: stateMock,
    },
  };
});

// Import AFTER mock
import { defineContract, t } from '../../contract/contract';
import { memberHashes } from '../../contract/hash';
import { Async, State } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
import { LoopbackTransport } from '../loopbackTransport';
import { NitroBridgeTransport } from '../nitroTransport';

type HostMocks = { connectDispatcher: jest.Mock };
type StateMocks = { read: jest.Mock; observe: jest.Mock };
type AnyMapLike = Record<string, unknown>;

function mocks(): { host: HostMocks; state: StateMocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: HostMocks; _stateMock: StateMocks };
  };
  return { host: mod.NitroModules._hostMock, state: mod.NitroModules._stateMock };
}

const Host = defineContract('runtime.loopback-member-hashes.test', {
  methods: { greet: Async(t.object({ name: t.string() }), t.string()) },
  state: { language: State(t.string(), 'ca') },
});
const GLOBAL = { kind: 'global' } as const;
const HASHES = memberHashes(Host.descriptor);
const OMIT = Symbol('omit');

// Raw `memberHashes` values a host may send (OMIT = field absent).
const CASES: Array<[string, unknown]> = [
  ['valid map', HASHES],
  ['map without greet', { 'state.language': HASHES['state.language'] }],
  ['map with a changed hash', { ...HASHES, 'methods.greet': 'changed0' }],
  ['empty map', {}],
  ['non-string value', { ...HASHES, 'methods.greet': 7 }],
  ['array', ['methods.greet']],
  ['null', null],
  ['field omitted', OMIT],
];

function withHashes(entry: AnyMapLike, raw: unknown): AnyMapLike {
  return raw === OMIT ? entry : { ...entry, memberHashes: raw };
}

function answers(bk: BridgeKitJs) {
  const host = Host.getState(bk);
  return {
    provided: host.isProvided(),
    greet: host.supports('greet'),
    language: host.supports('language'),
  };
}

let onStateWrite: ((m: AnyMapLike) => void) | null = null;
let nativeProvided: unknown[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  onStateWrite = null;
  nativeProvided = [];
  const { host, state } = mocks();
  host.connectDispatcher.mockImplementation((...args: unknown[]) => {
    onStateWrite = args[4] as (m: AnyMapLike) => void;
    return { epoch: 1, snapshot: [], nativeProvided };
  });
  state.read.mockImplementation(() => ({ ok: true, value: { v: null } }));
  state.observe.mockImplementation(() => 'o1');
});

describe('loopback memberHashes parity with NitroBridgeTransport', () => {
  it.each(CASES)('connect nativeProvided, %s', (_name, raw) => {
    nativeProvided = [withHashes({ contractId: Host.id, scope: GLOBAL }, raw)];
    const nitro = new BridgeKitJs(new NitroBridgeTransport());
    nitro.connect();

    const loopback = new LoopbackTransport();
    loopback.provideNative(Host.id, raw === OMIT ? {} : { memberHashes: raw });
    const lb = new BridgeKitJs(loopback);
    lb.connect();

    expect(answers(lb)).toEqual(answers(nitro));
    expect(answers(lb).provided).toBe(true);
  });

  it.each(CASES)('provide readiness delta, %s', (_name, raw) => {
    const nitro = new BridgeKitJs(new NitroBridgeTransport());
    nitro.connect();
    onStateWrite?.(
      withHashes(
        {
          op: 'provide',
          contractId: Host.id,
          scope: GLOBAL,
          member: '',
          correlationId: '',
          epoch: 1,
          seq: 1,
        },
        raw,
      ),
    );

    const loopback = new LoopbackTransport();
    const lb = new BridgeKitJs(loopback);
    lb.connect();
    loopback.provideNative(Host.id, raw === OMIT ? {} : { memberHashes: raw });

    expect(answers(lb)).toEqual(answers(nitro));
    expect(answers(lb).provided).toBe(true);
  });

  it('the declared map does not stay shared with the seed object (it crosses the wire)', () => {
    const raw: Record<string, string> = { ...HASHES };
    const loopback = new LoopbackTransport();
    loopback.provideNative(Host.id, { memberHashes: raw });
    const lb = new BridgeKitJs(loopback);
    lb.connect();
    raw['methods.greet'] = 'mutated0';
    expect(Host.getState(lb).supports('greet')).toBe(true);
  });

  it('a value that cannot cross the wire fails like JSI', () => {
    const loopback = new LoopbackTransport();
    expect(() =>
      loopback.provideNative(Host.id, { memberHashes: { 'methods.greet': undefined } }),
    ).toThrow();
  });
});
