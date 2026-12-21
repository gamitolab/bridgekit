// ---------------------------------------------------------------------------
// B-24: a failed fire-and-forget (`Void`) call is reported in every build.
//
// Void keeps its semantics (never throws, never rejects). Every drop increments
// diagnostics.firesDropped, warns once per contract.member and failure code even
// with dev off, and reaches diagnostics.onFireDropped listeners.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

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
    },
  };
});

import { defineContract, t } from '../../contract/contract';
import { Void } from '../../contract/markers';
import type { FireDroppedEvent } from '../../index.native';
import { BridgeKitJs } from '../bridgekit';
import { diagnostics } from '../diagnostics';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
function host(): Mocks {
  return (jest.requireMock('react-native-nitro-modules') as { NitroModules: { _hostMock: Mocks } })
    .NitroModules._hostMock;
}

const Analytics = defineContract('runtime.fire-dropped.test', {
  methods: {
    track: Void(t.object({ name: t.string() })),
    ping: Void(),
  },
});

function connectNative(): BridgeKitJs {
  host().connectDispatcher.mockReturnValue({ epoch: 1, snapshot: [], nativeProvided: [] });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  return bk;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const globals = globalThis as { __DEV__?: boolean };
const originalDev = globals.__DEV__;

let warnSpy: jest.SpiedFunction<typeof console.warn>;
let events: FireDroppedEvent[];
let unsubscribe: () => void;

beforeEach(() => {
  for (const fn of Object.values(host())) fn.mockReset();
  diagnostics.reset();
  // Production build: the report must not depend on dev mode.
  globals.__DEV__ = false;
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  events = [];
  unsubscribe = diagnostics.onFireDropped((event) => events.push(event));
});

afterEach(() => {
  unsubscribe();
  warnSpy.mockRestore();
  globals.__DEV__ = originalDev;
});

describe('Void failure reporting (transport path, Nitro)', () => {
  it('reports a native error result in a production build without throwing', async () => {
    host().invoke.mockResolvedValue({
      ok: false,
      code: 'PROVIDER_ERROR',
      message: 'native provider blew up',
    });
    const bk = connectNative();
    const proxy = bk.bridge(Analytics);

    expect(() => proxy.track({ name: 'open' })).not.toThrow();
    await flush();

    expect(events).toEqual([
      {
        contractId: Analytics.id,
        member: 'track',
        code: 'PROVIDER_ERROR',
        message: 'native provider blew up',
      },
    ]);
    expect(diagnostics.getCounters().firesDropped).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain(
      `fire ${Analytics.id}.track dropped (PROVIDER_ERROR)`,
    );
  });

  it('warns once per contract.member and code but notifies the listener on every drop', async () => {
    host().invoke.mockResolvedValue({ ok: false, code: 'CONTRACT_NOT_PROVIDED', message: 'nope' });
    const bk = connectNative();
    const proxy = bk.bridge(Analytics);

    proxy.track({ name: 'a' });
    proxy.track({ name: 'b' });
    proxy.ping();
    await flush();

    expect(events.map((e) => `${e.member}:${e.code}`)).toEqual([
      'track:CONTRACT_NOT_PROVIDED',
      'track:CONTRACT_NOT_PROVIDED',
      'ping:CONTRACT_NOT_PROVIDED',
    ]);
    expect(diagnostics.getCounters().firesDropped).toBe(3);
    // One warn for track, one for ping.
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('reports a transport rejection as PROVIDER_ERROR', async () => {
    const bk = connectNative();
    (bk as unknown as { _transport: { invoke: unknown } })._transport.invoke = () =>
      Promise.reject(new Error('jsi gone'));
    bk.bridge(Analytics).ping();
    await flush();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ member: 'ping', code: 'PROVIDER_ERROR' });
    expect(events[0]?.message).toContain('jsi gone');
  });

  it('reports a transport that throws synchronously without throwing to the caller', () => {
    const bk = connectNative();
    (bk as unknown as { _transport: { invoke: unknown } })._transport.invoke = () => {
      throw new Error('sync boom');
    };

    expect(() => bk.bridge(Analytics).ping()).not.toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ member: 'ping', code: 'PROVIDER_ERROR' });
  });

  it('a successful fire reports nothing', async () => {
    host().invoke.mockResolvedValue({ ok: true });
    const bk = connectNative();
    bk.bridge(Analytics).track({ name: 'ok' });
    await flush();

    expect(host().invoke).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(diagnostics.getCounters().firesDropped).toBe(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a throwing listener does not make the Void call throw, and unsubscribe stops delivery', async () => {
    host().invoke.mockResolvedValue({ ok: false, code: 'PROVIDER_ERROR', message: 'x' });
    const bk = connectNative();
    const off = diagnostics.onFireDropped(() => {
      throw new Error('listener bug');
    });
    bk.bridge(Analytics).ping();
    await flush();
    off();
    unsubscribe();
    bk.bridge(Analytics).ping();
    await flush();

    expect(events).toHaveLength(1);
    expect(diagnostics.getCounters().firesDropped).toBe(2);
  });
});

describe('Void failure reporting (local-first path)', () => {
  it('reports a missing local method as METHOD_NOT_FOUND', () => {
    const bk = connectNative();
    bk.provide(Analytics, {});
    expect(() => bk.bridge(Analytics).ping()).not.toThrow();

    expect(events).toEqual([
      expect.objectContaining({
        contractId: Analytics.id,
        member: 'ping',
        code: 'METHOD_NOT_FOUND',
      }),
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(host().invoke).not.toHaveBeenCalled();
  });

  it('reports a local provider that throws synchronously as PROVIDER_ERROR', () => {
    const bk = connectNative();
    bk.provide(Analytics, {
      track: () => {
        throw new Error('sync provider bug');
      },
    });
    expect(() => bk.bridge(Analytics).track({ name: 'x' })).not.toThrow();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ member: 'track', code: 'PROVIDER_ERROR' });
    expect(events[0]?.message).toContain('sync provider bug');
  });

  it('reports a local provider that rejects as PROVIDER_ERROR', async () => {
    const bk = connectNative();
    bk.provide(Analytics, { track: async () => Promise.reject(new Error('async provider bug')) });
    bk.bridge(Analytics).track({ name: 'x' });
    await flush();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ member: 'track', code: 'PROVIDER_ERROR' });
    expect(events[0]?.message).toContain('async provider bug');
    expect(diagnostics.getCounters().firesDropped).toBe(1);
  });

  it('a local provider that succeeds reports nothing', async () => {
    const bk = connectNative();
    const track = jest.fn();
    bk.provide(Analytics, { track });
    bk.bridge(Analytics).track({ name: 'x' });
    await flush();

    expect(track).toHaveBeenCalledWith({ name: 'x' });
    expect(events).toEqual([]);
  });
});

describe('dev-gated warnOnce is unchanged', () => {
  it('warnOnce stays silent with dev off', () => {
    diagnostics.warnOnce('some-key', 'dev only');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
