// ---------------------------------------------------------------------------
// StateMirror — per (contract, key, scope) local mirror of provider state.
// Seeded from descriptor initial; kept fresh by a single transport.stateObserve.
//
// LocalStateMirror — mirrors state from the JS registry (local-first path).
// Subscribes to Registry.subscribeState instead of transport.stateObserve.
// Transport methods are no-ops (local state never crosses to native).
// ---------------------------------------------------------------------------

import { decode, decodeErrorPath, validate } from '../contract/codec';
import type { BridgeContract } from '../contract/contract';
import {
  type BridgeError,
  type BridgeScope,
  createBridgeError,
  isBridgeError,
  type ResultEnvelope,
} from '../contract/protocol';
import type { AnySchema } from '../contract/schema';
import { nextCorrelationId } from './correlationId';
import { diagnostics } from './diagnostics';
import type { Registry } from './registry';
import { serializeScope } from './registry';
import type { BridgeTransport, MemberHashes } from './transport';

/**
 * Status of a state mirror value.
 *
 * One rule for every read path (useBridgeState, the Contract() hook, getState() handles,
 * observed or not):
 * - `initial`:     The bridge has not connected yet (readiness not hydrated).
 * - `provided`:    A provider is active: a value was mirrored for the current epoch, or
 *                  readiness says the contract is provided (value: the descriptor initial
 *                  until the provider's value arrives).
 * - `stale`:       A value was last received from a provider that has since gone away
 *                  (reconnect in-flight within the grace window). Value is still accessible.
 * - `unprovided`:  Connected, no provider is registered and no stale value exists.
 */
export type MirrorStatus = 'initial' | 'provided' | 'stale' | 'unprovided';

export interface MirrorValue<T> {
  value: T;
  status: MirrorStatus;
  error?: BridgeError;
}

type ChangeCallback<T> = (v: MirrorValue<T>) => void;

/** Readiness probe for one mirror: true while a JS or native provider serves it. */
type ProvidedProbe = () => boolean;

// ---- StateMirror -----------------------------------------------------------

export class StateMirror<T> {
  private _value: T;
  private _status: MirrorStatus = 'initial';
  private _subscribers = new Set<ChangeCallback<T>>();
  private _obsId: string | null = null;
  private _transport: BridgeTransport | null = null;
  private _error: BridgeError | undefined;
  // True while _value holds a raw wire value applied without a schema
  // (snapshot hydration through a descriptor-less stub). See setSchema (JD2-002).
  private _schemalessValue = false;
  // Cached snapshot — same object reference until value or status changes.
  // Required by React's useSyncExternalStore which compares by Object.is.
  private _snapshot: MirrorValue<T>;
  // Last read-through result, reused only while stateRead keeps returning the same
  // wire value, so repeated unobserved reads stay referentially stable. Every read
  // still asks the transport, so this never masks a native change.
  // A failed read caches the fallback it was built on (`base`), so it is reused only
  // while that fallback is the same object too.
  private _readCache: {
    key: string;
    snapshot: MirrorValue<T>;
    base: MirrorValue<T> | null;
  } | null = null;
  // Last snapshot whose status was resolved from readiness (see _resolve), reused while
  // the raw snapshot and the resolved status stay the same (useSyncExternalStore).
  private _resolved: { raw: MirrorValue<T>; snapshot: MirrorValue<T> } | null = null;
  private _notifyCount = 0;

  constructor(
    private readonly _contractId: string,
    private readonly _key: string,
    private readonly _scope: BridgeScope,
    initial: T,
    private _schema?: AnySchema,
    private readonly _isProvided: ProvidedProbe = () => false,
  ) {
    this._value = initial;
    this._initial = initial;
    this._snapshot = { value: this._value, status: this._status };
  }

  // The descriptor initial `unprovided` falls back to. A mirror created from the connect
  // snapshot (no descriptor yet) starts from the wire value; the descriptor's own initial
  // replaces it once a typed consumer asks for the mirror (adoptDescriptorInitial).
  private _initial: T;
  private _initialFromDescriptor = false;
  // Settled to `unprovided` before the descriptor initial was known.
  private _settledWithoutInitial = false;

