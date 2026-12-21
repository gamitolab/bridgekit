// ---------------------------------------------------------------------------
// LoopbackTransport — in-memory BridgeTransport that stands in for the native host.
// Enables full JS-provides + JS-consumes testing without any native layer.
//
// Device fidelity (what NitroBridgeTransport + the native Router do):
// - Every envelope, result and value crosses a Nitro AnyMap (see crossWire): fresh
//   copies, never references; Date/Map/Set arrive as {}, typed arrays as index-keyed
//   objects; undefined, functions, ArrayBuffers and out-of-int64 BigInts make the call
//   fail. Stream and state values travel wrapped {v}.
// - connect returns native-held state (`snapshot`) and native providers
//   (`nativeProvided`) registered with provideNative(), like Router.connectDispatcher.
// - A native provider's `memberHashes` (raw, as the host sends it) travels inside its
//   `nativeProvided` entry and its `provide` readiness delta, and is read with the same
//   rules as NitroBridgeTransport (parseMemberHashes): `{}` or malformed = no member info.
// - invokeSync reaches native Sync implementations only (Router.invokeSync resolves
//   native bindings; it never calls a JS provider): CONTRACT_NOT_PROVIDED otherwise.
// - A JS provider's state lives in the native store: stateRead answers the stored
//   value, the last known value after the provider left, or null.
// ---------------------------------------------------------------------------

import type { BridgeScope, CallEnvelope, ResultEnvelope } from '../contract/protocol';
import { nextCorrelationId } from './correlationId';
import { toEnvelopeNumber } from './envelopeNumbers';
import { serializeScope } from './registry';
import {
  type BridgeTransport,
  type ConnectResult,
  type JsDispatcher,
  type NativeProvidedEntry,
  parseMemberHashes,
  type ReadinessEnvelope,
  type StateSnapshotEntry,
} from './transport';
import { wireScope } from './wireScope';

// ---- Nitro AnyMap wire ------------------------------------------------------

const INT64_MIN = -(BigInt(2) ** BigInt(63));
const INT64_MAX = BigInt(2) ** BigInt(63) - BigInt(1);

function describe(value: unknown): string {
  try {
    return typeof value === 'bigint' ? `${value}n` : String(value);
  } catch {
    return typeof value;
  }
}

/**
 * One value through Nitro's AnyValue (JSIConverter+AnyMap.hpp: variant<null, bool,
 * double, int64, string, AnyArray, AnyObject>), JS -> C++ -> JS. Returns a fresh value
 * or throws like the JSI converter.
 * - Arrays: element by element (a hole is undefined: throws).
 * - Objects that are not arrays, ArrayBuffers or functions are "plain": copied through
 *   their enumerable string keys (JSI getPropertyNames). A Date, Map or Set has none
 *   and arrives as {}; a Uint8Array arrives as {"0": .., "1": ..}.
 */
