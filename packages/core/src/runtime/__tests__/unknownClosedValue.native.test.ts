// ---------------------------------------------------------------------------
// Skew: a newer host sends a literal, enum value or union variant this bundle does
// not know. Generated Swift and Kotlin decoders reject it; JS does too, on every
// inbound path, with VALIDATION_FAILED and the path of the failing slot:
//   Async / Sync result           -> rejects / throws VALIDATION_FAILED
//   stream value                  -> stream ends with VALIDATION_FAILED, value not delivered
//   state push / connect snapshot -> keeps the last value, mirror error VALIDATION_FAILED
//   unobserved stateRead          -> falls back, snapshot error VALIDATION_FAILED
//   native -> JS provider invoke / openStream params -> VALIDATION_FAILED to native,
//                                    provider never called
//   native -> JS provider state write -> not applied, never throws into the JSI callback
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

import { defineContract, t } from '../../contract/contract';
import { Async, State, Stream, Sync } from '../../contract/markers';
import type { BridgeError } from '../../contract/protocol';
import { BridgeKitJs } from '../bridgekit';
import { diagnostics } from '../diagnostics';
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

const Kind = t.literals('a', 'b');
const Level = t.enum({ Low: 0, High: 1 });
const Item = t.object({ kind: Kind, level: Level });
const Items = t.object({ items: t.array(Item) });
const Shape = t.union('type', { circle: t.object({ r: t.number() }) });
const Feed = defineContract('runtime.unknown-closed-value.test', {
  methods: {
    load: Async(t.void(), Items),
    kindSync: Sync(t.void(), Kind),
    shape: Async(t.void(), Shape),
    take: Async(Items, t.boolean()),
  },
  streams: {
    items: Stream(Item),
    watch: Stream(t.number(), t.object({ kind: Kind })),
  },
  state: {
    mode: State(Kind, 'a'),
    level: State(Level, 0),
    count: State(t.number(), 0),
  },
});
const GLOBAL = { kind: 'global' } as const;

let observers: Array<{ member: string; onChange: (m: AnyMapLike) => void }> = [];
let snapshot: AnyMapLike[] = [];

function connect(nativeProvided = true) {
  const { host } = mocks();
  host.connectDispatcher.mockImplementation(() => ({
    epoch: 1,
    snapshot,
    nativeProvided: nativeProvided ? [{ contractId: Feed.id, scope: GLOBAL }] : [],
  }));
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  const calls = host.connectDispatcher.mock.calls[0] as unknown[];
  return {
    bk,
    nativeInvoke: calls[1] as (env: AnyMapLike) => Promise<AnyMapLike>,
    nativeOpenStream: calls[2] as (env: AnyMapLike) => void,
    nativeStateWrite: calls[4] as (env: AnyMapLike) => void,
  };
}

function envFor(member: string, payload?: unknown, op = 'invoke'): AnyMapLike {
  return {
    op,
    contractId: Feed.id,
    member,
    scope: GLOBAL,
    correlationId: 'n-1',
    epoch: 1,
    ...(payload !== undefined ? { payload } : {}),
  };
}

function push(member: string, map: AnyMapLike): void {
  for (const o of observers) if (o.member === member) o.onChange(map);
}

function syncError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
  diagnostics.reset();
  observers = [];
  snapshot = [];
  streams.open.mockReturnValue('s-1');
  state.observe.mockImplementation((env: unknown, onChange: unknown) => {
    observers.push({
      member: (env as AnyMapLike).member as string,
      onChange: onChange as (m: AnyMapLike) => void,
    });
    return `o${observers.length}`;
  });
  state.write.mockReturnValue({ ok: true });
});