  /** Records the descriptor initial; corrects a settle that had to use a wire value. */
  adoptDescriptorInitial(initial: unknown): void {
    if (this._initialFromDescriptor) return;
    this._initial = initial as T;
    this._initialFromDescriptor = true;
    if (this._settledWithoutInitial && this._status === 'unprovided') {
      this.markUnprovided(initial);
    }
    this._settledWithoutInitial = false;
  }

  /**
   * Current snapshot with the shared status rule applied (see _resolve). Same object
   * until the value, the raw status or the readiness-resolved status changes. No native
   * call.
   */
  get(): MirrorValue<T> {
    return this._resolve(this._snapshot, this._isProvided());
  }

  /**
   * Status rule shared by every read path. A status set by the provider's own signals
   * (`provided`, `stale`) stands. Otherwise nothing is mirrored: before the bridge has
   * connected that is `initial`; once connected, readiness decides between `provided`
   * and `unprovided`. A detached mirror (mid-reconnect) keeps its raw status.
   */
  private _resolve(raw: MirrorValue<T>, provided: boolean): MirrorValue<T> {
    let status: MirrorStatus = raw.status;
    if (status !== 'provided' && status !== 'stale' && this._transport !== null) {
      status = provided ? 'provided' : 'unprovided';
    }
    if (status === raw.status) return raw;
    const cached = this._resolved;
    if (cached !== null && cached.raw === raw && cached.snapshot.status === status) {
      return cached.snapshot;
    }
    const snapshot: MirrorValue<T> = { ...raw, status };
    this._resolved = { raw, snapshot };
    return snapshot;
  }

  /**
   * Snapshot for an imperative reader that holds no subscription.
   *
   * While the mirror has a subscriber it is kept fresh by stateObserve, so this returns
   * the resolved snapshot (same reference until a change). With no subscriber nothing
   * feeds the mirror's value, so:
   * - `provided` false (from readiness, never from the read): the resolved snapshot, i.e.
   *   the mirror's own value with `stale` if its provider went away, otherwise
   *   `unprovided`; no native call.
   * - `provided` true: one synchronous transport.stateRead, whose value (bare, possibly
   *   null) is decoded and validated like a push; status `provided`.
   * It never starts an observation and never writes the read value into the mirror. A
   * failed, throwing or invalid read falls back to the resolved snapshot (`provided`
   * with the mirror's value); it never throws.
   */
  readThrough(provided: boolean): MirrorValue<T> {
    const transport = this._transport;
    const fallback = this._resolve(this._snapshot, provided);
    if (this._subscribers.size > 0 || transport === null || !provided) return fallback;

    let result: ResultEnvelope;
    try {
      result = transport.stateRead(this._readEnvelope());
    } catch {
      return fallback;
    }
    if (!result.ok) return fallback;

    const raw = result.value === undefined ? null : result.value;
    let wireKey: string | null;
    try {
      wireKey = `v:${JSON.stringify(raw)}`;
    } catch {
      wireKey = null;
    }
    // A value that fails to decode or validate is never read: the fallback stands,
    // carrying the VALIDATION_FAILED error.
    const build = (): { snapshot: MirrorValue<T>; base: MirrorValue<T> | null } => {
      try {
        return { snapshot: { value: this._decodeChecked(raw), status: 'provided' }, base: null };
      } catch (error) {
        diagnostics.incrementErrors();
        return { snapshot: { ...fallback, error: this._asStateError(error) }, base: fallback };
      }
    };
    if (wireKey === null) return build().snapshot;
    const cached = this._readCache;
    if (
      cached !== null &&
      cached.key === wireKey &&
      (cached.base === null || cached.base === fallback)
    ) {
      return cached.snapshot;
    }
    const built = build();
    this._readCache = { key: wireKey, ...built };
    return built.snapshot;
  }

  private _readEnvelope() {
    return {
      op: 'stateRead' as const,
      contractId: this._contractId,
      member: this._key,
      scope: this._scope,
      correlationId: nextCorrelationId(),
      epoch: 0, // transport fills epoch
    };
  }

  /**
   * Native readiness says the provider is gone (an `unprovide` delta) and no provider
   * serves this mirror's scope chain any more: `unprovided` with the descriptor initial,
   * observed or not, like a JS provider close. A native provider has no grace window
   * (StateStore.markUnprovided goes straight to Unprovided), so nothing is pending.
   * The rule does not depend on order: a gone that arrived first (`stale`) settles
   * here, and a gone that arrives after finds `unprovided` and keeps it (_applyRaw).
   * A gone with no readiness loss (the JS-provided Replacing path) never reaches here.
   */
  settleGone(): void {
    if (this._transport === null || this._isProvided()) return;
    this.markUnprovided(this._initial);
    this._settledWithoutInitial = !this._initialFromDescriptor;
  }

