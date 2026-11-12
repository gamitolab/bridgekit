// ---------------------------------------------------------------------------
// B-25: what JS sends toward native is validated against the schema before it is
// encoded. Params on invoke / invokeSync / fire / openStream, and the values a JS
// provider returns, emits or sets. A mismatch never reaches the wire:
//   Async -> rejects VALIDATION_FAILED     Sync -> throws VALIDATION_FAILED
//   Void  -> dropped via onFireDropped     Stream params -> onError VALIDATION_FAILED
//   JS provider result -> VALIDATION_FAILED envelope to native
//   JS provider stream value -> stream ended with VALIDATION_FAILED
// A stream value that fails to decode ends the stream with a typed error instead of
// throwing out of the transport callback.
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

import { defineContract, t } from '../../contract/contract';
import { Async, State, Stream, Sync, Void } from '../../contract/markers';
import type { BridgeError } from '../../contract/protocol';
import { BridgeKitJs } from '../bridgekit';
import { diagnostics, type FireDroppedEvent } from '../diagnostics';
import { NitroBridgeTransport } from '../nitroTransport';
import { streamSource } from '../registry';

type Mocks = Record<string, jest.Mock>;
function mocks(): { host: Mocks; streams: Mocks; state: Mocks } {
  const m = (
    jest.requireMock('react-native-nitro-modules') as {
      NitroModules: { _hostMock: Mocks; _streamsMock: Mocks; _stateMock: Mocks };
    }
  ).NitroModules;
  return { host: m._hostMock, streams: m._streamsMock, state: m._stateMock };
}

const Numbers = defineContract('runtime.outbound-validation.test', {
  methods: {
    sum: Async(t.object({ values: t.array(t.number()) }), t.number()),
    sumSync: Sync(t.object({ values: t.array(t.number()) }), t.number()),
    record: Void(t.object({ values: t.array(t.number()) })),
    count: Async(t.number()),
    reset: Async(t.void()),
    store: Async(t.object({ blob: t.json() }), t.boolean()),
  },
  streams: {
    ticks: Stream(t.number(), t.object({ every: t.number() })),
    blobs: Stream(t.binary()),
  },
  state: {
    total: State(t.number(), 0),
  },
});

const GLOBAL = { kind: 'global' } as const;

function connectNative() {
  const { host } = mocks();
  host.connectDispatcher.mockReturnValue({ epoch: 1, snapshot: [], nativeProvided: [] });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  const calls = host.connectDispatcher.mock.calls[0] as unknown[];
  return {
    bk,
    nativeInvoke: calls[1] as (env: Record<string, unknown>) => Promise<Record<string, unknown>>,
    nativeOpenStream: calls[2] as (env: Record<string, unknown>) => void,
  };
}

function envFor(member: string, payload?: unknown): Record<string, unknown> {
  return {
    op: 'invoke',
    contractId: Numbers.id,
    member,
    scope: GLOBAL,
    correlationId: 'n-1',
    epoch: 1,
    ...(payload !== undefined ? { payload } : {}),
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

let warnSpy: jest.SpiedFunction<typeof console.warn>;
beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
  diagnostics.reset();
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
});

describe('outbound params (JS consumer -> native provider)', () => {
  it('Async rejects [1, undefined, 3] with VALIDATION_FAILED and never calls native', async () => {
    const { bk } = connectNative();
    const call = bk.bridge(Numbers).sum({ values: [1, undefined, 3] as unknown as number[] });

    await expect(call).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Numbers.id,
      member: 'sum',
      details: { path: 'values[1]' },
    });
    expect(mocks().host.invoke).not.toHaveBeenCalled();
  });

  it('Async still sends valid params encoded', async () => {
    mocks().host.invoke.mockResolvedValue({ ok: true, value: 6 });
    const { bk } = connectNative();

    await expect(bk.bridge(Numbers).sum({ values: [1, 2, 3] })).resolves.toBe(6);
    expect(mocks().host.invoke.mock.calls[0]?.[0]).toMatchObject({
      member: 'sum',
      payload: { values: [1, 2, 3] },
    });
  });

  it('Async with a params schema called without params keeps sending no payload', async () => {
    mocks().host.invoke.mockResolvedValue({ ok: true, value: 0 });
    const { bk } = connectNative();
    const sum = bk.bridge(Numbers).sum as unknown as () => Promise<number>;

    await expect(sum()).resolves.toBe(0);
    expect(mocks().host.invoke.mock.calls[0]?.[0]).not.toHaveProperty('payload');
  });

  it('a valid value that fails to encode still rejects INCOMPATIBLE_CONTRACT (unchanged)', async () => {
    const { bk } = connectNative();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    await expect(bk.bridge(Numbers).store({ blob: cyclic })).rejects.toMatchObject({
      code: 'INCOMPATIBLE_CONTRACT',
    });
    expect(mocks().host.invoke).not.toHaveBeenCalled();
  });

  it('Sync throws VALIDATION_FAILED and never calls native', () => {
    const { bk } = connectNative();
    let thrown: unknown;
    try {
      bk.bridge(Numbers).sumSync({ values: [1, Number.NaN] });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'VALIDATION_FAILED', details: { path: 'values[1]' } });
    expect(mocks().host.invokeSync).not.toHaveBeenCalled();
  });

  it('Void with invalid params is dropped through onFireDropped, never thrown or sent', () => {
    const { bk } = connectNative();
    const events: FireDroppedEvent[] = [];
    const off = diagnostics.onFireDropped((event) => events.push(event));
    try {
      expect(() =>
        bk.bridge(Numbers).record({ values: [1, undefined, 3] as unknown as number[] }),
      ).not.toThrow();
    } finally {
      off();
    }
    expect(events).toEqual([
      expect.objectContaining({ member: 'record', code: 'VALIDATION_FAILED' }),
    ]);
    expect(diagnostics.getCounters().firesDropped).toBe(1);
    expect(mocks().host.invoke).not.toHaveBeenCalled();
  });

  it('Stream with invalid params ends with VALIDATION_FAILED and never opens natively', () => {
    const { bk } = connectNative();
    const onError = jest.fn<(error: BridgeError) => void>();
    bk.bridge(Numbers)
      .ticks({ every: 'soon' as unknown as number })
      .subscribe(() => {}, { onError });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'VALIDATION_FAILED', details: { path: 'every' } }),
    );
    expect(mocks().streams.open).not.toHaveBeenCalled();
  });
});

