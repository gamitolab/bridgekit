// ---------------------------------------------------------------------------
// Unobserved handle reads through NitroBridgeTransport.stateRead.
//
// Native stateRead (alpha.5 and current) answers {ok:true, value:{v:<value>}} and never
// reports "not provided": nothing stored gives {v:null} (StateStore.read -> Initial(null),
// Router.kt stateRead -> okEnv(mapOf("v" to value.valueOrNull()))), and after unprovide
// it gives the last known value (BridgeValue.valueOrNull). So the transport unwraps v at
// the boundary and the handle takes its status from readiness, never from the read.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('react-native-nitro-modules', () => {
  const mockFn = () => jest.fn();
  const hostMock = {
    invoke: mockFn(),
    invokeSync: mockFn(),
    connectDispatcher: mockFn(),
  };
  const streamsMock = {
    open: mockFn(),
    close: mockFn(),
    emitFromJs: mockFn(),
    endFromJs: mockFn(),
  };
  const stateMock = {
    read: mockFn(),
    observe: mockFn(),
    unobserve: mockFn(),
    write: mockFn(),
  };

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
import { State } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
function mocks(): { host: Mocks; state: Mocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Mocks; _stateMock: Mocks };
  };
  return { host: mod.NitroModules._hostMock, state: mod.NitroModules._stateMock };
}

const Host = defineContract('runtime.read-through.nitro.test', {
  state: {
    session: State(t.object({ loggedIn: t.boolean() }), { loggedIn: false }),
    language: State(t.literals('ca', 'es'), 'ca'),
    blob: State(t.json(), null),
    note: State(t.nullable(t.string()), 'none'),
  },
});
const GLOBAL = { kind: 'global' } as const;

/** Fake alpha.5-style native: epoch and seq as BigInt, wrapped {v} state reads. */
function connectNative(opts: { provided: boolean; values?: Record<string, unknown> }) {
  const { host, state } = mocks();
  host.connectDispatcher.mockReturnValue({
    epoch: BigInt(1),
    snapshot: [],
    nativeProvided: opts.provided ? [{ contractId: Host.id, scope: GLOBAL }] : [],
  });
  const values: Record<string, unknown> = { ...(opts.values ?? {}) };
  state.read.mockImplementation((env: unknown) => {
    const member = (env as { member: string }).member;
    return { ok: true, value: { v: member in values ? values[member] : null } };
  });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  const onStateWrite = (host.connectDispatcher.mock.calls[0] as unknown[])[4] as (
    m: Record<string, unknown>,
  ) => void;
  return { bk, values, onStateWrite, read: state.read };
}

beforeEach(() => {
  const { host, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(state)]) fn.mockReset();
});

describe('NitroBridgeTransport.stateRead', () => {
  it('unwraps {v} so the transport contract is the bare encoded value', () => {
    const { bk } = connectNative({ provided: true, values: { language: 'es' } });
    const transport = (bk as unknown as { _transport: NitroBridgeTransport })._transport;
    const env = {
      op: 'stateRead' as const,
      contractId: Host.id,
      member: 'language',
      scope: GLOBAL,
      correlationId: 'c',
      epoch: 0,
    };
    expect(transport.stateRead(env)).toEqual({ ok: true, value: 'es' });
  });

  it('maps native null (nothing stored) to a bare null', () => {
    const { bk } = connectNative({ provided: true });
    const transport = (bk as unknown as { _transport: NitroBridgeTransport })._transport;
    expect(
      transport.stateRead({
        op: 'stateRead',
        contractId: Host.id,
        member: 'blob',
        scope: GLOBAL,
        correlationId: 'c',
        epoch: 0,
      }),
    ).toEqual({ ok: true, value: null });
  });
});