  /**
   * The JS provider serving this mirror closed: `unprovided` with the descriptor initial,
   * no grace. A mirror created after the close starts from that same value, so every
   * read path agrees whether or not it existed (or was observed) during the provide.
   */
  markUnprovided(initial: unknown): void {
    const before = this._snapshot;
    this._value = initial as T;
    this._schemalessValue = false;
    this._status = 'unprovided';
    this._error = undefined;
    if (Object.is(before.value, this._value) && before.status === 'unprovided' && !before.error) {
      return;
    }
    this._updateSnapshot();
    this._notify();
  }

  /** Invalidate cached snapshot after any internal state change. */
  private _updateSnapshot(): void {
    this._snapshot = {
      value: this._value,
      status: this._status,
      ...(this._error ? { error: this._error } : {}),
    };
  }

  subscribe(cb: ChangeCallback<T>): () => void {
    this._subscribers.add(cb);
    // Attach transport observer if first subscriber
    if (this._subscribers.size === 1 && this._transport && this._obsId === null) {
      this._attachObserver();
    }
    return () => {
      this._subscribers.delete(cb);
      if (this._subscribers.size === 0 && this._obsId !== null && this._transport) {
        this._transport.stateUnobserve(this._obsId);
        this._obsId = null;
      }
    };
  }

  /** Hydrate from connect snapshot */
  hydrate(value: unknown): void {
    this._applyRaw(value);
  }

  setSchema(schema: AnySchema | undefined, fallbackInitial?: unknown): void {
    if (this._schema || !schema) return;
    this._schema = schema;
    if (this._schemalessValue) {
      const raw = this._value;
      const status = this._status;
      // JD2-002: the current value is an undecoded wire value applied before
      // the schema attached. If the re-decode below fails, the raw wire repr
      // must not survive as last-good — fall back to the typed initial.
      this._value = fallbackInitial as T;
      this._schemalessValue = false;
      this._applyRaw(raw, status);
    }
  }

  /** Called when transport becomes available */
  attachTransport(transport: BridgeTransport): void {
    const before = this.get();
    const notified = this._notifyCount;
    this._transport = transport;
    if (this._subscribers.size > 0 && this._obsId === null) {
      this._attachObserver();
    }
    // Connecting changes the resolved status (initial -> provided/unprovided) without a
    // push or a readiness event: tell subscribers unless the observer already did.
    if (this._notifyCount === notified && this.get() !== before) this._notify();
  }

  /** Called on epoch change — detach and mark stale (value kept accessible). */
  detachTransport(opts?: { notify?: boolean }): boolean {
    const beforeValue = this._value;
    const beforeStatus = this._status;
    if (this._obsId !== null && this._transport) {
      try {
        this._transport.stateUnobserve(this._obsId);
      } catch {
        // ignore
      }
      this._obsId = null;
    }
    this._transport = null;
    // Keep the last known value but mark stale so consumers can distinguish from
    // `unprovided`. The grace window (W2-3) resolves stale→unprovided via native timer.
    if (this._status === 'provided') {
      this._status = 'stale';
    } else {
      this._status = 'unprovided';
    }
    const changed = !Object.is(beforeValue, this._value) || beforeStatus !== this._status;
    if (changed) {
      this._updateSnapshot();
    }
    if (changed && opts?.notify !== false) {
      this._notify();
    }
    return changed;
  }

  notifyIfNotProvided(): void {
    if (this._status !== 'provided') {
      this._notify();
    }
  }

  private _attachObserver(): void {
    if (!this._transport) return;
    const env = {
      op: 'stateObserve' as const,
      contractId: this._contractId,
      member: this._key,
      scope: this._scope,
      correlationId: nextCorrelationId(),
      epoch: 0, // transport fills epoch
    };
    this._obsId = this._transport.stateObserve(env, (raw) => {
      this._applyRaw(raw);
    });
  }