describe('JS provider values crossing to native', () => {
  it('an invalid provider result answers native with a VALIDATION_FAILED envelope', async () => {
    const { bk, nativeInvoke } = connectNative();
    bk.provide(Numbers, { count: async () => 'many' as unknown as number });

    const result = await nativeInvoke(envFor('count'));
    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
      contractId: Numbers.id,
      member: 'count',
    });
    expect(result).not.toHaveProperty('value');
  });

  it('a valid provider result is still returned', async () => {
    const { bk, nativeInvoke } = connectNative();
    bk.provide(Numbers, { sum: async ({ values }) => values.reduce((a, b) => a + b, 0) });

    await expect(nativeInvoke(envFor('sum', { values: [1, 2] }))).resolves.toEqual({
      ok: true,
      value: 3,
    });
  });

  it('a void result ignores a stray provider return value (unchanged)', async () => {
    const { bk, nativeInvoke } = connectNative();
    bk.provide(Numbers, { reset: async () => 'ignored' as unknown as undefined });

    await expect(nativeInvoke(envFor('reset'))).resolves.toEqual({ ok: true });
  });

  it('an invalid provider stream value ends the stream with VALIDATION_FAILED', async () => {
    const { bk, nativeOpenStream } = connectNative();
    bk.provide(Numbers, {
      ticks: () =>
        streamSource<number>((emit) => {
          emit(1);
          emit(Number.POSITIVE_INFINITY);
          emit(3);
          return () => {};
        }),
    });

    nativeOpenStream({
      ...envFor('ticks', { every: 1 }),
      op: 'streamOpen',
      streamId: 's-1',
    });
    await flush();

    const { streams } = mocks();
    expect(streams.emitFromJs.mock.calls).toEqual([['s-1', { v: 1 }]]);
    expect(streams.endFromJs).toHaveBeenCalledTimes(1);
    expect(streams.endFromJs.mock.calls[0]?.[1]).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
      member: 'ticks',
    });
  });

  it('an invalid provider setState throws VALIDATION_FAILED and writes nothing (unchanged)', () => {
    const { bk } = connectNative();
    const binding = bk.provide(Numbers, {});
    mocks().state.write.mockClear();

    expect(() => binding.setState('total', 'lots')).toThrow(
      expect.objectContaining({ code: 'VALIDATION_FAILED' }),
    );
    expect(mocks().state.write).not.toHaveBeenCalled();
  });
});

describe('inbound stream value decode failure', () => {
  it('ends the stream with a typed error, closes it natively, and does not throw', () => {
    mocks().streams.open.mockReturnValue('s-9');
    const { bk } = connectNative();
    const onError = jest.fn<(error: BridgeError) => void>();
    const onValue = jest.fn();
    bk.bridge(Numbers).blobs().subscribe(onValue, { onError });

    const onNext = mocks().streams.open.mock.calls[0]?.[1] as (m: Record<string, unknown>) => void;
    expect(() => onNext({ v: '!!not-base64!!' })).not.toThrow();

    expect(onValue).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Numbers.id,
      member: 'blobs',
    });
    expect(mocks().streams.close).toHaveBeenCalledWith('s-9');

    // Later values from the dead session are ignored.
    onNext({ v: 'AAEC' });
    expect(onValue).not.toHaveBeenCalled();
  });

  it('a value that fails to decode during open (sync replay) still closes the native stream', () => {
    const { bk } = connectNative();
    mocks().streams.open.mockImplementation((...args: unknown[]) => {
      (args[1] as (m: Record<string, unknown>) => void)({ v: '!!not-base64!!' });
      return 's-sync';
    });
    const onError = jest.fn<(error: BridgeError) => void>();
    const onValue = jest.fn();

    expect(() => bk.bridge(Numbers).blobs().subscribe(onValue, { onError })).not.toThrow();

    expect(onValue).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(mocks().streams.close).toHaveBeenCalledTimes(1);
    expect(mocks().streams.close).toHaveBeenCalledWith('s-sync');
  });

  it('a decodable stream value is still delivered', () => {
    mocks().streams.open.mockReturnValue('s-10');
    const { bk } = connectNative();
    const onValue = jest.fn();
    bk.bridge(Numbers).blobs().subscribe(onValue);

    const onNext = mocks().streams.open.mock.calls[0]?.[1] as (m: Record<string, unknown>) => void;
    onNext({ v: 'AAEC' });
    expect(onValue).toHaveBeenCalledWith(new Uint8Array([0, 1, 2]));
  });
});
