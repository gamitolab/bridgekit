// ---------------------------------------------------------------------------
// A nil the iOS provider returns at the top level of a map never reaches JS: the Nitro
// layer drops top-level nil keys (ios/nitro/NSDict.swift `toMap`), so {ok:true, value:nil}
// arrives as {ok:true} and {v:nil} arrives as {}. Hosts already shipped keep sending that
// shape, so the JS side reads a missing value as null wherever the schema admits a bare
// null, and keeps failing where it cannot be null or absent.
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
import { Async, State, Stream, Sync } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
type AnyMapLike = Record<string, unknown>;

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

/** NSDict.toMap: a top-level nil (null) drops the key; nested values are kept. */
function iosToMap(map: AnyMapLike): AnyMapLike {
  const out: AnyMapLike = {};
  for (const [key, value] of Object.entries(map)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

const Profile = t.object({ name: t.string() });
const Host = defineContract('runtime.dropped-nil.native.test', {
  methods: {
    nickSync: Sync(t.nullable(t.string())),
    profile: Async(t.void(), t.nullable(Profile)),
    extra: Async(t.void(), t.json()),
    note: Async(t.void(), t.optional(t.nullable(t.string()))),
    hint: Async(t.void(), t.optional(t.string())),
    nameSync: Sync(t.string()),
    load: Async(t.void(), Profile),
  },
  streams: {
    readings: Stream(t.nullable(t.number())),
    blobs: Stream(t.json()),
    ticks: Stream(t.number()),
    pings: Stream(t.void()),
    maybe: Stream(t.optional(t.number())),
  },
  state: {
    nick: State(t.nullable(t.string()), 'initial'),
    count: State(t.number(), 0),
  },
});
const GLOBAL = { kind: 'global' } as const;
const NO_VALUE = `[bridgekit] provider returned no value for member`;

let observers: Array<{ member: string; onChange: (m: AnyMapLike) => void }> = [];
let streamCallbacks: Array<{ onNext: (m: AnyMapLike) => void; onEnd: (m: AnyMapLike) => void }> =
  [];
let snapshot: AnyMapLike[] = [];

function connect(): BridgeKitJs {
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  return bk;
}

beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
  observers = [];
  streamCallbacks = [];
  snapshot = [];
  host.connectDispatcher.mockImplementation(() => ({
    epoch: 1,
    snapshot,
    nativeProvided: [{ contractId: Host.id, scope: GLOBAL }],
  }));
  // The provider returns nil for every member: the envelope loses its value key.
  host.invoke.mockImplementation(async () => iosToMap({ ok: true, value: null }));
  host.invokeSync.mockImplementation(() => iosToMap({ ok: true, value: null }));
  streams.open.mockImplementation((_env: unknown, onNext: unknown, onEnd: unknown) => {
    streamCallbacks.push({
      onNext: onNext as (m: AnyMapLike) => void,
      onEnd: onEnd as (m: AnyMapLike) => void,
    });
    return `s${streamCallbacks.length}`;
  });
  state.read.mockImplementation(() => ({ ok: true, value: iosToMap({ v: null }) }));
  state.observe.mockImplementation((env: unknown, onChange: unknown) => {
    observers.push({
      member: (env as AnyMapLike).member as string,
      onChange: onChange as (m: AnyMapLike) => void,
    });
    return `o${observers.length}`;
  });
  state.write.mockReturnValue({ ok: true });
});

function push(member: string, map: AnyMapLike): void {
  for (const o of observers) if (o.member === member) o.onChange(map);
}

describe('method result dropped by the iOS seam', () => {
  it('Sync nullable string returns null', () => {
    expect(Host.getState(connect()).nickSync()).toBeNull();
  });

  it('Async nullable object resolves null', async () => {
    await expect(Host.getState(connect()).profile()).resolves.toBeNull();
  });

  it('Async json resolves null', async () => {
    await expect(Host.getState(connect()).extra()).resolves.toBeNull();
  });

  it('Async optional(nullable(string)) resolves null', async () => {
    await expect(Host.getState(connect()).note()).resolves.toBeNull();
  });

  it('Async optional(string) still resolves undefined (absent, not null)', async () => {
    await expect(Host.getState(connect()).hint()).resolves.toBeUndefined();
  });

  it('Sync non-nullable result with no value still throws INCOMPATIBLE_CONTRACT', () => {
    const bk = connect();
    expect(() => Host.getState(bk).nameSync()).toThrow(
      expect.objectContaining({
        code: 'INCOMPATIBLE_CONTRACT',
        message: expect.stringContaining(`${NO_VALUE} 'nameSync'`),
      }),
    );
  });

  it('Async non-nullable result with no value still rejects INCOMPATIBLE_CONTRACT', async () => {
    await expect(Host.getState(connect()).load()).rejects.toMatchObject({
      code: 'INCOMPATIBLE_CONTRACT',
      message: expect.stringContaining(`${NO_VALUE} 'load'`),
    });
  });

  it('an explicit null value still decodes as null (new hosts)', async () => {
    mocks().host.invoke.mockImplementation(async () => ({ ok: true, value: null }));
    await expect(Host.getState(connect()).profile()).resolves.toBeNull();
  });
});