  private _applyRaw(raw: unknown, successStatus: MirrorStatus = 'provided'): void {
    if (raw === undefined) {
      // Provider gone: a provided value turns stale (a replacement may follow); a second
      // gone (grace expiry) or a gone after readiness already settled it is unprovided.
      const next: MirrorStatus = this._status === 'provided' ? 'stale' : 'unprovided';
      if (next === this._status) return;
      this._status = next;
      this._updateSnapshot();
      this._notify();
      return;
    }

    try {
      this._value = this._decodeChecked(raw);
      this._schemalessValue = !this._schema;
      this._settledWithoutInitial = false;
      this._status = successStatus;
      this._error = undefined;
    } catch (error) {
      // Keep the last good value; the push is a payload that does not match the schema.
      this._error = this._asStateError(error);
      diagnostics.incrementErrors();
    }
    this._updateSnapshot();
    this._notify();
  }

  /**
   * Decode and validate an inbound state value. Throws a VALIDATION_FAILED BridgeError
   * with the failing path (an unknown literal or enum value, a wrong type). Schema-less
   * values pass through untouched.
   */
  private _decodeChecked(raw: unknown): T {
    const schema = this._schema;
    if (!schema) return raw as T;
    let decoded: unknown;
    try {
      decoded = decode(schema, raw);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw this._validationError(decodeErrorPath(error) ?? '', cause);
    }
    const result = validate(schema, decoded);
    if (!result.ok) throw this._validationError(result.path, result.message);
    return decoded as T;
  }