describe('method results', () => {
  it('Async rejects an unknown nested literal with VALIDATION_FAILED at its path', async () => {
    mocks().host.invoke.mockResolvedValue({
      ok: true,
      value: {
        items: [
          { kind: 'a', level: 0 },
          { kind: 'zzz', level: 1 },
        ],
      },
    });
    await expect(connect().bk.bridge(Feed).load()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Feed.id,
      member: 'load',
      scope: GLOBAL,
      details: { path: 'items[1].kind' },
    });
  });

  it('Async rejects an unknown nested enum value with VALIDATION_FAILED at its path', async () => {
    mocks().host.invoke.mockResolvedValue({
      ok: true,
      value: { items: [{ kind: 'a', level: 7 }] },
    });
    await expect(connect().bk.bridge(Feed).load()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { path: 'items[0].level' },
    });
  });

  it('Async rejects an unknown union variant with VALIDATION_FAILED at the discriminant', async () => {
    mocks().host.invoke.mockResolvedValue({ ok: true, value: { type: 'square', side: 2 } });
    await expect(connect().bk.bridge(Feed).shape()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      member: 'shape',
      details: { path: 'type' },
    });
  });

  it('Sync throws an unknown top-level literal as VALIDATION_FAILED', () => {
    mocks().host.invokeSync.mockReturnValue({ ok: true, value: 'zzz' });
    const { bk } = connect();
    expect(syncError(() => bk.bridge(Feed).kindSync())).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Feed.id,
      member: 'kindSync',
      details: { path: '' },
    });
  });

  it('still returns known values (unchanged)', async () => {
    mocks().host.invoke.mockResolvedValue({
      ok: true,
      value: { items: [{ kind: 'b', level: 1 }] },
    });
    mocks().host.invokeSync.mockReturnValue({ ok: true, value: 'b' });
    const { bk } = connect();
    await expect(bk.bridge(Feed).load()).resolves.toEqual({ items: [{ kind: 'b', level: 1 }] });
    expect(bk.bridge(Feed).kindSync()).toBe('b');
  });
});

describe('stream values', () => {
  it('ends the stream with VALIDATION_FAILED at the path and never delivers the value', () => {
    const { bk } = connect();
    const onValue = jest.fn();
    const onError = jest.fn<(error: BridgeError) => void>();
    bk.bridge(Feed).items().subscribe(onValue, { onError });
    const onNext = mocks().streams.open.mock.calls[0]?.[1] as (m: AnyMapLike) => void;

    onNext({ v: { kind: 'a', level: 1 } });
    expect(() => onNext({ v: { kind: 'a', level: 5 } })).not.toThrow();
    onNext({ v: { kind: 'b', level: 0 } });

    expect(onValue.mock.calls).toEqual([[{ kind: 'a', level: 1 }]]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Feed.id,
      member: 'items',
      scope: GLOBAL,
      details: { path: 'level' },
    });
    expect(mocks().streams.close).toHaveBeenCalledWith('s-1');
  });
});

describe('state values', () => {
  it('an observed push keeps the last value and latches VALIDATION_FAILED at the path', () => {
    const { bk } = connect();
    const handle = Feed.getState(bk).state.mode;
    const unsub = handle.subscribe(() => {});
    push('mode', { v: 'b' });
    expect(handle.get()).toBe('b');

    push('mode', { v: 'zzz' });

    expect(handle.get()).toBe('b');
    expect(handle.status()).toBe('provided');
    expect(bk.state(Feed, 'mode').get().error).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Feed.id,
      member: 'mode',
      details: { path: '' },
    });
    expect(diagnostics.getCounters().errors).toBe(1);

    push('mode', { v: 'a' });
    expect(handle.get()).toBe('a');
    expect(bk.state(Feed, 'mode').get().error).toBeUndefined();
    unsub();
  });

  it('a connect snapshot with an unknown enum value keeps the initial and latches VALIDATION_FAILED', () => {
    snapshot = [{ contractId: Feed.id, key: 'level', scope: GLOBAL, v: 9 }];
    const { bk } = connect();
    const mirror = bk.state(Feed, 'level');
    expect(mirror.get().value).toBe(0);
    expect(mirror.get().error).toMatchObject({
      code: 'VALIDATION_FAILED',
      member: 'level',
      details: { path: '' },
    });
  });

  it('a connect snapshot with a known value still hydrates (unchanged)', () => {
    snapshot = [{ contractId: Feed.id, key: 'level', scope: GLOBAL, v: 1 }];
    const { bk } = connect();
    expect(bk.state(Feed, 'level').get()).toMatchObject({ value: 1, status: 'provided' });
    expect(bk.state(Feed, 'level').get().error).toBeUndefined();
  });

  it('an unobserved stateRead of an unknown literal falls back and reports VALIDATION_FAILED', () => {
    mocks().state.read.mockReturnValue({ ok: true, value: { v: 'zzz' } });
    const { bk } = connect();
    expect(Feed.getState(bk).state.mode.get()).toBe('a');

    const first = bk.state(Feed, 'mode').readThrough(true);
    expect(first.value).toBe('a');
    expect(first.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      member: 'mode',
      details: { path: '' },
    });
    // Same wire value: same snapshot object (stable for useSyncExternalStore-style readers).
    expect(bk.state(Feed, 'mode').readThrough(true)).toBe(first);
  });

  it('an unobserved stateRead of a known value still reads it (unchanged)', () => {
    mocks().state.read.mockReturnValue({ ok: true, value: { v: 'b' } });
    const { bk } = connect();
    expect(Feed.getState(bk).state.mode.get()).toBe('b');
    expect(bk.state(Feed, 'mode').readThrough(true).error).toBeUndefined();
  });
});

