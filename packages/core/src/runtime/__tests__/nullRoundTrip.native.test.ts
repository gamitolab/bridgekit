// ---------------------------------------------------------------------------
// Explicit null at the top level, across NitroBridgeTransport, table-driven:
// one row per wrapper, run through params (JS -> native and native -> JS
// provider), Async and Sync results, state push / read-through, and stream values.
//
// A schema that admits a bare null (nullable, json, optional of those) keeps null
// as null. t.optional(T) rejects null outbound (VALIDATION_FAILED, never sent) and
// reads an inbound null as absent (undefined).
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

import type { BridgeContract } from '../../contract/contract';
import { defineContract, t } from '../../contract/contract';
import { Async, State, Stream, Sync } from '../../contract/markers';
import type { AnySchema } from '../../contract/schema';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';
import { streamSource } from '../registry';

type Mocks = Record<string, jest.Mock>;
type AnyMapLike = Record<string, unknown>;
function mocks(): { host: Mocks; streams: Mocks; state: Mocks } {
  const m = (
    jest.requireMock('react-native-nitro-modules') as {
      NitroModules: { _hostMock: Mocks; _streamsMock: Mocks; _stateMock: Mocks };
    }
  ).NitroModules;
  return { host: m._hostMock, streams: m._streamsMock, state: m._stateMock };
}

type Row = {
  name: string;
  schema: () => AnySchema;
  /** Whether null is a value of the schema (validate(schema, null).ok). */
  admitsNull: boolean;
};

const ROWS: readonly Row[] = [
  { name: 'optional', schema: () => t.optional(t.string()), admitsNull: false },
  { name: 'nullable', schema: () => t.nullable(t.string()), admitsNull: true },
  {
    name: 'optional(nullable)',
    schema: () => t.optional(t.nullable(t.string())),
    admitsNull: true,
  },
  { name: 'json', schema: () => t.json(), admitsNull: true },
  { name: 'optional(json)', schema: () => t.optional(t.json()), admitsNull: true },
];

const GLOBAL = { kind: 'global' } as const;

type Members = {
  call: (p?: unknown) => Promise<unknown>;
  callSync: (p?: unknown) => unknown;
};

function contractFor(row: Row, index: number) {
  return defineContract(`runtime.null-round-trip.w${index}`, {
    methods: {
      call: Async(row.schema(), row.schema()),
      callSync: Sync(row.schema(), row.schema()),
    },
    streams: { values: Stream(row.schema()) },
    state: { value: State(row.schema(), 'init') },
  });
}

function connect(contractId: string, nativeProvided: boolean) {
  const { host } = mocks();
  host.connectDispatcher.mockReturnValue({
    epoch: 1,
    snapshot: [],
    nativeProvided: nativeProvided ? [{ contractId, scope: GLOBAL }] : [],
  });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  const onInvoke = (host.connectDispatcher.mock.calls[0] as unknown[])[1] as (
    env: AnyMapLike,
  ) => Promise<AnyMapLike>;
  const onOpenStream = (host.connectDispatcher.mock.calls[0] as unknown[])[2] as (
    env: AnyMapLike,
  ) => void;
  return { bk, onInvoke, onOpenStream };
}

const expectedInbound = (row: Row) => (row.admitsNull ? null : undefined);

beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
});

