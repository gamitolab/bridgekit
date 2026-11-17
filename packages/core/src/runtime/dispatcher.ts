// ---------------------------------------------------------------------------
// Dispatcher — implements JsDispatcher against the Registry.
// Routes native→JS ops through codec, NEVER rejects.
// ---------------------------------------------------------------------------

import { decode, decodeErrorPath, encode, sanitizeAny, validate } from '../contract/codec';
import type { BridgeContract, BridgeStreamSource } from '../contract/contract';
import {
  type CallEnvelope,
  isBridgeError,
  type ResultEnvelope,
  type ResultErr,
} from '../contract/protocol';
import type { AnySchema } from '../contract/schema';
import { diagnostics } from './diagnostics';
import { type Binding, type Registry, serializeScope } from './registry';
import type { NativeReadinessMirror } from './stateMirror';
import type { BridgeTransport, JsDispatcher, ReadinessEnvelope } from './transport';

type StreamProducerEntry = {
  generationToken?: ReplayGenerationToken;
  unsubscribe: () => void;
  replayKey?: string;
};

type ReplayGenerationToken = Binding;

type StreamLatestEntry = {
  generationToken: ReplayGenerationToken;
  value: unknown;
};

type ReplayCloneResult<T> = { ok: true; value: T } | { ok: false };

interface DispatcherOptions {
  nativeReadiness?: NativeReadinessMirror;
  getEpoch?: () => number;
  strictHashCheck?: boolean;
}

type ContractHashCheckResult = { ok: true } | { ok: false; result: ResultEnvelope & { ok: false } };

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function cloneReplayValue<T>(value: T): ReplayCloneResult<T> {
  // Index access via a typed view: `globalThis.structuredClone` is not declared
  // in every consumer tsconfig lib set (e.g. RN app configs without DOM).
  const globalClone = (globalThis as { structuredClone?: <V>(input: V) => V }).structuredClone;
  if (typeof globalClone === 'function') {
    try {
      return { ok: true, value: globalClone(value) };
    } catch {
      // Fall through to the lossy JSON clone below. Replay must never fail open.
    }
  }
  if (value === undefined || value === null || typeof value !== 'object') {
    return { ok: true, value };
  }
  try {
    return { ok: true, value: JSON.parse(JSON.stringify(value)) as T };
  } catch {
    return { ok: false };
  }
}

/**
 * Validate a value a JS provider sends toward native (B-25). Returns the
 * VALIDATION_FAILED envelope to send instead of the bad data, or null when valid.
 */
function outboundValidationError(
  schema: AnySchema,
  value: unknown,
  env: CallEnvelope,
  what: string,
): ResultErr | null {
  const result = validate(schema, value);
  if (result.ok) return null;
  diagnostics.incrementErrors();
  return {
    ok: false,
    code: 'VALIDATION_FAILED',
    message: `[bridgekit] VALIDATION_FAILED: ${env.contractId}.${env.member} ${what} ${result.message} at path "${result.path}"`,
    contractId: env.contractId,
    member: env.member,
    scope: env.scope,
    details: { path: result.path },
  };
}

type InboundDecode = { ok: true; value: unknown } | { ok: false; error: ResultErr };

/**
 * Decode a value native sends into a JS provider (invoke / openStream params, a state
 * write). A value that fails to decode (an unknown literal, enum value or union variant,
 * a malformed int64 or binary) answers native with VALIDATION_FAILED and the failing
 * path instead of reaching the provider.
 */
