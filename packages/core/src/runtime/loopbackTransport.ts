// ---------------------------------------------------------------------------
// LoopbackTransport — in-memory BridgeTransport where "native" == JS side.
// Enables full JS-provides + JS-consumes testing without any native layer.
// ---------------------------------------------------------------------------

import type { CallEnvelope, ResultEnvelope } from '../contract/protocol';
import { nextCorrelationId } from './correlationId';
import type { BridgeTransport, ConnectResult, JsDispatcher } from './transport';

// ---- stream/obs state -------------------------------------------------------

interface StreamEntry {
  onNext: (value: unknown) => void;
  onEnd: (end: ResultEnvelope) => void;
  epoch: number;
}

interface ObsEntry {
  onChange: (value: unknown) => void;
  contractId: string;
  member: string;
  scope: import('../contract/protocol').BridgeScope;
}

// ---- LoopbackTransport -----------------------------------------------------

export class LoopbackTransport implements BridgeTransport {
  private _dispatcher: JsDispatcher | null = null;
  private _epoch = 0;
  private _openStreams = new Map<string, StreamEntry>();
  private _obsEntries = new Map<string, ObsEntry>();
  private _streamCounter = 0;
  private _obsCounter = 0;

  // ---- connect -------------------------------------------------------------

  connect(dispatcher: JsDispatcher): ConnectResult {
    this._dispatcher = dispatcher;
    this._epoch++;
    return { epoch: this._epoch, snapshot: [], nativeProvided: [] };
  }

  get currentEpoch(): number {
    return this._epoch;
  }

  // ---- invoke --------------------------------------------------------------

  async invoke(env: CallEnvelope): Promise<ResultEnvelope> {
    const dispatcher = this._dispatcher;
    if (!dispatcher) {
      return {
        ok: false,
        code: 'BRIDGE_NOT_READY',
        message: '[bridgekit] BRIDGE_NOT_READY: no dispatcher connected',
      };
    }
    const tagged = { ...env, epoch: this._epoch };
    return dispatcher.onInvoke(tagged);
  }

  // ---- invokeSync ----------------------------------------------------------

  invokeSync(_env: CallEnvelope): ResultEnvelope {
    // Loopback cannot do true sync dispatch to async dispatcher.
    // Return BRIDGE_NOT_READY for sync ops in loopback context.
    return {
      ok: false,
      code: 'BRIDGE_NOT_READY',
      message:
        '[bridgekit] invokeSync is not supported in LoopbackTransport (JS cannot be called synchronously)',
    };
  }

  // ---- openStream ----------------------------------------------------------

  openStream(
    env: CallEnvelope,
    onNext: (value: unknown) => void,
    onEnd: (end: ResultEnvelope) => void,
  ): string {
    const streamId = `stream-${++this._streamCounter}-${nextCorrelationId()}`;
    this._openStreams.set(streamId, { onNext, onEnd, epoch: this._epoch });

    const dispatcher = this._dispatcher;
    if (!dispatcher) {
      onEnd({
        ok: false,
        code: 'BRIDGE_NOT_READY',
        message: '[bridgekit] BRIDGE_NOT_READY: no dispatcher connected',
      });
      return streamId;
    }

    const tagged = { ...env, epoch: this._epoch };
    dispatcher.onStreamOpen(tagged, streamId);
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
    const entry = this._openStreams.get(streamId);
    if (!entry) return; // logged no-op
    if (entry.epoch !== this._epoch) return;
    entry.onNext(value);
  }

  // ---- endFromJs -----------------------------------------------------------

  endFromJs(streamId: string, end: ResultEnvelope): void {
    const entry = this._openStreams.get(streamId);
    if (!entry) return;
    this._openStreams.delete(streamId);
    entry.onEnd(end);
  }

  // ---- stateRead -----------------------------------------------------------

