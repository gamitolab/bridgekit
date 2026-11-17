// BridgeKitJs — main JS-side bridge instance.
// Wires transport + dispatcher + registry + mirrors + typed proxy.

import {
  decode,
  decodeErrorPath,
  encode,
  readDroppedTopLevel,
  sanitizeAny,
  validate,
} from '../contract/codec';
import type { BridgeContract, BridgeStreamSource } from '../contract/contract';
import { isMarkerDescriptor } from '../contract/contract';
import type {
  BridgeError,
  BridgeScope,
  BridgeStreamSubscribeOptions,
  ResultEnvelope,
} from '../contract/protocol';
import { createBridgeError, isBridgeError } from '../contract/protocol';
import { registerAmbientScope } from '../contract/runtimeAccess';
import type { AnySchema } from '../contract/schema';
import { nextCorrelationId } from './correlationId';
import { diagnostics } from './diagnostics';
import { Dispatcher } from './dispatcher';
import { isBridgeKitDev } from './env';
import {
  invokeLocalAsync,
  invokeLocalFire,
  invokeLocalSync,
  openLocalStream,
} from './localInvoker';
import type { Binding } from './registry';
import { DEFAULT_READINESS_TIMEOUT_MS, GLOBAL_SCOPE, Registry, serializeScope } from './registry';
import type { StateMirror } from './stateMirror';
import { LocalStateMirror, MirrorRegistry, NativeReadinessMirror } from './stateMirror';
import type { BridgeTransport } from './transport';

/**
 * Validate outbound params against their schema before they are encoded (B-25).
 * Encode alone silently drops what does not fit (`[1, undefined, 3]` becomes `[1, 3]`),
 * so a mismatch throws VALIDATION_FAILED with the field path instead.
 * Runs on every outbound call: validate walks the value once and copies nothing.
 */