describe('unobserved handle reads through a Nitro fake (provided)', () => {
  it('object state with a live value', () => {
    const { bk } = connectNative({ provided: true, values: { session: { loggedIn: true } } });
    const handle = Host.getState(bk).state.session;
    expect(handle.get()).toEqual({ loggedIn: true });
    expect(handle.status()).toBe('provided');
  });

  it('primitive state', () => {
    const { bk } = connectNative({ provided: true, values: { language: 'es' } });
    const handle = Host.getState(bk).state.language;
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('provided');
  });

  it('t.json() state returns the bare value, never {v}', () => {
    const { bk } = connectNative({ provided: true, values: { blob: { a: [1, 2] } } });
    const handle = Host.getState(bk).state.blob;
    expect(handle.get()).toEqual({ a: [1, 2] });
    expect(handle.status()).toBe('provided');
  });

  it('nullable state holding null is a real value', () => {
    const { bk } = connectNative({ provided: true, values: { note: null } });
    const handle = Host.getState(bk).state.note;
    expect(handle.get()).toBeNull();
    expect(handle.status()).toBe('provided');
  });

  it('native null for a schema that does not allow it falls back to the mirror snapshot', () => {
    const { bk } = connectNative({ provided: true });
    const handle = Host.getState(bk).state.session;
    expect(handle.get()).toEqual({ loggedIn: false });
    // Connected and provided by readiness: never `initial` once connected.
    expect(handle.status()).toBe('provided');
  });

  it('a value that fails validation falls back to the mirror snapshot', () => {
    const { bk } = connectNative({ provided: true, values: { language: 'fr' } });
    const handle = Host.getState(bk).state.language;
    expect(handle.get()).toBe('ca');
    expect(handle.status()).toBe('provided');
  });

  it('a throwing native read falls back and does not throw', () => {
    const { bk, read } = connectNative({ provided: true });
    read.mockImplementation(() => {
      throw new Error('native boom');
    });
    const handle = Host.getState(bk).state.language;
    expect(() => handle.get()).not.toThrow();
    expect(handle.get()).toBe('ca');
  });

  it('repeated reads are referentially stable until the native value changes', () => {
    const { bk, values } = connectNative({
      provided: true,
      values: { session: { loggedIn: true } },
    });
    const handle = Host.getState(bk).state.session;
    const first = handle.get();
    expect(handle.get()).toBe(first);
    values.session = { loggedIn: false };
    expect(handle.get()).toEqual({ loggedIn: false });
  });
});

describe('unobserved handle reads through a Nitro fake (not provided)', () => {
  it('no provider: initial value, unprovided, and no native read', () => {
    const { bk, read } = connectNative({ provided: false, values: { language: 'es' } });
    const handle = Host.getState(bk).state.language;
    expect(handle.get()).toBe('ca');
    expect(handle.status()).toBe('unprovided');
    expect(read).not.toHaveBeenCalled();
  });

  it('after unprovide: unprovided with the descriptor initial, as an observer would read it', () => {
    const { bk, onStateWrite } = connectNative({
      provided: true,
      values: { language: 'es' },
    });
    const host = Host.getState(bk);
    expect(host.state.language.get()).toBe('es');

    onStateWrite({
      op: 'unprovide',
      contractId: Host.id,
      member: '',
      scope: GLOBAL,
      correlationId: '',
      epoch: BigInt(1),
      seq: BigInt(2),
    });

    expect(host.isProvided()).toBe(false);
    expect(host.state.language.status()).toBe('unprovided');
    expect(host.state.language.get()).toBe('ca');
  });

  it('unprovide of one scope leaves a mirror still served through a provided scope', () => {
    const FEATURE = { kind: 'feature', feature: 'f' } as const;
    const { bk, onStateWrite } = connectNative({
      provided: true,
      values: { language: 'es' },
    });
    onStateWrite({
      op: 'provide',
      contractId: Host.id,
      member: '',
      scope: FEATURE,
      correlationId: '',
      epoch: BigInt(1),
      seq: BigInt(2),
    });
    const featureHandle = Host.getState(bk, { scope: FEATURE }).state.language;
    expect(featureHandle.get()).toBe('es');

    onStateWrite({
      op: 'unprovide',
      contractId: Host.id,
      member: '',
      scope: FEATURE,
      correlationId: '',
      epoch: BigInt(1),
      seq: BigInt(3),
    });

    // The global provider still serves the feature scope through the fallback chain.
    expect(featureHandle.status()).toBe('provided');
    expect(featureHandle.get()).toBe('es');
  });
});