describe('stream value dropped by the iOS seam', () => {
  it('a nullable stream delivers null for {}', () => {
    const values: unknown[] = [];
    const onError = jest.fn();
    Host.getState(connect())
      .readings()
      .subscribe((v) => values.push(v), { onError });
    streamCallbacks[0]?.onNext({ v: 1 });
    streamCallbacks[0]?.onNext(iosToMap({ v: null }));
    streamCallbacks[0]?.onNext({ v: 2 });
    expect(values).toEqual([1, null, 2]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a json stream delivers null for {}', () => {
    const values: unknown[] = [];
    Host.getState(connect())
      .blobs()
      .subscribe((v) => values.push(v));
    streamCallbacks[0]?.onNext(iosToMap({ v: null }));
    expect(values).toEqual([null]);
  });

  it('a non-nullable stream ends with VALIDATION_FAILED for {} and closes the native stream', () => {
    const values: unknown[] = [];
    const onError = jest.fn();
    Host.getState(connect())
      .ticks()
      .subscribe((v) => values.push(v), { onError });
    streamCallbacks[0]?.onNext({ v: 1 });
    streamCallbacks[0]?.onNext({});
    streamCallbacks[0]?.onNext({ v: 2 });

    expect(values).toEqual([1]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'VALIDATION_FAILED', contractId: Host.id, member: 'ticks' }),
    );
    expect(mocks().streams.close).toHaveBeenCalledWith('s1');
  });

  it.each([
    ['pings', 'void'],
    ['maybe', 'optional(number)'],
  ] as const)('a %s stream (%s) delivers undefined for {} and stays open', (member) => {
    const values: unknown[] = [];
    const onError = jest.fn();
    const onComplete = jest.fn();
    Host.getState(connect())
      [member]()
      .subscribe((v: unknown) => values.push(v), { onError, onComplete });
    streamCallbacks[0]?.onNext({});
    streamCallbacks[0]?.onNext({});
    expect(values).toEqual([undefined, undefined]);
    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(mocks().streams.close).not.toHaveBeenCalled();
  });
});

describe('state value dropped by the iOS seam', () => {
  it('an observed nullable state reads null for {}, and {status:"gone"} still marks it stale', () => {
    const handle = Host.getState(connect()).state.nick;
    const seen: unknown[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));
    push('nick', { v: 'ana' });
    expect(handle.get()).toBe('ana');

    push('nick', iosToMap({ v: null }));
    expect({ value: handle.get(), status: handle.status() }).toEqual({
      value: null,
      status: 'provided',
    });
    expect(seen.at(-1)).toBeNull();

    push('nick', { status: 'gone' });
    expect({ value: handle.get(), status: handle.status() }).toEqual({
      value: null,
      status: 'stale',
    });
    unsub();
  });

  it('an unobserved nullable state reads null from a stateRead answer without v', () => {
    const handle = Host.getState(connect()).state.nick;
    expect(handle.get()).toBeNull();
    expect(handle.status()).toBe('provided');
  });

  it('a connect snapshot entry without v hydrates a nullable state as null', () => {
    snapshot = [{ contractId: Host.id, key: 'nick', scope: GLOBAL }];
    const bk = connect();
    mocks().state.read.mockImplementation(() => {
      throw new Error('snapshot value must be used, not a read');
    });
    const handle = Host.getState(bk).state.nick;
    expect(handle.get()).toBeNull();
  });

  it('a non-nullable state receiving {} is a decode error that keeps the value, not a gone', () => {
    const bk = connect();
    const handle = Host.getState(bk).state.count;
    const unsub = handle.subscribe(() => {});
    push('count', { v: 3 });
    const errorsBefore = bk.dump().counters.errors;
    push('count', {});
    expect({ value: handle.get(), status: handle.status() }).toEqual({
      value: 3,
      status: 'provided',
    });
    expect(bk.dump().counters.errors).toBe(errorsBefore + 1);
    unsub();
  });
});
