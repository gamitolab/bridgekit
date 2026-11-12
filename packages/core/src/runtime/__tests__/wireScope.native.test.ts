// A scope with an undefined key cannot cross Nitro's AnyMap (undefined is rejected at
// JSI). `<BridgeScopeProvider instance="i1">` without `feature` and
// `Contract.scoped({ instance: 'i1' })` both build { kind:'instance', feature: undefined }.
// Native reads a missing feature as "" (Scope.kt fromEnvelopeMap) and JS serializeScope
// does the same, so the wire form simply omits undefined scope keys.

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
import { Async } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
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

const C = defineContract('runtime.wire-scope.test', { methods: { ping: Async(t.string()) } });

function hasUndefinedValue(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some(hasUndefinedValue);
}

beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
  host.connectDispatcher.mockReturnValue({ epoch: 1, snapshot: [], nativeProvided: [] });
  host.invoke.mockResolvedValue({ ok: true, value: 'pong' });
});

describe('scope on the Nitro wire', () => {
  it('an instance scope without feature crosses without an undefined key', async () => {
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    await expect(C.scoped({ instance: 'i1' }).getState(bk).ping()).resolves.toBe('pong');
    const sent = mocks().host.invoke.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent.scope).toEqual({ kind: 'instance', instance: 'i1' });
    expect(hasUndefinedValue(sent)).toBe(false);
  });

  it('a full instance scope is unchanged', async () => {
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    await C.scoped({ feature: 'f', instance: 'i1' }).getState(bk).ping();
    const sent = mocks().host.invoke.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent.scope).toEqual({ kind: 'instance', feature: 'f', instance: 'i1' });
  });
});