  stateRead(env: CallEnvelope): ResultEnvelope {
    // Mirrors native stateRead (Router.kt stateRead -> okEnv(mapOf("v" to
    // value.valueOrNull())); Router.swift stateRead the same; StateStore.read returns
    // Initial(null) when nothing is stored; BridgeValue.valueOrNull returns lastKnown for
    // Replacing/Unprovided). So: always ok; the stored value; the last known value after
    // the provider went away; null when nothing was ever stored. Never CONTRACT_NOT_PROVIDED.
    // BRIDGE_NOT_READY before connect stands in for native's not-ready delegate.
    const dispatcher = this._dispatcher;
    if (!dispatcher) {
      return {
        ok: false,
        code: 'BRIDGE_NOT_READY',
        message: '[bridgekit] BRIDGE_NOT_READY: no dispatcher for stateRead',
      };
    }
    const key = `${env.contractId}|${JSON.stringify(env.scope)}|${env.member}`;
    const current = this._stateStore.get(key);
    if (current !== undefined) return { ok: true, value: current };
    const lastKnown = this._lastKnown.get(key);
    return { ok: true, value: lastKnown === undefined ? null : lastKnown };
  }

  // ---- stateObserve --------------------------------------------------------

  stateObserve(env: CallEnvelope, onChange: (value: unknown) => void): string {
    const obsId = `obs-${++this._obsCounter}`;
    this._obsEntries.set(obsId, {
      onChange,
      contractId: env.contractId,
      member: env.member,
      scope: env.scope,
    });
    // Deliver current value immediately if available
    const current = this._stateStore.get(
      `${env.contractId}|${JSON.stringify(env.scope)}|${env.member}`,
    );
    if (current !== undefined) {
      onChange(current);
    }
    return obsId;
  }

  // ---- stateUnobserve ------------------------------------------------------

  stateUnobserve(obsId: string): void {
    this._obsEntries.delete(obsId);
  }

  // ---- stateWrite ----------------------------------------------------------

  stateWrite(env: CallEnvelope): ResultEnvelope {
    const dispatcher = this._dispatcher;
    if (dispatcher) {
      const result = dispatcher.onStateWrite(env);
      if (!result.ok) return result;
    }
    const key = `${env.contractId}|${JSON.stringify(env.scope)}|${env.member}`;
    this._stateStore.set(key, env.payload);
    if (env.payload !== undefined) this._lastKnown.set(key, env.payload);
    // Notify all observers for this key
    for (const entry of this._obsEntries.values()) {
      if (
        entry.contractId === env.contractId &&
        entry.member === env.member &&
        JSON.stringify(entry.scope) === JSON.stringify(env.scope)
      ) {
        entry.onChange(env.payload);
      }
    }
    return { ok: true };
  }

  // ---- loopback state store (mirrors the "native side" state in loopback) ----

  private readonly _stateStore = new Map<string, unknown>();
  // Last value ever stored per key; survives the provider going away (native lastKnown).
  private readonly _lastKnown = new Map<string, unknown>();

  /** Called by BridgeKitJs when a JS provider sets state via Binding.setState */
  notifyStateChange(
    contractId: string,
    scope: import('../contract/protocol').BridgeScope,
    key: string,
    value: unknown,
  ): void {
    const storeKey = `${contractId}|${JSON.stringify(scope)}|${key}`;
    this._stateStore.set(storeKey, value);
    if (value !== undefined) this._lastKnown.set(storeKey, value);
    for (const entry of this._obsEntries.values()) {
      if (
        entry.contractId === contractId &&
        entry.member === key &&
        JSON.stringify(entry.scope) === JSON.stringify(scope)
      ) {
        entry.onChange(value);
      }
    }
  }

  // ---- BridgeTransport.pushProviderState (loopback path) -------------------

  /** BridgeTransport interface: delegates to notifyStateChange for loopback. */
  pushProviderState(
    contractId: string,
    scope: import('../contract/protocol').BridgeScope,
    key: string,
    value: unknown,
  ): void {
    this.notifyStateChange(contractId, scope, key, value);
  }

  // ---- BridgeTransport.announceProvided / announceUnprovided (loopback) ----

  /**
   * No-op in loopback: isProvided is resolved directly from the in-process
   * Registry (BridgeKitJs.isProvided checks registry.isProvided). Announcing
   * to a "native side" makes no sense when both sides share the same JS runtime.
   */
  announceProvided(_contractId: string, _scope: import('../contract/protocol').BridgeScope): void {
    // intentional no-op — loopback resolves readiness via the registry
  }

  /**
   * No-op in loopback: binding teardown is handled in-process by the Registry.
   */
  announceUnprovided(
    _contractId: string,
    _scope: import('../contract/protocol').BridgeScope,
  ): void {
    // intentional no-op — loopback resolves teardown via the registry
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