export function crossWire(value: unknown): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return value;
    case 'bigint':
      if (value < INT64_MIN || value > INT64_MAX) break;
      return value;
    case 'object': {
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (let i = 0; i < value.length; i++) out.push(crossWire(value[i]));
        return out;
      }
      if (value instanceof ArrayBuffer) break;
      const out: Record<string, unknown> = {};
      for (const key in value as Record<string, unknown>) {
        Object.defineProperty(out, key, {
          value: crossWire((value as Record<string, unknown>)[key]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    default:
      break;
  }
  throw new TypeError(
    `[bridgekit] Cannot convert "${describe(value)}" to any type in variant<null, bool, double, int64, string, AnyArray, AnyObject>!`,
  );
}

// Same shapes as NitroBridgeTransport (envelopeToMap / mapToEnvelope / resultToMap /
// mapToResult), so the loopback carries exactly what crosses on device.

function envelopeToWire(env: CallEnvelope): Record<string, unknown> {
  const map: Record<string, unknown> = {
    op: env.op,
    contractId: env.contractId,
    member: env.member,
    correlationId: env.correlationId,
    epoch: env.epoch,
    scope: wireScope(env.scope) as unknown,
  };
  if (env.payload !== undefined) map.payload = env.payload;
  if (env.contractHash !== undefined) map.contractHash = env.contractHash;
  if (env.latestOnly !== undefined) map.latestOnly = env.latestOnly;
  if (env.sticky !== undefined) map.sticky = env.sticky;
  if (env.seq !== undefined) map.seq = env.seq;
  return crossWire(map) as Record<string, unknown>;
}

function wireToEnvelope(map: Record<string, unknown>): CallEnvelope {
  return {
    op: map.op as CallEnvelope['op'],
    contractId: map.contractId as string,
    member: map.member as string,
    scope: map.scope as BridgeScope,
    payload: map.payload,
    correlationId: (map.correlationId as string | undefined) ?? '',
    epoch: toEnvelopeNumber(map.epoch) ?? 0,
    contractHash: map.contractHash as string | undefined,
    latestOnly: map.latestOnly as boolean | undefined,
    sticky: map.sticky as boolean | undefined,
    seq: toEnvelopeNumber(map.seq),
  };
}

/** A CallEnvelope after one crossing (JS -> native or native -> JS). */
function crossEnvelope(env: CallEnvelope): CallEnvelope {
  return wireToEnvelope(envelopeToWire(env));
}

/** A ResultEnvelope after one crossing. Throws like JSI when a value cannot cross. */
function crossResult(res: ResultEnvelope): ResultEnvelope {
  const map: Record<string, unknown> = res.ok ? { ok: true } : { ok: false };
  if (res.ok) {
    if (res.value !== undefined) map.value = res.value;
  } else {
    map.code = res.code;
    map.message = res.message;
    if (res.contractId !== undefined) map.contractId = res.contractId;
    if (res.member !== undefined) map.member = res.member;
    if (res.scope !== undefined) map.scope = wireScope(res.scope);
    if (res.details !== undefined) map.details = res.details;
  }
  const out = crossWire(map) as Record<string, unknown>;
  if (out.ok === true) return { ok: true, value: out.value };
  return {
    ok: false,
    code: (out.code as Extract<ResultEnvelope, { ok: false }>['code']) ?? 'PROVIDER_ERROR',
    message: (out.message as string | undefined) ?? '[bridgekit] unknown error from native',
    contractId: out.contractId as string | undefined,
    member: out.member as string | undefined,
    scope: out.scope as BridgeScope | undefined,
    details: out.details,
  };
}

function threw(op: string, env: CallEnvelope, err: unknown): ResultEnvelope {
  return {
    ok: false,
    code: 'PROVIDER_ERROR',
    message: `[bridgekit] PROVIDER_ERROR (${op} threw): ${String(err)}`,
    contractId: env.contractId,
    member: env.member,
    scope: env.scope,
  };
}

function notReady(what: string): ResultEnvelope {
  return {
    ok: false,
    code: 'BRIDGE_NOT_READY',
    message: `[bridgekit] BRIDGE_NOT_READY: no dispatcher connected (${what})`,
  };
}

function candidateScopes(scope: BridgeScope): BridgeScope[] {
  if (scope.kind === 'instance') {
    return [scope, { kind: 'feature', feature: scope.feature }, { kind: 'global' }];
  }
  if (scope.kind === 'feature') return [scope, { kind: 'global' }];
  return [{ kind: 'global' }];
}

// ---- native provider seeds ---------------------------------------------------

/** A native implementation sees and returns wire values (what the codec encodes). */
export type LoopbackNativeMethod = (payload: unknown) => unknown;

export interface LoopbackNativeProviderOptions {
  scope?: BridgeScope;
  /** Native-held state, by state key, as wire values. */
  state?: Record<string, unknown>;
  /** Native method implementations (Sync and Async members), by member name. */
  methods?: Record<string, LoopbackNativeMethod>;
  /**
   * The raw `memberHashes` map the host declares (keys `methods.x`, `streams.x`,
   * `state.x`, as `memberHashes(descriptor)` produces), sent in the connect
   * `nativeProvided` entry and in the `provide` readiness delta. Omitted: the field is
   * absent on the wire (an older host). It crosses the wire like any value, so a value
   * JSI cannot carry (undefined, a function) throws here.
   */
  memberHashes?: unknown;
}

interface NativeProvider {
  contractId: string;
  scope: BridgeScope;
  methods: Record<string, LoopbackNativeMethod>;
  /** Already crossed once; absent when the host sends no member info. */
  memberHashes?: unknown;
}

// ---- stream/obs state -------------------------------------------------------

interface StreamEntry {
  onNext: (value: unknown) => void;
  onEnd: (end: ResultEnvelope) => void;
  epoch: number;
}

interface ObsEntry {
  onChange: (value: unknown) => void;
  storeKey: string;
}

// ---- LoopbackTransport -----------------------------------------------------

export class LoopbackTransport implements BridgeTransport {
  private _dispatcher: JsDispatcher | null = null;
  private _epoch = 0;
  private _openStreams = new Map<string, StreamEntry>();
  private _obsEntries = new Map<string, ObsEntry>();
  private _streamCounter = 0;
  private _obsCounter = 0;
  private _readinessSeq = 0;
  private readonly _nativeProviders = new Map<string, NativeProvider>();
  // Native state store: current value per (contract, scope, key); absent when gone.
  private readonly _stateStore = new Map<string, unknown>();
  // Last value ever stored per key; survives the provider going away (native lastKnown).
  private readonly _lastKnown = new Map<string, unknown>();

  private _storeKey(contractId: string, scope: BridgeScope, key: string): string {
    return `${contractId}|${serializeScope(scope)}|${key}`;
  }

  private _providerKey(contractId: string, scope: BridgeScope): string {
    return `${contractId}|${serializeScope(scope)}`;
  }

  // ---- connect -------------------------------------------------------------

  connect(dispatcher: JsDispatcher): ConnectResult {
    this._dispatcher = dispatcher;
    this._epoch++;
    // Router.connectDispatcher: state of live native bindings + native providers.
    const snapshot: Array<Record<string, unknown>> = [];
    const nativeProvided: Array<Record<string, unknown>> = [];
    for (const provider of this._nativeProviders.values()) {
      const entry: Record<string, unknown> = {
        contractId: provider.contractId,
        scope: provider.scope,
      };
      if (provider.memberHashes !== undefined) entry.memberHashes = provider.memberHashes;
      nativeProvided.push(entry);
      const prefix = `${this._providerKey(provider.contractId, provider.scope)}|`;
      for (const [storeKey, v] of this._stateStore) {
        if (!storeKey.startsWith(prefix)) continue;
        snapshot.push({
          contractId: provider.contractId,
          key: storeKey.slice(prefix.length),
          scope: provider.scope,
          v,
        });
      }
    }
    const wire = crossWire({ epoch: this._epoch, snapshot, nativeProvided }) as {
      snapshot: Array<Record<string, unknown>>;
      nativeProvided: Array<Record<string, unknown>>;
    };
    return {
      epoch: this._epoch,
      snapshot: wire.snapshot.map(
        (e): StateSnapshotEntry => ({
          contractId: e.contractId as string,
          key: e.key as string,
          scope: e.scope as BridgeScope,
          value: e.v,
        }),
      ),
      nativeProvided: wire.nativeProvided.map((e): NativeProvidedEntry => {
        const parsed: NativeProvidedEntry = {
          contractId: e.contractId as string,
          scope: e.scope as BridgeScope,
        };
        const memberHashes = parseMemberHashes(e.memberHashes);
        if (memberHashes !== undefined) parsed.memberHashes = memberHashes;
        return parsed;
      }),
    };
  }

  get currentEpoch(): number {
    return this._epoch;
  }

  // ---- native providers (test seam) -----------------------------------------

  /**
   * Register a native provider, the way a native host binds a contract. Before connect it
   * is returned by connect (nativeProvided + its state in the snapshot); after connect its
   * state is pushed to observers and a `provide` readiness delta reaches JS.
   */
  provideNative(contractId: string, opts: LoopbackNativeProviderOptions = {}): void {
    const scope: BridgeScope = opts.scope ?? { kind: 'global' };
    const provider: NativeProvider = {
      contractId,
      scope,
      methods: Object.assign(
        Object.create(null) as Record<string, LoopbackNativeMethod>,
        opts.methods ?? {},
      ),
    };
    if (opts.memberHashes !== undefined) provider.memberHashes = crossWire(opts.memberHashes);
    this._nativeProviders.set(this._providerKey(contractId, scope), provider);
    for (const [key, value] of Object.entries(opts.state ?? {})) {
      this._writeNative(contractId, scope, key, value);
    }
    this._sendReadiness('provide', contractId, scope, provider.memberHashes);
  }

  /** A native provider writes its state (stored, then pushed to observers). */
  setNativeState(
    contractId: string,
    key: string,
    value: unknown,
    scope: BridgeScope = { kind: 'global' },
  ): void {
    this._writeNative(contractId, scope, key, value);
  }

  /**
   * The native provider goes away (StateStore.markUnprovided): its state is gone (last
   * known kept for stateRead), observers get a gone signal, JS gets an `unprovide` delta.
   */
  unprovideNative(contractId: string, scope: BridgeScope = { kind: 'global' }): void {
    this._nativeProviders.delete(this._providerKey(contractId, scope));
    this._markGone(contractId, scope);
    this._sendReadiness('unprovide', contractId, scope);
  }

  private _sendReadiness(
    op: 'provide' | 'unprovide',
    contractId: string,
    scope: BridgeScope,
    memberHashes?: unknown,
  ) {
    const dispatcher = this._dispatcher;
    if (!dispatcher) return;
    this._readinessSeq += 1;
    const map = envelopeToWire({
      op,
      contractId,
      member: '',
      scope,
      correlationId: '',
      epoch: this._epoch,
      seq: this._readinessSeq,
    });
    // Only a provide declares members (Router sends none on unprovide).
    if (op === 'provide' && memberHashes !== undefined) map.memberHashes = crossWire(memberHashes);
    const env: ReadinessEnvelope = wireToEnvelope(map);
    const parsed = parseMemberHashes(map.memberHashes);
    if (parsed !== undefined) env.memberHashes = parsed;
    dispatcher.onStateWrite(env);
  }

  private _writeNative(contractId: string, scope: BridgeScope, key: string, value: unknown) {
    const wired = crossWire(value);
    const storeKey = this._storeKey(contractId, scope, key);
    this._stateStore.set(storeKey, wired);
    this._lastKnown.set(storeKey, wired);
    this._notify(storeKey, { v: wired });
  }

  private _markGone(contractId: string, scope: BridgeScope): void {
    const prefix = `${this._providerKey(contractId, scope)}|`;
    for (const storeKey of Array.from(this._stateStore.keys())) {
      if (!storeKey.startsWith(prefix)) continue;
      this._stateStore.delete(storeKey);
      this._notify(storeKey, { status: 'gone' });
    }
  }

  /** Deliver a native observer map (`{v}` or a gone map without v); observers read map.v. */
  private _notify(storeKey: string, map: Record<string, unknown>): void {
    for (const entry of Array.from(this._obsEntries.values())) {
      if (entry.storeKey !== storeKey) continue;
      const delivered = crossWire(map) as { v?: unknown };
      entry.onChange(delivered.v);
    }
  }

  private _nativeProviderFor(contractId: string, scope: BridgeScope): NativeProvider | undefined {
    for (const candidate of candidateScopes(scope)) {
      const provider = this._nativeProviders.get(this._providerKey(contractId, candidate));
      if (provider) return provider;
    }
    return undefined;
  }

  // ---- invoke --------------------------------------------------------------

  async invoke(env: CallEnvelope): Promise<ResultEnvelope> {
    const dispatcher = this._dispatcher;
    if (!dispatcher) return notReady('invoke');
    let wired: CallEnvelope;
    try {
      wired = crossEnvelope({ ...env, epoch: this._epoch });
    } catch (err) {
      return threw('invoke', env, err);
    }
    const native = this._nativeProviderFor(wired.contractId, wired.scope);
    let result: ResultEnvelope;
    if (native) {
      result = await this._callNative(native, wired, true);
    } else {
      result = await dispatcher.onInvoke(wired);
    }
    try {
      return crossResult(result);
    } catch (err) {
      return threw('invoke', env, err);
    }
  }

  // ---- invokeSync ----------------------------------------------------------

  invokeSync(env: CallEnvelope): ResultEnvelope {
    if (!this._dispatcher) return notReady('invokeSync');
    let wired: CallEnvelope;
    try {
      wired = crossEnvelope({ ...env, epoch: this._epoch });
    } catch (err) {
      return threw('invokeSync', env, err);
    }
    const native = this._nativeProviderFor(wired.contractId, wired.scope);
    if (!native) {
      return {
        ok: false,
        code: 'CONTRACT_NOT_PROVIDED',
        message: `[bridgekit] CONTRACT_NOT_PROVIDED: Contract '${wired.contractId}' not provided in scope ${serializeScope(wired.scope)}`,
        contractId: wired.contractId,
        member: wired.member,
        scope: wired.scope,
      };
    }
    const result = this._callNative(native, wired, false) as ResultEnvelope;
    try {
      return crossResult(result);
    } catch (err) {
      return threw('invokeSync', env, err);
    }
  }

  private _callNative(
    native: NativeProvider,
    env: CallEnvelope,
    async: boolean,
  ): ResultEnvelope | Promise<ResultEnvelope> {
    const fail = (code: 'METHOD_NOT_FOUND' | 'PROVIDER_ERROR', message: string) =>
      ({
        ok: false,
        code,
        message: `[bridgekit] ${code}: ${message}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      }) as ResultEnvelope;
    const impl = native.methods[env.member]; // null-prototype record: own members only
    if (typeof impl !== 'function') {
      return fail('METHOD_NOT_FOUND', `No method '${env.member}' in contract '${env.contractId}'`);
    }
    const ok = (value: unknown): ResultEnvelope =>
      value === undefined ? { ok: true } : { ok: true, value };
    const error = (err: unknown) => fail('PROVIDER_ERROR', `call failed: ${String(err)}`);
    let raw: unknown;
    try {
      raw = impl(env.payload);
    } catch (err) {
      return error(err);
    }
    if (!async) return ok(raw);
    return Promise.resolve(raw).then(ok, error);
  }

  // ---- openStream ----------------------------------------------------------

  openStream(
    env: CallEnvelope,
    onNext: (value: unknown) => void,
    onEnd: (end: ResultEnvelope) => void,
  ): string {
    // Like Nitro, an envelope that cannot cross throws out of openStream.
    const wired = crossEnvelope({ ...env, epoch: this._epoch });
    const streamId = `stream-${++this._streamCounter}-${nextCorrelationId()}`;
    this._openStreams.set(streamId, { onNext, onEnd, epoch: this._epoch });

    const dispatcher = this._dispatcher;
    if (!dispatcher) {
      this._openStreams.delete(streamId);
      onEnd(notReady('openStream'));
      return streamId;
    }

    dispatcher.onStreamOpen(wired, streamId);
    return streamId;
  }

  // ---- closeStream ---------------------------------------------------------

  closeStream(streamId: string): void {
    const entry = this._openStreams.get(streamId);
    if (!entry) return;
    this._openStreams.delete(streamId);
    this._dispatcher?.onStreamClose(streamId, 'consumer-close');
  }

  // ---- emitFromJs (JS producer → consumer) ---------------------------------

  emitFromJs(streamId: string, value: unknown): void {
    // Nitro wraps { v } before crossing; a value that cannot cross throws here.
    const wired = crossWire({ v: value }) as { v?: unknown };
    const entry = this._openStreams.get(streamId);
    if (!entry) return; // logged no-op
    if (entry.epoch !== this._epoch) return;
    entry.onNext(wired.v);
  }

  // ---- endFromJs -----------------------------------------------------------

  endFromJs(streamId: string, end: ResultEnvelope): void {
    const wired = crossResult(end);
    const entry = this._openStreams.get(streamId);
    if (!entry) return;
    this._openStreams.delete(streamId);
    entry.onEnd(wired);
  }

  // ---- stateRead -----------------------------------------------------------

  stateRead(env: CallEnvelope): ResultEnvelope {
    // Native stateRead (Router.kt stateRead -> okEnv(mapOf("v" to value.valueOrNull()));
    // Router.swift the same): always ok; the stored value; the last known value after the
    // provider went away; null when nothing was ever stored. Never CONTRACT_NOT_PROVIDED.
    // BRIDGE_NOT_READY before connect stands in for native's not-ready delegate.
    // Unwrapped like NitroBridgeTransport.stateRead.
    if (!this._dispatcher) return notReady('stateRead');
    let wired: CallEnvelope;
    try {
      wired = crossEnvelope({ ...env, epoch: this._epoch });
    } catch (err) {
      return threw('stateRead', env, err);
    }
    const key = this._storeKey(wired.contractId, wired.scope, wired.member);
    const current = this._stateStore.has(key)
      ? this._stateStore.get(key)
      : this._lastKnown.get(key);
    const out = crossWire({ v: current === undefined ? null : current }) as { v?: unknown };
    return { ok: true, value: out.v === undefined ? null : out.v };
  }

  // ---- stateObserve --------------------------------------------------------

  stateObserve(env: CallEnvelope, onChange: (value: unknown) => void): string {
    const wired = crossEnvelope({ ...env, epoch: this._epoch });
    const obsId = `obs-${++this._obsCounter}`;
    const storeKey = this._storeKey(wired.contractId, wired.scope, wired.member);
    this._obsEntries.set(obsId, { onChange, storeKey });
    // Replay-latest: only a value currently held (StateStore.observe replays Available).
    if (this._stateStore.has(storeKey)) {
      const delivered = crossWire({ v: this._stateStore.get(storeKey) }) as { v?: unknown };
      onChange(delivered.v);
    }
    return obsId;
  }

  // ---- stateUnobserve ------------------------------------------------------

  stateUnobserve(obsId: string): void {
    this._obsEntries.delete(obsId);
  }

  // ---- stateWrite ----------------------------------------------------------

  /**
   * JS -> native state write (Router.stateWrite). `provide`/`unprovide` are readiness
   * announcements; otherwise the payload is `{v}` and v (null when absent) is stored and
   * pushed to native observers. A payload that cannot cross fails like Nitro.
   */
  stateWrite(env: CallEnvelope): ResultEnvelope {
    let wired: CallEnvelope;
    try {
      wired = crossEnvelope({ ...env, epoch: this._epoch });
    } catch (err) {
      return threw('stateWrite', env, err);
    }
    if (wired.op === 'provide') return { ok: true };
    if (wired.op === 'unprovide') {
      // Native marks the JS contract's state Replacing (gone, last known kept).
      this._markGone(wired.contractId, wired.scope);
      return { ok: true };
    }
    const payload = wired.payload;
    const value =
      payload !== null && typeof payload === 'object' && 'v' in payload
        ? (payload as { v: unknown }).v
        : null;
    const storeKey = this._storeKey(wired.contractId, wired.scope, wired.member);
    this._stateStore.set(storeKey, value);
    this._lastKnown.set(storeKey, value);
    this._notify(storeKey, { v: value });
    return { ok: true };
  }

  /**
   * Test helper: native-side state write for (contract, scope, key). `undefined` is the
   * gone signal (state removed, last known kept); any other value crosses the wire.
   */
  notifyStateChange(contractId: string, scope: BridgeScope, key: string, value: unknown): void {
    const storeKey = this._storeKey(contractId, scope, key);
    if (value === undefined) {
      this._stateStore.delete(storeKey);
      this._notify(storeKey, { status: 'gone' });
      return;
    }
    this._writeNative(contractId, scope, key, value);
  }

  // ---- BridgeTransport.pushProviderState -------------------------------------

  /** Like NitroBridgeTransport: a stateWrite with the value wrapped { v }. */
  pushProviderState(contractId: string, scope: BridgeScope, key: string, value: unknown): void {
    this.stateWrite({
      op: 'stateWrite',
      contractId,
      member: key,
      scope,
      payload: { v: value },
      correlationId: '',
      epoch: this._epoch,
    });
  }

  // ---- BridgeTransport.announceProvided / announceUnprovided ----------------

  /** Like NitroBridgeTransport: {op:'provide'} through stateWrite. */
  announceProvided(contractId: string, scope: BridgeScope): void {
    this.stateWrite({
      op: 'provide',
      contractId,
      member: '',
      scope,
      correlationId: '',
      epoch: this._epoch,
    });
  }

  /** Like NitroBridgeTransport: {op:'unprovide'} through stateWrite. */
  announceUnprovided(contractId: string, scope: BridgeScope): void {
    this.stateWrite({
      op: 'unprovide',
      contractId,
      member: '',
      scope,
      correlationId: '',
      epoch: this._epoch,
    });
  }

  // ---- simulateReconnect ---------------------------------------------------

  /**
   * Simulates a JS runtime restart: bumps epoch, drops all open streams
   * with BRIDGE_NOT_READY ends. Used in tests.
   */
  simulateReconnect(): void {
    const oldEpoch = this._epoch;
    this._epoch++;

    // Drop all streams from previous epoch
    for (const [streamId, entry] of this._openStreams) {
      if (entry.epoch === oldEpoch) {
        this._openStreams.delete(streamId);
        entry.onEnd({
          ok: false,
          code: 'BRIDGE_NOT_READY',
          message: '[bridgekit] BRIDGE_NOT_READY: epoch changed (simulateReconnect)',
        });
      }
    }
  }
}