describe('native calls into a JS provider', () => {
  it('invoke params with an unknown literal answer VALIDATION_FAILED without calling the provider', async () => {
    const { bk, nativeInvoke } = connect(false);
    const take = jest.fn(async () => true);
    bk.provide(Feed, { take });

    const result = await nativeInvoke(
      envFor('take', {
        items: [
          { kind: 'a', level: 0 },
          { kind: 'zzz', level: 0 },
        ],
      }),
    );

    expect(take).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
      contractId: Feed.id,
      member: 'take',
      details: { path: 'items[1].kind' },
    });
  });

  it('invoke params with known values still reach the provider (unchanged)', async () => {
    const { bk, nativeInvoke } = connect(false);
    const take = jest.fn(async () => true);
    bk.provide(Feed, { take });

    await expect(
      nativeInvoke(envFor('take', { items: [{ kind: 'b', level: 1 }] })),
    ).resolves.toEqual({ ok: true, value: true });
    expect(take).toHaveBeenCalledWith({ items: [{ kind: 'b', level: 1 }] });
  });

  it('openStream params with an unknown literal end the stream with VALIDATION_FAILED', async () => {
    const { bk, nativeOpenStream } = connect(false);
    const watch = jest.fn(() => streamSource<number>(() => () => {}));
    bk.provide(Feed, { watch });

    nativeOpenStream({ ...envFor('watch', { kind: 'zzz' }, 'streamOpen'), streamId: 's-7' });
    await flush();

    expect(watch).not.toHaveBeenCalled();
    expect(mocks().streams.endFromJs).toHaveBeenCalledTimes(1);
    expect(mocks().streams.endFromJs.mock.calls[0]?.[0]).toBe('s-7');
    expect(mocks().streams.endFromJs.mock.calls[0]?.[1]).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
      member: 'watch',
      details: { path: 'kind' },
    });
  });

  it('openStream params with known values still open the provider stream (unchanged)', async () => {
    const { bk, nativeOpenStream } = connect(false);
    const watch = jest.fn(() => streamSource<number>(() => () => {}));
    bk.provide(Feed, { watch });

    nativeOpenStream({ ...envFor('watch', { kind: 'b' }, 'streamOpen'), streamId: 's-8' });
    await flush();

    expect(watch).toHaveBeenCalledWith({ kind: 'b' });
    expect(mocks().streams.endFromJs).not.toHaveBeenCalled();
  });

  it('a state write with an unknown enum value is not applied and does not throw', () => {
    const { bk, nativeStateWrite } = connect(false);
    bk.provide(Feed, {});
    const level = Feed.getState(bk).state.level;
    expect(level.get()).toBe(0);

    expect(() => nativeStateWrite(envFor('level', 9, 'stateWrite'))).not.toThrow();
    expect(level.get()).toBe(0);
    expect(diagnostics.getCounters().errors).toBe(1);

    nativeStateWrite(envFor('level', 1, 'stateWrite'));
    expect(level.get()).toBe(1);
  });

  it('a state write that decodes but fails validation is not applied and does not throw', () => {
    const { bk, nativeStateWrite } = connect(false);
    bk.provide(Feed, {});
    const count = Feed.getState(bk).state.count;

    expect(() => nativeStateWrite(envFor('count', 'many', 'stateWrite'))).not.toThrow();
    expect(count.get()).toBe(0);
  });
});
