// ---------------------------------------------------------------------------
// Old-host compatibility: this JS (shipped over OTA) against a native host that still
// carries the 0.3.0-alpha.5 engine. The fake native below follows what alpha.5 does,
// read from the tag `core-v0.3.0-alpha.5` (paths under packages/core/):
//
// - connect: android/.../core/Router.kt:151-206. epoch = epochCounter.incrementAndGet()
//   (a Kotlin Long, so Nitro hands JS a BigInt); returns {epoch, snapshot, nativeProvided}.
// - readiness deltas through onStateWrite: Router.kt:595-603,
//   {op:'provide'|'unprovide', contractId, scope, epoch, seq, member:'', correlationId:''}
//   with epoch and seq as Long (BigInt in JS); seq never resets across epochs (line 73).
// - stale-epoch guard: Router.kt:106/116-117 (invoke), 222/227-228 (openStream),
//   326-329 (stateWrite incl. provide/unprovide). Rejects only when epoch != 0 and
//   epoch < current, with BRIDGE_NOT_READY "Stale epoch: request epoch=X current=Y".
//   invokeSync, stateRead, stateObserve, emitFromJs and endFromJs are not checked.
// - stateRead: Router.kt:301-302, always {ok:true, value:{v: valueOrNull}}.
// - stateObserve: StateStore.kt:163-182 replays the current value inside observe() when
//   it is Available; provider loss sends {status:'gone'} with no v (StateStore.kt:219-236).
// - streams: binding close cancels consumer jobs with no terminal to JS (Router.kt:438,
//   BindingEntry.kt:59-60, StreamHub.kt:151-158 and 264-265). iOS: StreamHub.swift:184-185.
// iOS sends Int64 through an NSNumber seam, so JS may see numbers there; the BigInt
// (Android) form is the stricter one and is what this suite uses.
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

const NativeHost = defineContract('runtime.alpha5-compat.native-host.test', {
  methods: {
    greet: Async(t.object({ name: t.string() }), t.string()),
    nickname: Async(t.void(), t.nullable(t.object({ nick: t.string() }))),
    nicknameSync: Sync(t.nullable(t.string())),
    nameSync: Sync(t.string()),
  },
  streams: { ticks: Stream(t.number()) },
  state: { language: State(t.literals('ca', 'es'), 'ca') },
});
const JsProvided = defineContract('runtime.alpha5-compat.js-provided.test', {
  state: { count: State(t.number(), 0) },
});
const GLOBAL = { kind: 'global' } as const;

type StaleError = { ok: false; code: 'BRIDGE_NOT_READY'; message: string };

/** One alpha.5 native engine shared by every NitroBridgeTransport in this JS runtime. */
class Alpha5Native {
  epoch = BigInt(0);
  seq = BigInt(0);
  provided = true;
  store = new Map<string, unknown>();
  observers: Array<{ member: string; onChange: (m: AnyMapLike) => void }> = [];
  streamCallbacks: Array<{ onNext: (m: AnyMapLike) => void; onEnd: (m: AnyMapLike) => void }> = [];
  received: Array<{ call: string; epoch: unknown }> = [];
  stateWriteCallbacks: Array<(m: AnyMapLike) => void> = [];

  private stale(env: AnyMapLike): StaleError | null {
    const raw = env.epoch;
    const e = typeof raw === 'bigint' ? raw : BigInt(Math.trunc(Number(raw ?? 0)));
    if (e !== BigInt(0) && e < this.epoch) {
      return {
        ok: false,
        code: 'BRIDGE_NOT_READY',
        message: `Stale epoch: request epoch=${e} current=${this.epoch}`,
      };
    }
    return null;
  }