  private _validationError(path: string, cause: string): BridgeError {
    return createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] VALIDATION_FAILED: ${this._contractId}.${this._key} state decode failed at path "${path}": ${cause}`,
      {
        contractId: this._contractId,
        member: this._key,
        scope: this._scope,
        details: { path, cause },
      },
    );
  }

  private _asStateError(error: unknown): BridgeError {
    if (isBridgeError(error)) return error;
    return this._validationError('', error instanceof Error ? error.message : String(error));
  }

  private _notify(): void {
    this._notifyCount += 1;
    const snapshot = this.get();
    for (const cb of this._subscribers) {
      try {
        cb(snapshot);
      } catch {
        // State listeners are observers; one failed observer must not abort hydration.
      }
    }
  }
}

// ---- LocalStateMirror -------------------------------------------------------

/**
 * State mirror backed by the JS Registry (local-first path).
 * Used when a contract is locally provided — reads from Registry.getState /
 * Registry.subscribeState instead of transport.stateObserve.
 *
 * Transport attach/detach methods are no-ops: local state never crosses to native.
 */
export class LocalStateMirror<T> {
  private _value: T;
  private _status: MirrorStatus = 'provided';
  private _subscribers = new Set<ChangeCallback<T>>();
  private _snapshot: MirrorValue<T>;
  private _unsub: (() => void) | null = null;

  constructor(
    private readonly _registry: Registry,
    private readonly _contractId: string,
    private readonly _key: string,
    private readonly _scope: BridgeScope,
    initial: T,
  ) {
    // Seed from live registry state (may differ from descriptor initial if already set)
    const live = _registry.getState(_contractId, _scope, _key);
    this._value = live !== undefined ? (live as T) : initial;
    this._snapshot = { value: this._value, status: this._status };
  }

  get(): MirrorValue<T> {
    return this._snapshot;
  }

  /** Local-first state needs no native read: same as get(). */
  readThrough(_provided?: boolean): MirrorValue<T> {
    return this._snapshot;
  }

  private _updateSnapshot(): void {
    this._snapshot = { value: this._value, status: this._status };
  }

  subscribe(cb: ChangeCallback<T>): () => void {
    this._subscribers.add(cb);
    if (this._subscribers.size === 1 && this._unsub === null) {
      this._unsub = this._registry.subscribeState(
        this._contractId,
        this._scope,
        this._key,
        (raw) => {
          if (raw === undefined) {
            // Local state has no epoch/reconnect concept — gone means unprovided.
            this._status = 'unprovided';
          } else {
            this._value = raw as T;
            this._status = 'provided';
          }
          this._updateSnapshot();
          this._notify();
        },
      );
    }
    return () => {
      this._subscribers.delete(cb);
      if (this._subscribers.size === 0 && this._unsub !== null) {
        this._unsub();
        this._unsub = null;
      }
    };
  }

  /** No-op: local mirrors don't use transport. */
  attachTransport(_transport: BridgeTransport): void {}

  /** No-op: local mirrors don't use transport. */
  detachTransport(): boolean {
    return false;
  }

  /** Not called for local mirrors (snapshot hydration is native-only). */
  hydrate(_value: T): void {}

  private _notify(): void {
    for (const cb of this._subscribers) {
      cb(this._snapshot);
    }
  }
}

// ---- NativeReadinessMirror ---------------------------------------------------

export interface NativeReadinessEntry {
  contractId: string;
  scope: BridgeScope;
  /** Host-declared member hashes (G-05); undefined = no member info (older host). */
  memberHashes?: MemberHashes;
}

export interface NativeReadinessDelta extends NativeReadinessEntry {
  op: 'provide' | 'unprovide';
  seq: number;
}

type NativeReadinessRecord = {
  contractId: string;
  provided: boolean;
  scopeKey: string;
  seq: number;
};

type NativeReadinessSubscriber = (record: NativeReadinessRecord) => void;

function candidateScopes(scope: BridgeScope): BridgeScope[] {
  if (scope.kind === 'instance') {
    return [scope, { kind: 'feature', feature: scope.feature }, { kind: 'global' }];
  }
  if (scope.kind === 'feature') {
    return [scope, { kind: 'global' }];
  }
  return [{ kind: 'global' }];
}

/** Consumer-side mirror for native provider readiness, hydrated from connect and deltas. */
export class NativeReadinessMirror {
  private readonly _records = new Map<string, NativeReadinessRecord>();
  // Kept apart from _records so dump() and subscriber payloads stay unchanged.
  private readonly _memberHashes = new Map<string, MemberHashes>();
  private readonly _subscribers = new Set<NativeReadinessSubscriber>();

  hydrate(entries: NativeReadinessEntry[]): void {
    const previous = new Map(this._records);
    const nextKeys = new Set<string>();
    this._records.clear();
    this._memberHashes.clear();
    for (const entry of entries) {
      const scopeKey = serializeScope(entry.scope);
      const key = this._key(entry.contractId, scopeKey);
      nextKeys.add(key);
      if (entry.memberHashes !== undefined) this._memberHashes.set(key, entry.memberHashes);
      else this._memberHashes.delete(key);
      this._records.set(key, {
        contractId: entry.contractId,
        provided: true,
        scopeKey,
        seq: 0,
      });
    }
    this._notifyAll();
    for (const [key, record] of previous) {
      if (nextKeys.has(key)) continue;
      if (!record.provided) continue;
      this._notify({ ...record, provided: false, seq: 0 });
    }
  }

  applyDelta(delta: NativeReadinessDelta): void {
    const scopeKey = serializeScope(delta.scope);
    const key = this._key(delta.contractId, scopeKey);
    const current = this._records.get(key);
    if (current !== undefined && delta.seq <= current.seq) return;

    const next = {
      contractId: delta.contractId,
      provided: delta.op === 'provide',
      scopeKey,
      seq: delta.seq,
    };
    this._records.set(key, next);
    // A provide replaces the member info (none when the delta carries none); unprovide drops it.
    if (delta.op === 'provide' && delta.memberHashes !== undefined) {
      this._memberHashes.set(key, delta.memberHashes);
    } else {
      this._memberHashes.delete(key);
    }
    this._notify(next);
  }

  isProvided(contractId: string, scope: BridgeScope): boolean {
    return candidateScopes(scope).some((candidate) => {
      const record = this._records.get(this._key(contractId, serializeScope(candidate)));
      return record?.provided === true;
    });
  }

  /**
   * Member hashes of the native provider that `isProvided` resolves for this scope: the
   * first provided candidate scope (instance, feature, global). Undefined when no native
   * provider is live there or it sent no member info.
   */
  memberHashesFor(contractId: string, scope: BridgeScope): MemberHashes | undefined {
    for (const candidate of candidateScopes(scope)) {
      const key = this._key(contractId, serializeScope(candidate));
      if (this._records.get(key)?.provided === true) return this._memberHashes.get(key);
    }
    return undefined;
  }

  subscribe(cb: NativeReadinessSubscriber): () => void {
    this._subscribers.add(cb);
    return () => {
      this._subscribers.delete(cb);
    };
  }

  dump(): NativeReadinessRecord[] {
    return Array.from(this._records.values()).sort((a, b) => {
      const contractOrder = a.contractId.localeCompare(b.contractId);
      return contractOrder !== 0 ? contractOrder : a.scopeKey.localeCompare(b.scopeKey);
    });
  }

  private _key(contractId: string, scopeKey: string): string {
    return `${contractId}|${scopeKey}`;
  }

  private _notify(record: NativeReadinessRecord): void {
    for (const cb of this._subscribers) {
      try {
        cb(record);
      } catch {
        // Readiness listeners are observers; one failed observer must not abort hydration.
      }
    }
  }

  private _notifyAll(): void {
    for (const record of this._records.values()) this._notify(record);
  }
}

// ---- MirrorRegistry --------------------------------------------------------

/** Manages all mirrors for a BridgeKitJs instance. */
export class MirrorRegistry {
  private readonly _mirrors = new Map<string, StateMirror<unknown>>();

  /** @param _isProvided readiness (JS registry or native) of a contract in a scope. */
  constructor(
    private readonly _isProvided: (contractId: string, scope: BridgeScope) => boolean = () => false,
  ) {}

  private _key(contractId: string, key: string, scopeKey: string): string {
    return `${contractId}|${key}|${scopeKey}`;
  }

  keyFor(contractId: string, key: string, scope: BridgeScope): string {
    return this._key(contractId, key, serializeScope(scope));
  }

  getOrCreate<T>(
    contract: BridgeContract<unknown>,
    key: string,
    scope: BridgeScope,
    initial: T,
  ): StateMirror<T> {
    const k = this.keyFor(contract.descriptor.id, key, scope);
    const stateDesc = contract.descriptor.state[key];
    const schema = stateDesc && 'value' in stateDesc ? stateDesc.value : undefined;
    if (!this._mirrors.has(k)) {
      this._mirrors.set(
        k,
        new StateMirror(contract.descriptor.id, key, scope, initial, schema, () =>
          this._isProvided(contract.descriptor.id, scope),
        ) as unknown as StateMirror<unknown>,
      );
    }
    const mirror = this._mirrors.get(k);
    if (mirror === undefined) throw new Error('[bridgekit] internal: mirror not found after set');
    // JD2-002: pass the typed descriptor initial so a failed re-decode of a
    // schema-less hydrated wire value falls back to it instead of leaking raw.
    mirror.setSchema(schema, initial);
    if (stateDesc !== undefined && 'initial' in stateDesc) {
      mirror.adoptDescriptorInitial(stateDesc.initial);
    }
    return mirror as unknown as StateMirror<T>;
  }

  attachAll(transport: BridgeTransport): void {
    for (const mirror of this._mirrors.values()) {
      mirror.attachTransport(transport);
    }
  }

  detachAll(opts?: { notify?: boolean }): Set<string> {
    const changed = new Set<string>();
    for (const [key, mirror] of this._mirrors.entries()) {
      if (mirror.detachTransport(opts)) {
        changed.add(key);
      }
    }
    return changed;
  }

  /** Native readiness for `contractId` went away: settle its mirrors no provider serves. */
  settleGone(contractId: string): void {
    for (const [key, mirror] of this._mirrors) {
      if (key.startsWith(`${contractId}|`)) mirror.settleGone();
    }
  }

  /** The JS provider of `contract` in `scope` closed: its mirrors read `unprovided`. */
  markUnprovided(contract: BridgeContract<unknown>, scope: BridgeScope): void {
    for (const [stateKey, stateDesc] of Object.entries(contract.descriptor.state)) {
      const mirror = this._mirrors.get(this.keyFor(contract.descriptor.id, stateKey, scope));
      mirror?.markUnprovided('initial' in stateDesc ? stateDesc.initial : undefined);
    }
  }

  notifyNotProvided(keys: Iterable<string>): void {
    for (const key of keys) {
      this._mirrors.get(key)?.notifyIfNotProvided();
    }
  }

  dump(): Array<{
    contractId: string;
    key: string;
    scopeKey: string;
    status: MirrorStatus;
    value: unknown;
  }> {
    return Array.from(this._mirrors.entries()).map(([k, mirror]) => {
      const parts = k.split('|');
      const mv = mirror.get();
      return {
        contractId: parts[0] ?? '',
        key: parts[1] ?? '',
        scopeKey: parts[2] ?? '',
        status: mv.status,
        value: mv.value,
      };
    });
  }
}