function decodeInbound(
  schema: AnySchema,
  payload: unknown,
  env: CallEnvelope,
  what: string,
): InboundDecode {
  try {
    return { ok: true, value: decode(schema, payload) };
  } catch (error) {
    diagnostics.incrementErrors();
    const cause = error instanceof Error ? error.message : String(error);
    const path = decodeErrorPath(error) ?? '';
    return {
      ok: false,
      error: {
        ok: false,
        code: 'VALIDATION_FAILED',
        message: `[bridgekit] VALIDATION_FAILED: ${env.contractId}.${env.member} ${what} decode failed at path "${path}": ${cause}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
        details: { path, cause },
      },
    };
  }
}

function streamReplayKey(env: CallEnvelope): string {
  return `${env.contractId}|${env.member}|${serializeScope(env.scope)}|${stableSerialize(env.payload)}`;
}

// ---- Dispatcher ------------------------------------------------------------

export class Dispatcher implements JsDispatcher {
  private _transport: BridgeTransport | null = null;
  private _openProducers = new Map<string, StreamProducerEntry>();
  private _parkedStreams = new Map<string, () => void>();
  private _streamLatestValues = new Map<string, StreamLatestEntry>();
  private _liveReplayGenerations = new Set<ReplayGenerationToken>();
  private _isReadinessHydrating = false;
  private _readinessHydrationQueue: Array<ReadinessEnvelope & { op: 'provide' | 'unprovide' }> = [];

  constructor(
    private readonly _registry: Registry,
    private readonly _contracts: Map<string, BridgeContract<unknown>>,
    private readonly _opts: DispatcherOptions = {},
  ) {
    this._registry.onBindingClose(({ binding, contractId, scope, reason }) => {
      if (reason !== 'replacing') {
        this.invalidateReplayFor(contractId, scope, binding);
      }
    });
  }

  setTransport(transport: BridgeTransport): void {
    this._transport = transport;
  }

  beginReadinessHydration(): void {
    this._isReadinessHydrating = true;
    this._readinessHydrationQueue = [];
  }

  endReadinessHydration(): void {
    const queued = this._readinessHydrationQueue;
    this._isReadinessHydrating = false;
    this._readinessHydrationQueue = [];
    for (const env of queued) {
      this._applyReadinessDelta(env);
    }
  }

  abortReadinessHydration(): void {
    // A failed connect means the transport session is dead. Drop deltas queued by
    // that attempt; retry connect rebuilds readiness from a fresh nativeProvided baseline.
    this._isReadinessHydrating = false;
    this._readinessHydrationQueue = [];
  }

  // ---- onInvoke ------------------------------------------------------------

  async onInvoke(env: CallEnvelope): Promise<ResultEnvelope> {
    const start = Date.now();
    const hashCheck = this._checkContractHash(env);
    if (!hashCheck.ok) return hashCheck.result;
    try {
      const entry = this._registry.resolve(env.contractId, env.scope);
      if (!entry) {
        // Wait for an exact replacing tombstone first. If there is no tombstone
        // in the requested fallback chain, keep the existing readiness behavior.
        try {
          const replacing = this._registry.whenReplacingProvided(env.contractId, env.scope);
          if (replacing) {
            await replacing;
          } else {
            await this._registry.whenProvided(env.contractId, { scope: env.scope });
          }
        } catch {
          return this._notProvided(env);
        }
        const retried = this._registry.resolve(env.contractId, env.scope);
        if (!retried) return this._notProvided(env);
        return await this._callImpl(env, retried.binding.impl, start);
      }
      return await this._callImpl(env, entry.binding.impl, start);
    } catch (err) {
      diagnostics.incrementErrors();
      return {
        ok: false,
        code: 'PROVIDER_ERROR',
        message: `[bridgekit] PROVIDER_ERROR in ${env.contractId}.${env.member}: ${String(err)}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      };
    }
  }

  // ---- onStreamOpen --------------------------------------------------------

  onStreamOpen(env: CallEnvelope, streamId: string): void {
    const transport = this._transport;
    if (!transport) return;

    const hashCheck = this._checkContractHash(env);
    if (!hashCheck.ok) {
      transport.endFromJs(streamId, hashCheck.result);
      return;
    }

    const entry = this._registry.resolve(env.contractId, env.scope);
    if (!entry) {
      const replacing = this._registry.whenReplacingProvided(env.contractId, env.scope);
      if (replacing) {
        let canceled = false;
        this._parkedStreams.set(streamId, () => {
          canceled = true;
        });
        replacing.then(
          () => {
            this._parkedStreams.delete(streamId);
            if (canceled) return;
            this.onStreamOpen(env, streamId);
          },
          () => {
            this._parkedStreams.delete(streamId);
            if (canceled) return;
            const currentTransport = this._transport;
            if (!currentTransport) return;
            currentTransport.endFromJs(streamId, this._notProvided(env));
          },
        );
        return;
      }
      transport.endFromJs(streamId, {
        ok: false,
        code: 'CONTRACT_NOT_PROVIDED',
        message: `[bridgekit] CONTRACT_NOT_PROVIDED: ${env.contractId} in ${JSON.stringify(env.scope)}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      });
      return;
    }

    const impl = entry.binding.impl as Record<string, unknown>;
    const fn = impl[env.member];
    if (typeof fn !== 'function') {
      transport.endFromJs(streamId, {
        ok: false,
        code: 'METHOD_NOT_FOUND',
        message: `[bridgekit] METHOD_NOT_FOUND: ${env.contractId}.${env.member}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      });
      return;
    }

    try {
      const contract = this._contracts.get(env.contractId);
      const streamDesc = contract?.descriptor.streams[env.member];
      let params: unknown = env.payload;
      if (streamDesc?.params) {
        // t.* path: schema-driven decode
        const decoded = decodeInbound(streamDesc.params, env.payload, env, 'stream params');
        if (!decoded.ok) {
          transport.endFromJs(streamId, decoded.error);
          return;
        }
        params = decoded.value;
      }
      // Marker path: no params schema → pass-through (value already JSON-shaped)

      const source: BridgeStreamSource<unknown> =
        params !== undefined
          ? (fn as (p: unknown) => BridgeStreamSource<unknown>)(params)
          : (fn as () => BridgeStreamSource<unknown>)();

      let active = true;
      const iterator = source[Symbol.asyncIterator]();
      const descriptorWantsReplay = streamDesc?.latestOnly === true || streamDesc?.sticky === true;
      const shouldReplayLatest =
        descriptorWantsReplay || env.latestOnly === true || env.sticky === true;
      const replayKey = shouldReplayLatest ? streamReplayKey(env) : undefined;
      const generationToken = replayKey !== undefined ? entry.binding : undefined;
      if (generationToken !== undefined) {
        this._liveReplayGenerations.add(generationToken);
      }
      if (replayKey !== undefined) {
        const replayEntry = this._streamLatestValues.get(replayKey);
        if (replayEntry !== undefined) {
          if (this._liveReplayGenerations.has(replayEntry.generationToken)) {
            const replay = cloneReplayValue(replayEntry.value);
            if (replay.ok) {
              transport.emitFromJs(streamId, replay.value);
            }
          } else {
            this._deleteReplayEntry(replayKey);
          }
        }
      }

      // Drive iterator async — pumps values to transport and calls endFromJs when done
      const pump = async () => {
        try {
          while (active) {
            const result = await iterator.next();
            if (result.done) {
              if (active) {
                transport.endFromJs(streamId, { ok: true });
                this._deleteProducer(streamId);
              }
              break;
            }
            if (!active) break;
            let encoded: unknown = result.value;
            if (streamDesc?.value) {
              const invalid = outboundValidationError(
                streamDesc.value,
                result.value,
                env,
                'stream value',
              );
              if (invalid !== null) {
                // Never send bad data: end the stream with the typed error instead.
                active = false;
                transport.endFromJs(streamId, invalid);
                this._deleteProducer(streamId);
                iterator.return?.();
                break;
              }
              // t.* path: schema-driven encode
              encoded = encode(streamDesc.value, result.value);
            } else {
              // Marker path: no schema → universal sanitize
              encoded = sanitizeAny(result.value);
            }
            if (
              shouldReplayLatest &&
              replayKey !== undefined &&
              generationToken !== undefined &&
              this._liveReplayGenerations.has(generationToken)
            ) {
              const previous = this._streamLatestValues.get(replayKey);
              this._streamLatestValues.set(replayKey, { generationToken, value: encoded });
              if (previous?.generationToken !== undefined) {
                this._releaseReplayGenerationIfUnreferenced(previous.generationToken);
              }
            }
            transport.emitFromJs(streamId, encoded);
          }
        } catch (err) {
          if (active) {
            transport.endFromJs(streamId, {
              ok: false,
              code: 'PROVIDER_ERROR',
              message: `[bridgekit] PROVIDER_ERROR stream ${env.contractId}.${env.member}: ${String(err)}`,
              contractId: env.contractId,
              member: env.member,
              scope: env.scope,
            });
            this._deleteProducer(streamId);
          }
        }
      };

      // Start pump in background
      pump().catch(() => {});

      this._openProducers.set(streamId, {
        generationToken,
        replayKey,
        unsubscribe: () => {
          active = false;
          iterator.return?.();
        },
      });
    } catch (err) {
      transport.endFromJs(streamId, {
        ok: false,
        code: 'PROVIDER_ERROR',
        message: `[bridgekit] PROVIDER_ERROR stream ${env.contractId}.${env.member}: ${String(err)}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      });
    }
  }

  // ---- onStreamClose -------------------------------------------------------

  onStreamClose(streamId: string, _reason: string): void {
    const cancelParked = this._parkedStreams.get(streamId);
    if (cancelParked) {
      cancelParked();
      this._parkedStreams.delete(streamId);
      return;
    }
    const producer = this._openProducers.get(streamId);
    if (producer) {
      producer.unsubscribe();
      this._deleteProducer(streamId);
    }
  }

  // ---- onStateWrite --------------------------------------------------------

  onStateWrite(env: CallEnvelope): ResultEnvelope {
    if (env.op === 'provide' || env.op === 'unprovide') {
      // Native readiness deltas may carry the host's member hashes (ReadinessEnvelope).
      this._applyReadinessDelta({ ...(env as ReadinessEnvelope), op: env.op });
      return { ok: true };
    }

    const hashCheck = this._checkContractHash(env);
    if (!hashCheck.ok) return hashCheck.result;

    const entry = this._registry.resolve(env.contractId, env.scope);
    if (!entry) return { ok: true };

    const contract = this._contracts.get(env.contractId);
    const stateDesc = contract?.descriptor.state[env.member];
    let value: unknown = env.payload;
    if (stateDesc?.value) {
      // t.* path: schema-driven decode
      const decoded = decodeInbound(stateDesc.value, env.payload, env, 'state');
      if (!decoded.ok) return decoded.error;
      value = decoded.value;
    }
    // Marker path: no schema → pass-through (value already JSON-shaped)
    try {
      entry.binding.setState(env.member, value);
    } catch (error) {
      // The Nitro state-write callback is void: never throw into it. setState rejects a
      // value that decodes but fails validate() with VALIDATION_FAILED.
      if (!isBridgeError(error)) throw error;
      diagnostics.incrementErrors();
      return {
        ok: false,
        code: error.code,
        message: error.message,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    return { ok: true };
  }

  /** Clean up all open producers (on epoch change) */
  closeAllProducers(): void {
    for (const [, cancelParked] of this._parkedStreams) {
      cancelParked();
    }
    this._parkedStreams.clear();
    for (const [, producer] of this._openProducers) {
      producer.unsubscribe();
    }
    this._openProducers.clear();
    this._streamLatestValues.clear();
    this._liveReplayGenerations.clear();
  }

  invalidateReplayFor(
    contractId: string,
    scope: CallEnvelope['scope'],
    generationToken?: ReplayGenerationToken,
  ): void {
    if (generationToken !== undefined) {
      this._liveReplayGenerations.delete(generationToken);
      for (const [replayKey, replayEntry] of Array.from(this._streamLatestValues.entries())) {
        if (replayEntry.generationToken === generationToken) {
          this._deleteReplayEntry(replayKey);
        }
      }
      return;
    }

    const scopeNeedle = `|${serializeScope(scope)}|`;
    for (const replayKey of Array.from(this._streamLatestValues.keys())) {
      if (replayKey.startsWith(`${contractId}|`) && replayKey.includes(scopeNeedle)) {
        this._deleteReplayEntry(replayKey);
      }
    }
  }

  // ---- private helpers -----------------------------------------------------

  private _notProvided(env: CallEnvelope): ResultEnvelope {
    return {
      ok: false,
      code: 'CONTRACT_NOT_PROVIDED',
      message: `[bridgekit] CONTRACT_NOT_PROVIDED: contract '${env.contractId}' not provided in scope ${JSON.stringify(env.scope)}`,
      contractId: env.contractId,
      member: env.member,
      scope: env.scope,
    };
  }

  private _checkContractHash(env: CallEnvelope): ContractHashCheckResult {
    const callerHash = env.contractHash;
    if (callerHash === undefined) return { ok: true };

    const receiverHash = this._contracts.get(env.contractId)?.hash;
    if (receiverHash === undefined || callerHash === receiverHash) return { ok: true };

    const details = { callerHash, receiverHash };
    const result: ResultEnvelope & { ok: false } = {
      ok: false,
      code: 'INCOMPATIBLE_CONTRACT',
      message: `[bridgekit] INCOMPATIBLE_CONTRACT: ${env.contractId} caller hash ${callerHash} does not match receiver hash ${receiverHash}`,
      contractId: env.contractId,
      member: env.member,
      scope: env.scope,
      details,
    };

    diagnostics.trace({
      op: 'hashSkew',
      contractId: env.contractId,
      member: env.member,
      scopeKey: JSON.stringify(env.scope),
      durationMs: 0,
      side: 'js',
      code: result.code,
    });
    diagnostics.warnOnce(
      `hashSkew:${env.contractId}:${callerHash}:${receiverHash}`,
      result.message,
    );

    return this._opts.strictHashCheck === true ? { ok: false, result } : { ok: true };
  }

  private _applyReadinessDelta(env: ReadinessEnvelope & { op: 'provide' | 'unprovide' }): void {
    if (this._isReadinessHydrating) {
      this._readinessHydrationQueue.push(env);
      return;
    }
    const mirror = this._opts.nativeReadiness;
    const currentEpoch = this._opts.getEpoch?.();
    if (mirror === undefined || currentEpoch === undefined) return;
    if (env.epoch !== currentEpoch) return;
    if (typeof env.seq !== 'number' || !Number.isFinite(env.seq)) return;
    mirror.applyDelta({
      op: env.op,
      contractId: env.contractId,
      scope: env.scope,
      seq: env.seq,
      memberHashes: env.memberHashes,
    });
  }

  private _deleteReplayIfUnused(replayKey: string): void {
    for (const producer of this._openProducers.values()) {
      if (producer.replayKey === replayKey) return;
    }
    this._deleteReplayEntry(replayKey);
  }

  private _deleteProducer(streamId: string): void {
    const producer = this._openProducers.get(streamId);
    if (producer === undefined) return;
    this._openProducers.delete(streamId);
    if (producer.replayKey !== undefined) {
      this._deleteReplayIfUnused(producer.replayKey);
    }
    if (producer.generationToken !== undefined) {
      this._releaseReplayGenerationIfUnreferenced(producer.generationToken);
    }
  }

  private _deleteReplayEntry(replayKey: string): void {
    const previous = this._streamLatestValues.get(replayKey);
    this._streamLatestValues.delete(replayKey);
    if (previous !== undefined) {
      this._releaseReplayGenerationIfUnreferenced(previous.generationToken);
    }
  }

  private _releaseReplayGenerationIfUnreferenced(generationToken: ReplayGenerationToken): void {
    for (const replayEntry of this._streamLatestValues.values()) {
      if (replayEntry.generationToken === generationToken) return;
    }
    for (const producer of this._openProducers.values()) {
      if (producer.generationToken === generationToken && producer.generationToken.isLive) return;
    }
    this._liveReplayGenerations.delete(generationToken);
  }

  private async _callImpl(
    env: CallEnvelope,
    impl: unknown,
    startMs: number,
  ): Promise<ResultEnvelope> {
    const implObj = impl as Record<string, unknown>;
    const fn = implObj[env.member];

    if (typeof fn !== 'function') {
      return {
        ok: false,
        code: 'METHOD_NOT_FOUND',
        message: `[bridgekit] METHOD_NOT_FOUND: ${env.contractId}.${env.member}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      };
    }

    const contract = this._contracts.get(env.contractId);
    const methodDesc = contract?.descriptor.methods[env.member];

    // Decode params
    let params: unknown = env.payload;
    if (methodDesc && 'params' in methodDesc && methodDesc.params) {
      // t.* path: schema-driven decode
      const decoded = decodeInbound(methodDesc.params, env.payload, env, 'params');
      if (!decoded.ok) return decoded.error;
      params = decoded.value;
    }
    // Marker path: no params schema → pass-through (value already JSON-shaped)

    try {
      diagnostics.incrementCalls();
      const raw =
        params !== undefined
          ? await (fn as (p: unknown) => Promise<unknown>)(params)
          : await (fn as () => Promise<unknown>)();

      // Encode result
      let encoded: unknown = raw;
      if (methodDesc && 'result' in methodDesc && methodDesc.result) {
        // A void result keeps ignoring a stray return value (encodes to nothing).
        if (methodDesc.result.kind !== 'void') {
          const invalid = outboundValidationError(methodDesc.result, raw, env, 'result');
          if (invalid !== null) return invalid;
        }
        // t.* path: schema-driven encode
        encoded = encode(methodDesc.result, raw);
      } else if (raw !== undefined) {
        // Marker path: no schema → universal sanitize (strips undefined/functions)
        encoded = sanitizeAny(raw);
      }

      diagnostics.trace({
        op: 'invoke',
        contractId: env.contractId,
        member: env.member,
        scopeKey: JSON.stringify(env.scope),
        durationMs: Date.now() - startMs,
        side: 'js',
      });

      return { ok: true, value: encoded };
    } catch (err) {
      diagnostics.incrementErrors();
      diagnostics.trace({
        op: 'invoke.error',
        contractId: env.contractId,
        member: env.member,
        scopeKey: JSON.stringify(env.scope),
        durationMs: Date.now() - startMs,
        code: 'PROVIDER_ERROR',
        side: 'js',
      });
      return {
        ok: false,
        code: 'PROVIDER_ERROR',
        message: `[bridgekit] PROVIDER_ERROR in ${env.contractId}.${env.member}: ${String(err)}`,
        contractId: env.contractId,
        member: env.member,
        scope: env.scope,
      };
    }
  }
}