  install(): void {
    const { host, streams, state } = mocks();
    host.connectDispatcher.mockImplementation((...args: unknown[]) => {
      this.epoch += BigInt(1);
      this.stateWriteCallbacks.push(args[4] as (m: AnyMapLike) => void);
      return {
        epoch: this.epoch,
        snapshot: [],
        nativeProvided: this.provided ? [{ contractId: NativeHost.id, scope: GLOBAL }] : [],
      };
    });
    host.invoke.mockImplementation(async (env: unknown) => {
      const map = env as AnyMapLike;
      this.received.push({ call: 'invoke', epoch: map.epoch });
      const stale = this.stale(map);
      if (stale) return { ...stale, contractId: map.contractId, member: map.member };
      // The provider answers nil: iOS alpha.5 drops the nil value key (NSDict.toMap).
      if (map.member === 'nickname') return { ok: true };
      const payload = map.payload as { name: string };
      return { ok: true, value: `hola ${payload.name}` };
    });
    // Every Sync provider answers nil here, and iOS alpha.5 drops the value key.
    host.invokeSync.mockImplementation(() => ({ ok: true }));
    streams.open.mockImplementation((env: unknown, onNext: unknown, onEnd: unknown) => {
      const map = env as AnyMapLike;
      this.received.push({ call: 'openStream', epoch: map.epoch });
      const stale = this.stale(map);
      if (stale) {
        (onEnd as (m: AnyMapLike) => void)(stale);
        return '';
      }
      this.streamCallbacks.push({
        onNext: onNext as (m: AnyMapLike) => void,
        onEnd: onEnd as (m: AnyMapLike) => void,
      });
      return `s${this.streamCallbacks.length}`;
    });
    state.write.mockImplementation((env: unknown) => {
      const map = env as AnyMapLike;
      this.received.push({ call: `stateWrite:${String(map.op)}`, epoch: map.epoch });
      const stale = this.stale(map);
      if (stale) return { ...stale, contractId: map.contractId };
      return { ok: true };
    });
    state.read.mockImplementation((env: unknown) => {
      const member = (env as AnyMapLike).member as string;
      return { ok: true, value: { v: this.store.has(member) ? this.store.get(member) : null } };
    });
    state.observe.mockImplementation((env: unknown, onChange: unknown) => {
      const member = (env as AnyMapLike).member as string;
      const cb = onChange as (m: AnyMapLike) => void;
      this.observers.push({ member, onChange: cb });
      // Replay inside observe() when the value is Available (StateStore.kt:163-182).
      if (this.provided && this.store.has(member)) cb({ v: this.store.get(member) });
      return `o${this.observers.length}`;
    });
  }

  setState(member: string, value: unknown): void {
    this.store.set(member, value);
    for (const o of this.observers) if (o.member === member) o.onChange({ v: value });
  }

  /**
   * Native provider binding closes: readiness delta and {status:'gone'}, no stream
   * terminal. The engines send the gone first (StateStore.markUnprovided inside
   * Router.removeBinding, then the delta: Router.kt:498-508, Router.swift:798-808);
   * the default `delta-first` sends them the other way round.
   */
  closeBinding(order: 'gone-first' | 'delta-first' = 'delta-first'): void {
    this.provided = false;
    if (order === 'gone-first') this.gone();
    this.seq += BigInt(1);
    for (const cb of this.stateWriteCallbacks) {
      cb({
        op: 'unprovide',
        contractId: NativeHost.id,
        scope: GLOBAL,
        epoch: this.epoch,
        seq: this.seq,
        member: '',
        correlationId: '',
      });
    }
    if (order === 'delta-first') this.gone();
    // Router.kt:438 cancelAllStreamJobs(): consumers get nothing.
  }

  /** A gone with no readiness change (a Replacing transition). */
  gone(): void {
    for (const o of this.observers) o.onChange({ status: 'gone' });
  }
}

function connectJs(): BridgeKitJs {
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  return bk;
}

let native: Alpha5Native;
beforeEach(() => {
  const { host, streams, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(streams), ...Object.values(state)]) {
    fn.mockReset();
  }
  native = new Alpha5Native();
  native.install();
});

describe('alpha.5 host: (a) epoch and seq arrive as BigInt', () => {
  it('connect epoch as BigInt is used as a number on every outbound call', async () => {
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    await expect(host.greet({ name: 'Ana' })).resolves.toBe('hola Ana');
    expect(native.received).toEqual([{ call: 'invoke', epoch: 1 }]);
  });

  it('nativeProvided at connect and BigInt readiness deltas drive isProvided', () => {
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    expect(host.isProvided()).toBe(true);
    native.closeBinding();
    expect(host.isProvided()).toBe(false);
  });
});