function _encodeValidatedParams(
  schema: AnySchema,
  params: unknown,
  contractId: string,
  member: string,
): unknown {
  const result = validate(schema, params);
  if (!result.ok) {
    throw createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] VALIDATION_FAILED: ${contractId}.${member} params ${result.message} at path "${result.path}"`,
      { contractId, member, details: { path: result.path } },
    );
  }
  return encode(schema, params);
}

/**
 * Encode method params for transport.
 * t.* path: validate, then schema-driven encode. Marker path (no params schema): deep-sanitize.
 */
function _encodePayload(
  methodDesc: import('../contract/contract').MethodDescriptor,
  params: unknown,
  contractId: string,
  member: string,
): unknown {
  if (params === undefined) return undefined;
  if ('params' in methodDesc && methodDesc.params) {
    return _encodeValidatedParams(methodDesc.params, params, contractId, member);
  }
  // Marker path: no schema → universal sanitize (strips undefined/functions)
  return sanitizeAny(params);
}

/**
 * Decode an inbound native method result against its schema, then validate it.
 * Validation runs on the inbound seam: wire skew is a production concern. A value
 * that fails to decode, or decodes but fails validate(), throws VALIDATION_FAILED
 * with the field path instead of a raw TypeError or a silently coerced value.
 */
/** Whether a top-level value of this schema may legitimately be absent (void, optional). */
function _mayBeAbsent(schema: AnySchema): boolean {
  return schema.kind === 'void' || schema.kind === 'optional';
}

/**
 * The result value of a successful envelope. A missing value is a provider nil the iOS
 * Nitro seam dropped: it reads as null when the schema admits null. Otherwise a
 * non-void, non-optional result must carry a value; undefined means the provider
 * encoded nothing, likely a codegen mismatch.
 */
function _readResultValue(
  schema: AnySchema,
  value: unknown,
  contractId: string,
  member: string,
): unknown {
  const read = readDroppedTopLevel(schema, value);
  if (read === undefined && !_mayBeAbsent(schema)) {
    throw createBridgeError(
      'INCOMPATIBLE_CONTRACT',
      `[bridgekit] provider returned no value for member '${member}' (contractId: ${contractId}) — likely a codegen/contract mismatch`,
    );
  }
  return read;
}

function _decodeAndValidateInbound(
  schema: AnySchema,
  value: unknown,
  contractId: string,
  member: string,
  scope: BridgeScope,
): unknown {
  let decoded: unknown;
  try {
    decoded = decode(schema, value);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    const path = decodeErrorPath(error) ?? '';
    throw createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] VALIDATION_FAILED: ${contractId}.${member} result decode failed at path "${path}": ${cause}`,
      { contractId, member, scope, details: { path, cause } },
    );
  }
  const result = validate(schema, decoded);
  if (!result.ok) {
    throw createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] VALIDATION_FAILED: ${contractId}.${member} result ${result.message} at path "${result.path}"`,
      { contractId, member, scope, details: { path: result.path } },
    );
  }
  return decoded;
}

function _encodeStateValue(
  schema: AnySchema,
  value: unknown,
  contractId: string,
  member: string,
): unknown {
  if (value === undefined) {
    throw createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] setState VALIDATION_FAILED: ${contractId}.${member} top-level undefined is reserved for provider removal`,
      { contractId, member, details: { path: '' } },
    );
  }
  const result = validate(schema, value);
  if (!result.ok) {
    throw createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] setState VALIDATION_FAILED: ${contractId}.${member} ${result.message} at path "${result.path}"`,
      { contractId, member, details: { path: result.path } },
    );
  }
  try {
    return encode(schema, value);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw createBridgeError(
      'VALIDATION_FAILED',
      `[bridgekit] setState VALIDATION_FAILED: ${contractId}.${member} encode failed: ${cause}`,
      { contractId, member, details: { cause } },
    );
  }
}

function _encodeBridgeError(
  err: unknown,
  contractId: string,
  member: string,
  scope: BridgeScope,
): BridgeError {
  // Outbound validation already produced a typed error; keep its code.
  if (isBridgeError(err, 'VALIDATION_FAILED')) return err;
  const message = err instanceof Error ? err.message : String(err);
  return createBridgeError(
    'INCOMPATIBLE_CONTRACT',
    `[bridgekit] INCOMPATIBLE_CONTRACT: ${contractId}.${member} payload encode failed: ${message}`,
    { contractId, member, scope, details: { cause: message } },
  );
}

/**
 * Encode stream params for transport.
 * t.* path: schema-driven encode. Marker path: deep-sanitize.
 */
function _encodeStreamPayload(
  streamDesc: import('../contract/contract').StreamDescriptor,
  params: unknown,
  contractId: string,
  member: string,
): unknown {
  if (params === undefined) return undefined;
  if ('params' in streamDesc && streamDesc.params) {
    return _encodeValidatedParams(streamDesc.params, params, contractId, member);
  }
  return sanitizeAny(params);
}

/**
 * Wraps a BridgeStreamSource to track active subscription count in diagnostics.
 */
function wrapStreamSourceWithDiagnostics(
  source: BridgeStreamSource<unknown>,
  localTerminalContext?: { contractId: string; member: string },
): BridgeStreamSource<unknown> {
  const settledAwareSource = source as BridgeStreamSource<unknown> & {
    _isSettled?: () => boolean;
  };
  return {
    subscribe(cb: (v: unknown) => void, options?: BridgeStreamSubscribeOptions): () => void {
      const finish = diagnostics.trackOpenStream();
      const unsub = source.subscribe(cb, {
        onError(error) {
          finish();
          try {
            options?.onError?.(error);
          } catch (callbackError) {
            if (localTerminalContext === undefined) throw callbackError;
            diagnostics.incrementErrors();
            const message =
              callbackError instanceof Error ? callbackError.message : String(callbackError);
            diagnostics.warnOnce(
              `local-stream-callback:${localTerminalContext.contractId}:${localTerminalContext.member}:onError`,
              `local stream ${localTerminalContext.contractId}.${localTerminalContext.member} onError callback threw: ${message}`,
            );
          }
        },
        onComplete() {
          finish();
          try {
            options?.onComplete?.();
          } catch (callbackError) {
            if (localTerminalContext === undefined) throw callbackError;
            diagnostics.incrementErrors();
            const message =
              callbackError instanceof Error ? callbackError.message : String(callbackError);
            diagnostics.warnOnce(
              `local-stream-callback:${localTerminalContext.contractId}:${localTerminalContext.member}:onComplete`,
              `local stream ${localTerminalContext.contractId}.${localTerminalContext.member} onComplete callback threw: ${message}`,
            );
          }
        },
      });
      return () => {
        finish();
        unsub();
      };
    },
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      if (settledAwareSource._isSettled?.() === true) {
        return source[Symbol.asyncIterator]();
      }
      const finish = diagnostics.trackOpenStream();
      const iter = source[Symbol.asyncIterator]();
      return {
        next(): Promise<IteratorResult<unknown>> {
          return iter.next().then(
            (result) => {
              if (result.done) finish();
              return result;
            },
            (error) => {
              finish();
              throw error;
            },
          );
        },
        return(value?: unknown): Promise<IteratorResult<unknown>> {
          finish();
          return iter.return
            ? iter.return(value)
            : Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

// ---- Ambient scope --------------------------------------------------------

let _ambientScope: BridgeScope = GLOBAL_SCOPE;

export function setAmbientScope(scope: BridgeScope): void {
  _ambientScope = scope;
}

export function getAmbientScope(): BridgeScope {
  return _ambientScope;
}

// The contract layer reads the ambient scope through runtimeAccess (it never imports
// the runtime), so getState() honours setAmbientScope in both module formats.
registerAmbientScope(getAmbientScope);

// ---- BridgeCallOpts -------------------------------------------------------

/**
 * Per-call options for an Async member.
 *
 * `signal` is JS-side only: aborting rejects the returned promise with CANCELLED and
 * releases the JS bookkeeping (abort listener, timeout timer), but nothing is sent to
 * the provider, which keeps running. Its late result, success or failure, is
 * discarded without an unhandled rejection. An already-aborted signal rejects at
 * once and the call never reaches the provider.
 */
export interface BridgeCallOpts {
  timeoutMs?: number | null;
  signal?: AbortSignal;
}

interface ProviderRecord<TShape = unknown> {
  contract: BridgeContract<TShape>;
  impl: Partial<TShape>;
  scope: BridgeScope;
  binding: Binding | null;
  facade: ProviderFacade | null;
  stateValues: Map<string, unknown>;
}

type ProviderFacade = Binding & { _replaceBinding(binding: Binding): void };

function createProviderFacade(binding: Binding): ProviderFacade {
  let current = binding;
  return {
    contractId: binding.contractId,
    scope: binding.scope,
    scopeKey: binding.scopeKey,
    impl: binding.impl,
    get isLive() {
      return current.isLive;
    },
    set isLive(value: boolean) {
      current.isLive = value;
    },
    setState(key: string, value: unknown) {
      current.setState(key, value);
    },
    close(reason?: 'replacing' | 'final') {
      current.close(reason);
    },
    _replaceBinding(next: Binding) {
      current = next;
    },
  };
}

function candidateScopeKeys(scope: BridgeScope): string[] {
  // Keep in sync with Registry._candidateScopeKeys. Duplicated here to avoid
  // pushing registry-private fallback resolution into the BridgeKit facade layer.
  if (scope.kind === 'instance') {
    return [
      serializeScope(scope),
      serializeScope({ kind: 'feature', feature: scope.feature }),
      'global',
    ];
  }
  if (scope.kind === 'feature') return [serializeScope(scope), 'global'];
  return ['global'];
}

// ---- BridgeKitJs ----------------------------------------------------------

export class BridgeKitJs {
  readonly registry: Registry;
  readonly nativeReadiness: NativeReadinessMirror;
  private readonly _mirrors: MirrorRegistry;
  private readonly _dispatcher: Dispatcher;
  private readonly _contracts = new Map<string, BridgeContract<unknown>>();
  private readonly _providerRecords = new Map<string, ProviderRecord>();
  private _epoch = 0;
  private _connected = false;
  private _closingForEpochSwap = false;
  private _replayingProviders = false;
  private readonly _readinessVersionByScope = new Map<string, number>();

  constructor(private readonly _transport: BridgeTransport) {
    this.registry = new Registry();
    this.nativeReadiness = new NativeReadinessMirror();
    this._mirrors = new MirrorRegistry(
      (contractId, scope) =>
        this.registry.isProvided(contractId, scope) ||
        this.nativeReadiness.isProvided(contractId, scope),
    );
    this._dispatcher = new Dispatcher(this.registry, this._contracts, {
      nativeReadiness: this.nativeReadiness,
      getEpoch: () => this._epoch,
    });
    this.registry.onReadinessChange((event) => {
      this._bumpReadinessVersion(event.contractId, serializeScope(event.scope));
    });
    this.nativeReadiness.subscribe((record) => {
      this._bumpReadinessVersion(record.contractId, record.scopeKey);
      if (!record.provided) this._mirrors.settleGone(record.contractId);
    });
  }

  private _bumpReadinessVersion(contractId: string, scopeKey: string): void {
    const key = `${contractId}|${scopeKey}`;
    this._readinessVersionByScope.set(key, (this._readinessVersionByScope.get(key) ?? 0) + 1);
  }

  /**
   * Wire the dispatcher to the transport.
   * Call once on startup (or on reconnect / epoch-swap).
   *
   * On reconnect: tears down all prior-epoch state before re-wiring so no
   * producers, mirrors, or observers leak across epoch boundaries (W2-1).
   */
  connect(): void {
    const wasConnected = this._connected;
    const replayRecords = wasConnected ? Array.from(this._providerRecords.values()) : [];
    let quietDetached = new Set<string>();

    if (wasConnected) {
      // Reconnect: clean up prior-epoch resources before re-wiring.
      this._dispatcher.closeAllProducers();
      quietDetached = this._mirrors.detachAll({ notify: false });
      this._closingForEpochSwap = true;
      try {
        this.registry.closeAll('replacing');
      } finally {
        this._closingForEpochSwap = false;
      }
    }

    this._dispatcher.setTransport(this._transport);
    try {
      this._dispatcher.beginReadinessHydration();
      const result = this._transport.connect(this._dispatcher);
      this._epoch = result.epoch;
      this._connected = true;

      for (const entry of result.snapshot) {
        const stub = {
          descriptor: { id: entry.contractId, methods: {}, streams: {}, state: {} },
          hash: '',
        } as unknown as BridgeContract<unknown>;
        this._mirrors.getOrCreate(stub, entry.key, entry.scope, entry.value).hydrate(entry.value);
        quietDetached.delete(this._mirrors.keyFor(entry.contractId, entry.key, entry.scope));
      }

      this.nativeReadiness.hydrate(result.nativeProvided ?? []);
      this._dispatcher.endReadinessHydration();
    } catch (err) {
      this._dispatcher.abortReadinessHydration();
      throw err;
    }

    this._mirrors.attachAll(this._transport);

    this._replayingProviders = true;
    try {
      for (const record of replayRecords) {
        this.provide(record.contract, record.impl, { scope: record.scope });
      }
    } finally {
      this._replayingProviders = false;
    }
    for (const record of replayRecords) {
      if (!record.binding?.isLive) continue;
      for (const key of Object.keys(record.contract.descriptor.state)) {
        quietDetached.delete(
          this._mirrors.keyFor(record.contract.descriptor.id, key, record.scope),
        );
      }
    }
    this._mirrors.notifyNotProvided(quietDetached);
  }

  /**
   * Register a contract + implementation as a JS provider.
   */
  provide<TShape>(
    contract: BridgeContract<TShape>,
    impl: Partial<TShape>,
    opts?: { scope?: BridgeScope },
  ): Binding {
    const scope = opts?.scope ?? _ambientScope;
    const recordKey = `${contract.descriptor.id}|${serializeScope(scope)}`;
    let record = this._providerRecords.get(recordKey);
    const isReplay = this._replayingProviders;

    // JD2-001: pre-encode every initial wire value BEFORE mutating the contract
    // map, provider records, or registry. A failing encode must reject the
    // whole provide() atomically instead of leaving a live zombie binding and
    // partial pushes behind. Top-level undefined (valid for optional initials)
    // stays reserved for provider removal on the wire, so it is registered
    // locally but never pushed.
    const preserveReplayValues = isReplay && record !== undefined;
    const initialPushes: Array<{ key: string; value: unknown; transportValue: unknown }> = [];
    for (const [key, stateDesc] of Object.entries(contract.descriptor.state)) {
      const value =
        preserveReplayValues && record?.stateValues.has(key)
          ? record.stateValues.get(key)
          : 'initial' in stateDesc
            ? stateDesc.initial
            : undefined;
      if (value === undefined) {
        initialPushes.push({ key, value, transportValue: undefined });
        continue;
      }
      const transportValue =
        'value' in stateDesc && stateDesc.value
          ? _encodeStateValue(stateDesc.value, value, contract.descriptor.id, key)
          : value;
      initialPushes.push({ key, value, transportValue });
    }

    this._contracts.set(contract.descriptor.id, contract as BridgeContract<unknown>);
    const resetStateValues = (target: ProviderRecord) => {
      target.stateValues.clear();
      for (const [key, stateDesc] of Object.entries(contract.descriptor.state)) {
        target.stateValues.set(key, 'initial' in stateDesc ? stateDesc.initial : undefined);
      }
    };
    if (!record) {
      record = {
        contract: contract as BridgeContract<unknown>,
        impl: impl as Partial<unknown>,
        scope,
        binding: null,
        facade: null,
        stateValues: new Map(),
      };
      resetStateValues(record);
      this._providerRecords.set(recordKey, record);
    } else {
      record.contract = contract as BridgeContract<unknown>;
      record.impl = impl as Partial<unknown>;
      record.scope = scope;
      if (!isReplay) {
        resetStateValues(record);
        record.facade = null;
      }
    }
    const binding = this.registry.provide(contract, impl, { scope });
    record.binding = binding;

    const transport = this._transport;
    const wrappedBinding = binding as Binding & { _statePatched: boolean };
    if (!wrappedBinding._statePatched) {
      wrappedBinding._statePatched = true;
      const originalSetState = binding.setState.bind(binding);
      const originalClose = binding.close.bind(binding);

      binding.setState = (key: string, value: unknown) => {
        if (!binding.isLive && record.binding !== binding) return;
        const stateDesc = contract.descriptor.state[key];
        let transportValue = value;
        if (stateDesc !== undefined && 'value' in stateDesc && stateDesc.value) {
          transportValue = _encodeStateValue(stateDesc.value, value, contract.descriptor.id, key);
        }
        record.stateValues.set(key, value);
        originalSetState(key, value);
        transport.pushProviderState(contract.descriptor.id, scope, key, transportValue);
      };

      binding.close = (reason?: 'replacing' | 'final') => {
        // Capture live-ness BEFORE originalClose sets isLive=false.
        // A stale handle must NOT push unprovide side-effects that corrupt the live provider.
        const wasLive = binding.isLive;
        originalClose(reason);
        if (!wasLive) return; // stale close: no-op on transport
        if (this._closingForEpochSwap) {
          // Internal epoch swap: the provider record survives and is replayed into
          // the new epoch. Public close('replacing') below remains a real unregister.
          return;
        }
        record.binding = null;
        this._providerRecords.delete(recordKey);
        // "Provider gone" is the unprovide announcement alone: native moves the
        // contract's state to Replacing (observers get gone, last known kept) and then
        // Unprovided. No per-key write: `undefined` cannot cross a Nitro AnyMap.
        transport.announceUnprovided(contract.descriptor.id, scope);
        // Transport mirrors that cached `provided` while unobserved settle here, with no grace.
        this._mirrors.markUnprovided(contract as BridgeContract<unknown>, scope);
      };

      // Push preserved provider-owned state so reconnect replay keeps registry,
      // native transport, and existing local mirrors coherent across epochs.
      // Values and wire encodings were precomputed before any mutation (JD2-001).
      for (const { key, value, transportValue } of initialPushes) {
        record.stateValues.set(key, value);
        originalSetState(key, value);
        if (value === undefined) continue; // reserved for provider removal — never pushed
        transport.pushProviderState(contract.descriptor.id, scope, key, transportValue);
      }

      // Explicit provide announcement — covers stateless contracts that send no stateWrite.
      // Idempotent on the native side. Must come AFTER initial state pushes.
      transport.announceProvided(contract.descriptor.id, scope);
    }

    if (record.facade && isReplay) {
      record.facade._replaceBinding(binding);
    }
    if (!record.facade) {
      record.facade = createProviderFacade(binding);
    }

    return record.facade;
  }

  /**
   * Get a typed consumer proxy for a contract.
   */
  bridge<TShape>(contract: BridgeContract<TShape>, opts?: { scope?: BridgeScope }): TShape {
    this._contracts.set(contract.descriptor.id, contract as BridgeContract<unknown>);
    const scope = opts?.scope ?? _ambientScope;
    const desc = contract.descriptor;

    return new Proxy({} as object, {
      get: (_target, prop: string | symbol) => {
        if (typeof prop !== 'string') return undefined;
        // Methods
        const methodDesc = desc.methods[prop];
        if (methodDesc) {
          if (methodDesc.kind === 'fire') {
            return (params?: unknown) => {
              // --- LOCAL-FIRST: check registry before transport ---
              const localEntry = this.registry.resolve(desc.id, scope);
              if (localEntry) {
                invokeLocalFire(localEntry.binding.impl, prop, desc.id, params);
                return;
              }
              // --- FALL-THROUGH: transport path ---
              const dropFire = (code: BridgeError['code'], message: string) => {
                diagnostics.reportFireDropped({ contractId: desc.id, member: prop, code, message });
              };
              let payload: unknown;
              try {
                payload = _encodePayload(methodDesc, params, desc.id, prop);
              } catch (err) {
                const error = _encodeBridgeError(err, desc.id, prop, scope);
                dropFire(error.code, error.message);
                return;
              }
              const env = {
                op: 'invoke' as const,
                contractId: desc.id,
                member: prop,
                scope,
                payload,
                correlationId: nextCorrelationId(),
                epoch: this._epoch,
                contractHash: contract.hash,
              };
              let invocation: Promise<ResultEnvelope>;
              try {
                invocation = this._transport.invoke(env);
              } catch (err) {
                dropFire('PROVIDER_ERROR', `transport invoke threw: ${String(err)}`);
                return;
              }
              invocation.then(
                (res) => {
                  if (!res.ok) dropFire(res.code, res.message);
                },
                (err: unknown) => {
                  dropFire('PROVIDER_ERROR', `transport invoke rejected: ${String(err)}`);
                },
              );
            };
          }

          if (methodDesc.kind === 'querySync') {
            return (params?: unknown, _opts?: BridgeCallOpts) => {
              const localEntry = this.registry.resolve(desc.id, scope);
              if (localEntry) {
                return invokeLocalSync(localEntry.binding.impl, prop, desc.id, params);
              }
              let payload: unknown;
              try {
                payload = _encodePayload(methodDesc, params, desc.id, prop);
              } catch (err) {
                throw _encodeBridgeError(err, desc.id, prop, scope);
              }
              const env = {
                op: 'invokeSync' as const,
                contractId: desc.id,
                member: prop,
                scope,
                payload,
                correlationId: nextCorrelationId(),
                epoch: this._epoch,
                contractHash: contract.hash,
              };
              const result = this._transport.invokeSync(env);
              if (!result.ok) {
                throw createBridgeError(result.code, result.message, {
                  contractId: result.contractId,
                  member: result.member,
                  scope: result.scope,
                  details: result.details,
                });
              }
              if ('result' in methodDesc && methodDesc.result) {
                const schema = methodDesc.result;
                const value = _readResultValue(schema, result.value, desc.id, prop);
                return _decodeAndValidateInbound(schema, value, desc.id, prop, scope);
              }
              if (isMarkerDescriptor(methodDesc as unknown as Record<string, unknown>)) {
                if (result.value === undefined) {
                  throw createBridgeError(
                    'INCOMPATIBLE_CONTRACT',
                    `[bridgekit] provider returned no value for member '${prop}' (contractId: ${desc.id}) — likely a codegen/contract mismatch`,
                  );
                }
              }
              return result.value;
            };
          }

          // query
          return (...args: unknown[]) => {
            let params: unknown;
            let callOpts: BridgeCallOpts | undefined;
            if (methodDesc.params) {
              params = args[0];
              callOpts = args[1] as BridgeCallOpts | undefined;
            } else if (isMarkerDescriptor(methodDesc as unknown as Record<string, unknown>)) {
              // Marker: no params schema — distinguish params from opts heuristically.
              const firstArg = args[0];
              if (
                firstArg !== undefined &&
                firstArg !== null &&
                typeof firstArg === 'object' &&
                !('timeoutMs' in (firstArg as Record<string, unknown>)) &&
                !('signal' in (firstArg as Record<string, unknown>))
              ) {
                params = firstArg;
                callOpts = args[1] as BridgeCallOpts | undefined;
              } else {
                callOpts = firstArg as BridgeCallOpts | undefined;
              }
            } else {
              callOpts = args[0] as BridgeCallOpts | undefined;
            }

            const localEntry = this.registry.resolve(desc.id, scope);
            if (localEntry) {
              const timeoutMsLocal =
                callOpts?.timeoutMs !== undefined
                  ? callOpts.timeoutMs
                  : 'timeoutMs' in methodDesc
                    ? methodDesc.timeoutMs
                    : undefined;
              return invokeLocalAsync(localEntry.binding.impl, prop, desc.id, params, {
                timeoutMs: timeoutMsLocal,
                signal: callOpts?.signal,
              });
            }

            let payload: unknown;
            try {
              payload = _encodePayload(methodDesc, params, desc.id, prop);
            } catch (err) {
              return Promise.reject(_encodeBridgeError(err, desc.id, prop, scope));
            }

            const env = {
              op: 'invoke' as const,
              contractId: desc.id,
              member: prop,
              scope,
              payload,
              correlationId: nextCorrelationId(),
              epoch: this._epoch,
              contractHash: contract.hash,
            };

            const timeoutMs =
              callOpts?.timeoutMs !== undefined
                ? callOpts.timeoutMs
                : 'timeoutMs' in methodDesc
                  ? methodDesc.timeoutMs
                  : undefined;

            // An already-aborted signal never reaches native (AbortSignal is JS-side only).
            if (callOpts?.signal?.aborted) {
              return Promise.reject(
                createBridgeError(
                  'CANCELLED',
                  '[bridgekit] CANCELLED: AbortSignal already aborted',
                ),
              );
            }

            let invocation = this._transport.invoke(env);

            let timerId: ReturnType<typeof setTimeout> | undefined;
            let abortHandler: (() => void) | undefined;
            let abortSignal: AbortSignal | undefined;

            if (timeoutMs !== undefined && timeoutMs !== null) {
              invocation = Promise.race([
                invocation,
                new Promise<typeof invocation extends Promise<infer R> ? R : never>((_, reject) => {
                  timerId = setTimeout(
                    () =>
                      reject(
                        createBridgeError(
                          'TIMEOUT',
                          `[bridgekit] TIMEOUT: ${desc.id}.${prop} exceeded ${timeoutMs}ms`,
                        ),
                      ),
                    timeoutMs,
                  );
                }),
              ]);
            }

            if (callOpts?.signal) {
              const signal = callOpts.signal;
              abortSignal = signal;
              invocation = Promise.race([
                invocation,
                new Promise<typeof invocation extends Promise<infer R> ? R : never>((_, reject) => {
                  abortHandler = () =>
                    reject(
                      createBridgeError('CANCELLED', '[bridgekit] CANCELLED: AbortSignal aborted'),
                    );
                  signal.addEventListener('abort', abortHandler, { once: true });
                }),
              ]);
            }

            return invocation
              .finally(() => {
                if (timerId !== undefined) clearTimeout(timerId);
                if (abortSignal !== undefined && abortHandler !== undefined) {
                  abortSignal.removeEventListener('abort', abortHandler);
                }
              })
              .then((res) => {
                if (!res.ok) {
                  diagnostics.incrementErrors();
                  throw createBridgeError(res.code, res.message, {
                    contractId: res.contractId,
                    member: res.member,
                    scope: res.scope,
                    details: res.details,
                  });
                }
                if ('result' in methodDesc && methodDesc.result) {
                  const schema = methodDesc.result;
                  const value = _readResultValue(schema, res.value, desc.id, prop);
                  return _decodeAndValidateInbound(schema, value, desc.id, prop, scope);
                }
                if (isMarkerDescriptor(methodDesc as unknown as Record<string, unknown>)) {
                  if (res.value === undefined) {
                    throw createBridgeError(
                      'INCOMPATIBLE_CONTRACT',
                      `[bridgekit] provider returned no value for member '${prop}' (contractId: ${desc.id}) — likely a codegen/contract mismatch`,
                    );
                  }
                }
                return res.value;
              });
          };
        }

        // Streams
        const streamDesc = desc.streams[prop];
        if (streamDesc) {
          return (params?: unknown): BridgeStreamSource<unknown> => {
            const localEntry = this.registry.resolve(desc.id, scope);
            if (localEntry) {
              const localSource = openLocalStream(localEntry.binding.impl, prop, desc.id, params);
              return wrapStreamSourceWithDiagnostics(localSource, {
                contractId: desc.id,
                member: prop,
              });
            }

            let preOpenError: ReturnType<typeof _encodeBridgeError> | null = null;
            let env: Parameters<BridgeTransport['openStream']>[0] | null = null;
            try {
              env = {
                op: 'streamOpen' as const,
                contractId: desc.id,
                member: prop,
                scope,
                payload: _encodeStreamPayload(streamDesc, params, desc.id, prop),
                correlationId: nextCorrelationId(),
                epoch: this._epoch,
                contractHash: contract.hash,
                ...(streamDesc.latestOnly === true ? { latestOnly: true } : {}),
                ...(streamDesc.sticky === true ? { sticky: true } : {}),
              };
            } catch (err) {
              preOpenError = _encodeBridgeError(err, desc.id, prop, scope);
            }

            let streamId: string | null = null;
            let streamGeneration = 0;
            type StreamSubscriber = {
              onValue: (v: unknown) => void;
              options?: BridgeStreamSubscribeOptions;
            };
            type TerminalListener = (error: BridgeError | null) => void;
            const subscribers = new Set<StreamSubscriber>();
            const terminalListeners = new Set<TerminalListener>();
            let terminal: { error: BridgeError | null } | null = null;
            const capturedTransport = this._transport;

            const reportTerminalCallbackError = (kind: string, callbackError: unknown) => {
              diagnostics.incrementErrors();
              const message =
                callbackError instanceof Error ? callbackError.message : String(callbackError);
              diagnostics.warnOnce(
                `stream-terminal-callback:${desc.id}:${prop}:${kind}`,
                `stream ${desc.id}.${prop} ${kind} callback threw: ${message}`,
              );
            };

            const closeIfNeeded = () => {
              if (streamId !== null) {
                const id = streamId;
                streamId = null;
                streamGeneration++;
                capturedTransport.closeStream(id);
              }
            };

            const openIfNeeded = () => {
              if (preOpenError !== null || env === null) return;
              if (streamId !== null || terminal !== null) return;
              const generation = ++streamGeneration;
              // Set when a value fails to decode before openStream returned (synchronous
              // replay): streamId is not known yet, so the native stream is closed below.
              let closeAfterOpen = false;
              const openedId = capturedTransport.openStream(
                env,
                (value) => {
                  if (generation !== streamGeneration || terminal !== null) return;
                  let decoded = value;
                  if (streamDesc.value) {
                    try {
                      // {v: nil} reaches JS as {} through the iOS Nitro seam: missing is
                      // null when the schema admits it, and an error unless it may be absent.
                      const read = readDroppedTopLevel(streamDesc.value, value);
                      if (read === undefined && !_mayBeAbsent(streamDesc.value)) {
                        throw new TypeError('stream value is missing');
                      }
                      decoded = decode(streamDesc.value, read);
                    } catch (error) {
                      // Never throw out of the transport callback: end this session with a
                      // typed error and release the native stream.
                      const cause = error instanceof Error ? error.message : String(error);
                      const path = decodeErrorPath(error) ?? '';
                      if (streamId === null) closeAfterOpen = true;
                      else closeIfNeeded();
                      settleTerminal({
                        ok: false,
                        code: 'VALIDATION_FAILED',
                        message: `[bridgekit] VALIDATION_FAILED: ${desc.id}.${prop} stream value decode failed at path "${path}": ${cause}`,
                        contractId: desc.id,
                        member: prop,
                        scope,
                        details: { path, cause },
                      });
                      return;
                    }
                  }
                  for (const subscriber of subscribers) subscriber.onValue(decoded);
                },
                (end) => {
                  if (generation !== streamGeneration) return;
                  settleTerminal(end);
                },
              );
              if (closeAfterOpen) {
                capturedTransport.closeStream(openedId);
                return;
              }
              if (generation === streamGeneration && terminal === null) streamId = openedId;
            };

            const settleTerminal = (end: ResultEnvelope) => {
              if (terminal !== null) return;
              const error = end.ok
                ? null
                : createBridgeError(end.code, end.message, {
                    contractId: end.contractId ?? desc.id,
                    member: end.member ?? prop,
                    scope: end.scope ?? scope,
                    details: end.details,
                  });
              terminal = { error };
              if (error !== null) diagnostics.incrementErrors();
              streamId = null;

              const terminalSubscribers = Array.from(subscribers);
              const listeners = Array.from(terminalListeners);
              subscribers.clear();
              terminalListeners.clear();

              for (const subscriber of terminalSubscribers) {
                try {
                  if (error !== null) subscriber.options?.onError?.(error);
                  else subscriber.options?.onComplete?.();
                } catch (callbackError) {
                  reportTerminalCallbackError(
                    error !== null ? 'onError' : 'onComplete',
                    callbackError,
                  );
                }
              }
              for (const listener of listeners) {
                try {
                  listener(error);
                } catch (callbackError) {
                  reportTerminalCallbackError('iterator terminal', callbackError);
                }
              }
            };

            const notifyExistingTerminal = (options?: BridgeStreamSubscribeOptions) => {
              if (terminal === null) return false;
              try {
                if (terminal.error !== null) options?.onError?.(terminal.error);
                else options?.onComplete?.();
              } catch (callbackError) {
                reportTerminalCallbackError(
                  terminal.error !== null ? 'onError' : 'onComplete',
                  callbackError,
                );
              }
              return true;
            };

            const transportSource: BridgeStreamSource<unknown> & {
              _isSettled: () => boolean;
            } = {
              _isSettled: () => terminal !== null || preOpenError !== null,
              subscribe(
                cb: (v: unknown) => void,
                options?: BridgeStreamSubscribeOptions,
              ): () => void {
                if (notifyExistingTerminal(options)) return () => {};
                if (preOpenError !== null) {
                  diagnostics.incrementErrors();
                  if (isBridgeKitDev()) {
                    console.warn(
                      `[bridgekit] stream ${desc.id}.${prop} failed: ${preOpenError.message}`,
                    );
                  }
                  try {
                    options?.onError?.(preOpenError);
                  } catch (callbackError) {
                    reportTerminalCallbackError('onError', callbackError);
                  }
                  return () => {};
                }
                const subscriber = { onValue: cb, options };
                subscribers.add(subscriber);
                openIfNeeded();
                return () => {
                  subscribers.delete(subscriber);
                  if (subscribers.size === 0) {
                    closeIfNeeded();
                  }
                };
              },
              [Symbol.asyncIterator](): AsyncIterator<unknown> {
                if (preOpenError !== null) {
                  diagnostics.incrementErrors();
                  return {
                    next(): Promise<IteratorResult<unknown>> {
                      return Promise.reject(preOpenError);
                    },
                    return(): Promise<IteratorResult<unknown>> {
                      return Promise.resolve({ value: undefined, done: true });
                    },
                  };
                }
                // Bounded ring buffer with DROP_OLDEST backpressure.
                const QUEUE_CAPACITY = 64;
                const ringBuf = new Array<unknown>(QUEUE_CAPACITY);
                let head = 0; // index of next read
                let tail = 0; // index of next write
                let size = 0; // current item count
                const waiters: Array<{
                  resolve: (v: IteratorResult<unknown>) => void;
                  reject: (error: BridgeError) => void;
                }> = [];
                let closed = terminal !== null;
                let returned = false;
                let terminalError = terminal?.error ?? null;
                const iterSubscriber: StreamSubscriber = {
                  onValue(v: unknown) {
                    if (waiters.length > 0) {
                      const waiter = waiters.shift();
                      if (waiter) waiter.resolve({ value: v, done: false });
                    } else {
                      if (size === QUEUE_CAPACITY) {
                        // DROP_OLDEST: advance head to drop the oldest item
                        head = (head + 1) % QUEUE_CAPACITY;
                        diagnostics.incrementStreamDrops();
                      } else {
                        size++;
                      }
                      ringBuf[tail] = v;
                      tail = (tail + 1) % QUEUE_CAPACITY;
                    }
                  },
                };
                const iterTerminal: TerminalListener = (error) => {
                  closed = true;
                  terminalError = error;
                  if (error !== null) {
                    ringBuf.fill(undefined);
                    head = 0;
                    tail = 0;
                    size = 0;
                  }
                  subscribers.delete(iterSubscriber);
                  terminalListeners.delete(iterTerminal);
                  for (const waiter of waiters.splice(0)) {
                    if (error !== null) waiter.reject(error);
                    else waiter.resolve({ value: undefined, done: true });
                  }
                };
                if (terminal === null) {
                  subscribers.add(iterSubscriber);
                  terminalListeners.add(iterTerminal);
                  openIfNeeded();
                }
                return {
                  next(): Promise<IteratorResult<unknown>> {
                    if (returned) return Promise.resolve({ value: undefined, done: true });
                    if (terminalError !== null) return Promise.reject(terminalError);
                    if (size > 0) {
                      const value = ringBuf[head];
                      ringBuf[head] = undefined; // allow GC
                      head = (head + 1) % QUEUE_CAPACITY;
                      size--;
                      return Promise.resolve({ value, done: false });
                    }
                    if (closed) return Promise.resolve({ value: undefined, done: true });
                    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
                  },
                  return(): Promise<IteratorResult<unknown>> {
                    returned = true;
                    closed = true;
                    ringBuf.fill(undefined);
                    head = 0;
                    tail = 0;
                    size = 0;
                    subscribers.delete(iterSubscriber);
                    terminalListeners.delete(iterTerminal);
                    if (subscribers.size === 0) closeIfNeeded();
                    for (const waiter of waiters.splice(0)) {
                      waiter.resolve({ value: undefined, done: true });
                    }
                    return Promise.resolve({ value: undefined, done: true });
                  },
                };
              },
            };
            return wrapStreamSourceWithDiagnostics(transportSource);
          };
        }

        return undefined;
      },
    }) as unknown as TShape;
  }

  /**
   * Get a state mirror for a contract key.
   * Returns a LocalStateMirror for JS-local providers; transport-backed otherwise.
   */
  state(
    contract: BridgeContract<unknown>,
    key: string,
    scopeOverride?: BridgeScope,
  ): StateMirror<unknown> | LocalStateMirror<unknown> {
    this._contracts.set(contract.descriptor.id, contract as BridgeContract<unknown>);
    const stateDesc = contract.descriptor.state[key as string];
    // 'initial' in check distinguishes null (valid initial) from missing descriptor.
    const initial =
      stateDesc !== undefined && 'initial' in stateDesc ? stateDesc.initial : undefined;
    const scope = scopeOverride ?? _ambientScope;

    const localEntry = this.registry.resolve(contract.descriptor.id, scope);
    if (localEntry) {
      return new LocalStateMirror(this.registry, contract.descriptor.id, key, scope, initial);
    }

    const mirror = this._mirrors.getOrCreate(
      contract as BridgeContract<unknown>,
      key as string,
      scope,
      initial,
    ) as unknown as StateMirror<unknown>;
    if (this._connected) {
      mirror.attachTransport(this._transport);
    }
    return mirror;
  }

  /**
   * Check whether a contract is currently provided in the given scope.
   * Checks the JS-local registry first (no native round-trip needed).
   */
  isProvided(contract: BridgeContract<unknown>, opts?: { scope?: BridgeScope }): boolean {
    const scope = opts?.scope ?? _ambientScope;
    return (
      this.registry.isProvided(contract.descriptor.id, scope) ||
      this.nativeReadiness.isProvided(contract.descriptor.id, scope)
    );
  }

  /**
   * Await until a contract is provided in the given scope.
   *
   * Resolves immediately if already provided. Rejects with CONTRACT_NOT_PROVIDED
   * if no provider registers within the timeout window.
   */
  awaitProvided(
    contract: BridgeContract<unknown>,
    opts?: { scope?: BridgeScope; timeoutMs?: number },
  ): Promise<void> {
    const scope = opts?.scope ?? _ambientScope;
    if (this.isProvided(contract, { scope })) return Promise.resolve();

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribeRegistry: (() => void) | null = null;
      let unsubscribeNative: (() => void) | null = null;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        unsubscribeRegistry?.();
        unsubscribeNative?.();
        fn();
      };
      const check = () => {
        if (this.isProvided(contract, { scope })) {
          settle(resolve);
        }
      };

      unsubscribeRegistry = this.registry.onReadinessChange((event) => {
        if (event.contractId === contract.descriptor.id) check();
      });
      unsubscribeNative = this.nativeReadiness.subscribe((record) => {
        if (record.contractId === contract.descriptor.id) check();
      });
      timer = setTimeout(() => {
        settle(() => {
          reject(
            new Error(
              `[bridgekit] CONTRACT_NOT_PROVIDED: contract '${contract.descriptor.id}' not provided in scope ${serializeScope(scope)} within ${timeoutMs}ms`,
            ),
          );
        });
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      check();
    });
  }

  subscribeReadiness(
    contract: BridgeContract<unknown>,
    scope: BridgeScope,
    onStoreChange: () => void,
  ): () => void {
    const relevantScopeKeys = candidateScopeKeys(scope);
    const notifyIfRelevant = (contractId: string, scopeKey: string) => {
      if (contractId === contract.descriptor.id && relevantScopeKeys.includes(scopeKey)) {
        onStoreChange();
      }
    };
    const unsubscribeRegistry = this.registry.onReadinessChange((event) => {
      notifyIfRelevant(event.contractId, serializeScope(event.scope));
    });
    const unsubscribeNative = this.nativeReadiness.subscribe((record) => {
      notifyIfRelevant(record.contractId, record.scopeKey);
    });
    return () => {
      unsubscribeRegistry();
      unsubscribeNative();
    };
  }

  readinessSnapshot(contract: BridgeContract<unknown>, scope: BridgeScope): string {
    const contractId = contract.descriptor.id;
    const readinessVersion = candidateScopeKeys(scope)
      .map((scopeKey) => this._readinessVersionByScope.get(`${contractId}|${scopeKey}`) ?? 0)
      .join(',');
    return `${readinessVersion}:${this.isProvided(contract, { scope }) ? '1' : '0'}`;
  }

  /**
   * Dump current state for diagnostics.
   */
  dump(): {
    bindings: ReturnType<Registry['dump']>;
    mirrors: ReturnType<MirrorRegistry['dump']>;
    nativeReadiness: ReturnType<NativeReadinessMirror['dump']>;
    openStreams: number;
    streamDrops: number;
    counters: ReturnType<typeof diagnostics.getCounters>;
    epoch: number;
  } {
    return {
      bindings: this.registry.dump(),
      mirrors: this._mirrors.dump(),
      nativeReadiness: this.nativeReadiness.dump(),
      openStreams: diagnostics.getOpenStreams(),
      streamDrops: diagnostics.getStreamDrops(),
      counters: diagnostics.getCounters(),
      epoch: this._epoch,
    };
  }
}