describe.each(ROWS.map((row, index) => ({ ...row, index })))('top-level null: $name', (row) => {
  const Contract = contractFor(row, row.index);
  const api = (bk: BridgeKitJs) => bk.bridge(Contract) as unknown as Members;

  it('Async params: null is sent as payload null, or rejected when not admitted', async () => {
    const { bk } = connect(Contract.id, true);
    const { host } = mocks();
    host.invoke.mockImplementation(async () => ({ ok: true, value: 'r' }));
    const call = api(bk).call(null);
    if (row.admitsNull) {
      await call;
      const env = host.invoke.mock.calls[0]?.[0] as AnyMapLike;
      expect('payload' in env).toBe(true);
      expect(env.payload).toBeNull();
    } else {
      await expect(call).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(host.invoke).not.toHaveBeenCalled();
    }
  });

  it('Async params: undefined sends no payload key (unchanged)', async () => {
    if (row.name === 'nullable' || row.name === 'json') return; // not optional
    const { bk } = connect(Contract.id, true);
    const { host } = mocks();
    host.invoke.mockImplementation(async () => ({ ok: true, value: 'r' }));
    await api(bk).call(undefined);
    expect('payload' in (host.invoke.mock.calls[0]?.[0] as AnyMapLike)).toBe(false);
  });

  it('Async result: native value null resolves as null (or undefined when not admitted)', async () => {
    const { bk } = connect(Contract.id, true);
    mocks().host.invoke.mockImplementation(async () => ({ ok: true, value: null }));
    await expect(api(bk).call('x')).resolves.toBe(expectedInbound(row));
  });

  it('Sync result: native value null returns null (or undefined when not admitted)', () => {
    const { bk } = connect(Contract.id, true);
    mocks().host.invokeSync.mockReturnValue({ ok: true, value: null });
    expect(api(bk).callSync('x')).toBe(expectedInbound(row));
  });

  it('native -> JS provider params: payload null reaches the provider as null', async () => {
    const { bk, onInvoke } = connect(Contract.id, false);
    const received: unknown[] = [];
    bk.provide(Contract as unknown as BridgeContract<unknown>, {
      call: async (p: unknown) => {
        received.push(p);
        return 'ok';
      },
      callSync: () => 'ok',
    });
    const res = await onInvoke({
      op: 'invoke',
      contractId: Contract.id,
      member: 'call',
      scope: GLOBAL,
      payload: null,
      correlationId: 'c1',
      epoch: 1,
    });
    expect(res).toStrictEqual({ ok: true, value: 'ok' });
    expect(received).toStrictEqual([expectedInbound(row)]);
  });

  it('state push {v: null} sets the observed value to null', () => {
    const { bk } = connect(Contract.id, true);
    const handle = Contract.getState(bk).state.value as unknown as {
      get(): unknown;
      status(): string;
      subscribe(cb: (v: unknown) => void): () => void;
    };
    const unsub = handle.subscribe(() => {});
    const onChange = mocks().state.observe.mock.calls[0]?.[1] as (m: AnyMapLike) => void;
    onChange({ v: null });
    expect(handle.get()).toBe(expectedInbound(row));
    expect(handle.status()).toBe('provided');
    unsub();
  });

  it('unobserved state read {v: null} reads null', () => {
    const { bk } = connect(Contract.id, true);
    mocks().state.read.mockReturnValue({ ok: true, value: { v: null } });
    const handle = Contract.getState(bk).state.value as unknown as {
      get(): unknown;
      status(): string;
    };
    expect(handle.get()).toBe(expectedInbound(row));
    expect(handle.status()).toBe('provided');
  });

  it('stream value {v: null} is delivered as null', () => {
    mocks().streams.open.mockReturnValue('s-1');
    const { bk } = connect(Contract.id, true);
    const seen: unknown[] = [];
    const source = (
      bk.bridge(Contract) as unknown as {
        values: () => { subscribe(cb: (v: unknown) => void): () => void };
      }
    ).values();
    source.subscribe((v) => seen.push(v));
    const onNext = mocks().streams.open.mock.calls[0]?.[1] as (m: AnyMapLike) => void;
    onNext({ v: null });
    expect(seen).toStrictEqual([expectedInbound(row)]);
  });

  // ---- outbound (JS -> native) ------------------------------------------------

  it('Sync params: null is sent as payload null, or thrown when not admitted', () => {
    const { bk } = connect(Contract.id, true);
    const { host } = mocks();
    host.invokeSync.mockReturnValue({ ok: true, value: 'r' });
    if (row.admitsNull) {
      api(bk).callSync(null);
      const env = host.invokeSync.mock.calls[0]?.[0] as AnyMapLike;
      expect('payload' in env).toBe(true);
      expect(env.payload).toBeNull();
    } else {
      expect(() => api(bk).callSync(null)).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(host.invokeSync).not.toHaveBeenCalled();
    }
  });

  it('JS provider result null answers native with value null, or VALIDATION_FAILED', async () => {
    const { bk, onInvoke } = connect(Contract.id, false);
    bk.provide(Contract as unknown as BridgeContract<unknown>, {
      call: async () => null,
      callSync: () => null,
    });
    const res = await onInvoke({
      op: 'invoke',
      contractId: Contract.id,
      member: 'call',
      scope: GLOBAL,
      payload: 'x',
      correlationId: 'c2',
      epoch: 1,
    });
    if (row.admitsNull) {
      expect(res).toStrictEqual({ ok: true, value: null });
    } else {
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
    }
  });

  it('JS provider setState(null) writes {v: null}, or throws when not admitted', () => {
    const { bk } = connect(Contract.id, false);
    const binding = bk.provide(Contract as unknown as BridgeContract<unknown>, {
      call: async () => 'r',
      callSync: () => 'r',
    }) as unknown as { setState(key: string, value: unknown): void };
    const { state } = mocks();
    state.write.mockReturnValue({ ok: true });
    state.write.mockClear();
    if (row.admitsNull) {
      binding.setState('value', null);
      const written = state.write.mock.calls.at(-1)?.[0] as AnyMapLike;
      expect(written.member).toBe('value');
      expect(written.payload).toStrictEqual({ v: null });
    } else {
      expect(() => binding.setState('value', null)).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(state.write).not.toHaveBeenCalled();
    }
  });

  it('JS provider stream emitting null sends {v: null}, or ends VALIDATION_FAILED', async () => {
    const { bk, onOpenStream } = connect(Contract.id, false);
    bk.provide(Contract as unknown as BridgeContract<unknown>, {
      call: async () => 'r',
      callSync: () => 'r',
      values: () =>
        streamSource<unknown>((emit) => {
          emit(null);
          return () => {};
        }),
    });
    onOpenStream({
      op: 'streamOpen',
      contractId: Contract.id,
      member: 'values',
      scope: GLOBAL,
      correlationId: 'c3',
      epoch: 1,
      streamId: 's-out',
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    const { streams } = mocks();
    if (row.admitsNull) {
      expect(streams.emitFromJs.mock.calls).toStrictEqual([['s-out', { v: null }]]);
    } else {
      expect(streams.emitFromJs).not.toHaveBeenCalled();
      expect(streams.endFromJs.mock.calls[0]?.[1]).toMatchObject({
        ok: false,
        code: 'VALIDATION_FAILED',
      });
    }
  });
});