describe('alpha.5 host: (b) streams get no terminal when the provider binding closes', () => {
  it('values are delivered; after binding close neither onComplete nor onError fires', () => {
    const bk = connectJs();
    const values: number[] = [];
    const onComplete = jest.fn();
    const onError = jest.fn();
    NativeHost.getState(bk)
      .ticks()
      .subscribe((v) => values.push(v), { onComplete, onError });

    native.streamCallbacks[0]?.onNext({ v: 1 });
    native.streamCallbacks[0]?.onNext({ v: 2 });
    native.closeBinding();

    expect(values).toEqual([1, 2]);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('alpha.5 host: (c) state read and observe', () => {
  it('stateObserve replay arrives inside observe() and an observed handle reads it', () => {
    native.store.set('language', 'es');
    const bk = connectJs();
    const handle = NativeHost.getState(bk).state.language;
    const seen: string[] = [];
    const unsub = handle.subscribe((v) => seen.push(v));
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('provided');
    expect(seen).toContain('es');
    unsub();
  });

  it.each([
    ['gone-first', 'observed'],
    ['delta-first', 'observed'],
    ['gone-first', 'unobserved'],
    ['delta-first', 'unobserved'],
  ] as const)('binding close (%s), %s handle: unprovided with the descriptor initial', (order, mode) => {
    native.store.set('language', 'es');
    const bk = connectJs();
    const handle = NativeHost.getState(bk).state.language;
    const seen: string[] = [];
    const unsub = mode === 'observed' ? handle.subscribe((v) => seen.push(v)) : () => {};
    expect(handle.get()).toBe('es');

    native.closeBinding(order);

    expect({ status: handle.status(), value: handle.get() }).toEqual({
      status: 'unprovided',
      value: 'ca',
    });
    if (mode === 'observed') expect(seen.at(-1)).toBe('ca');
    unsub();
  });

  it('{status:"gone"} with no readiness loss marks the observed value stale, value kept', () => {
    native.store.set('language', 'es');
    const bk = connectJs();
    const handle = NativeHost.getState(bk).state.language;
    const unsub = handle.subscribe(() => {});
    native.gone();
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('stale');
    unsub();
  });

  it('an unobserved read uses the wrapped {v} stateRead answer', () => {
    native.store.set('language', 'es');
    const bk = connectJs();
    const handle = NativeHost.getState(bk).state.language;
    expect(handle.get()).toBe('es');
    expect(handle.status()).toBe('provided');
  });
});

describe('alpha.5 host: (e) iOS drops a nil result value', () => {
  it('a Sync nullable result answered with no value returns null', () => {
    expect(NativeHost.getState(connectJs()).nicknameSync()).toBeNull();
  });

  it('an Async nullable result answered with no value resolves null', async () => {
    await expect(NativeHost.getState(connectJs()).nickname()).resolves.toBeNull();
  });

  it('a Sync non-nullable result answered with no value still throws INCOMPATIBLE_CONTRACT', () => {
    const host = NativeHost.getState(connectJs());
    expect(() => host.nameSync()).toThrow(
      expect.objectContaining({ code: 'INCOMPATIBLE_CONTRACT' }),
    );
  });
});

describe('alpha.5 host: (d) stale-epoch guard', () => {
  it('one BridgeKitJs connected once never sends an epoch lower than the native one', async () => {
    const bk = connectJs();
    const host = NativeHost.getState(bk);
    await host.greet({ name: 'a' });
    host.ticks().subscribe(() => {});
    const binding = bk.provide(JsProvided, {});
    binding.setState('count', 2);
    binding.close('final');

    expect(native.received.length).toBeGreaterThan(0);
    for (const r of native.received) {
      expect(typeof r.epoch).toBe('number');
      expect(BigInt(r.epoch as number) >= native.epoch).toBe(true);
    }
  });

  it('reconnecting the same instance keeps it current', async () => {
    const bk = connectJs();
    bk.connect();
    expect(native.epoch).toBe(BigInt(2));
    await expect(NativeHost.getState(bk).greet({ name: 'b' })).resolves.toBe('hola b');
  });

  it('two connect() calls from two instances in one JS runtime: the older one is rejected', async () => {
    // Before this JS, the transport read the BigInt epoch as 0 and alpha.5 never rejected
    // epoch 0, so the older instance kept working. Now it sends its real epoch (1) after
    // native moved to 2, and alpha.5 answers BRIDGE_NOT_READY "Stale epoch" on invoke,
    // openStream and stateWrite. invokeSync, stateRead and stateObserve are not checked.
    const older = connectJs();
    const newer = connectJs();

    await expect(NativeHost.getState(newer).greet({ name: 'n' })).resolves.toBe('hola n');
    await expect(NativeHost.getState(older).greet({ name: 'o' })).rejects.toMatchObject({
      code: 'BRIDGE_NOT_READY',
    });

    const onError = jest.fn();
    NativeHost.getState(older)
      .ticks()
      .subscribe(() => {}, { onError });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'BRIDGE_NOT_READY' }));

    const writesBefore = native.received.length;
    older.provide(JsProvided, {});
    const rejected = native.received.slice(writesBefore);
    expect(rejected.length).toBeGreaterThan(0);
    for (const r of rejected) expect(r.epoch).toBe(1);
  });
});
