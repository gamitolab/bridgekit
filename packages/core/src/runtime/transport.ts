// ---------------------------------------------------------------------------
// BridgeTransport seam — frozen interface between JS runtime and transport layer.
// Slice C will implement a Nitro-backed transport; Slice B provides LoopbackTransport.
// ---------------------------------------------------------------------------

import type { BridgeScope, CallEnvelope, ResultEnvelope } from '../contract/protocol';

export type { BridgeScope };

// ---- snapshot types -------------------------------------------------------

export interface StateSnapshotEntry {
  contractId: string;
  key: string;
  scope: BridgeScope;
  value: unknown;
}

/**
 * Per-member hashes a native host declares for a contract it provides. Keys are the
 * ones `memberHashes(descriptor)` produces (`methods.x`, `streams.x`, `state.x`).
 * Absent when the host sent none (older hosts) or sent a malformed map.
 */
export type MemberHashes = Readonly<Record<string, string>>;

/**
 * Read a host `memberHashes` map as it arrives from the wire. Anything other than a
 * non-empty plain object whose values are all strings means "no member info" (undefined);
 * never throws. An empty map is the same as a missing one. The copy has a null prototype
 * so keys like `constructor` or `__proto__` are plain data.
 * Shared by NitroBridgeTransport and LoopbackTransport so both read the field identically.
 */
export function parseMemberHashes(raw: unknown): MemberHashes | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length === 0) return undefined;
  const out = Object.create(null) as Record<string, string>;
  for (const key of keys) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value !== 'string') return undefined;
    out[key] = value;
  }
  return Object.freeze(out);
}

export interface NativeProvidedEntry {
  contractId: string;
  scope: BridgeScope;
  memberHashes?: MemberHashes;
}

export interface ConnectResult {
  epoch: number;
  snapshot: StateSnapshotEntry[];
  nativeProvided: NativeProvidedEntry[];
}

/** A native `provide`/`unprovide` readiness delta may carry the host's member hashes. */
export type ReadinessEnvelope = CallEnvelope & { memberHashes?: MemberHashes };

// ---- JsDispatcher ---------------------------------------------------------

/**
 * What the JS side hands to the transport so the OTHER side can initiate.
 * Implementations must never let onInvoke reject — always resolve ResultEnvelope.
 */
export interface JsDispatcher {
  onInvoke(env: CallEnvelope): Promise<ResultEnvelope>;
  /** Start JS producer; push values via transport.emitFromJs */
  onStreamOpen(env: CallEnvelope, streamId: string): void;
  /** Dispose JS producer */
  onStreamClose(streamId: string, reason: string): void;
  /** Other side pushed a state change for a contract it provides */
  onStateWrite(env: CallEnvelope): ResultEnvelope;
}

// ---- BridgeTransport ------------------------------------------------------

export interface BridgeTransport {
  connect(dispatcher: JsDispatcher): ConnectResult;
  invoke(env: CallEnvelope): Promise<ResultEnvelope>;
  invokeSync(env: CallEnvelope): ResultEnvelope;
  openStream(
    env: CallEnvelope,
    onNext: (value: unknown) => void,
    onEnd: (end: ResultEnvelope) => void,
  ): string;
  closeStream(streamId: string): void;
  emitFromJs(streamId: string, value: unknown): void;
  endFromJs(streamId: string, end: ResultEnvelope): void;
  stateRead(env: CallEnvelope): ResultEnvelope;
  /**
   * Observe a provider state. Replay-latest: when the state currently holds a
   * value, `onChange` receives it on subscribe, then every later change.
   */
  stateObserve(env: CallEnvelope, onChange: (value: unknown) => void): string;
  stateUnobserve(obsId: string): void;
  stateWrite(env: CallEnvelope): ResultEnvelope;
  /**
   * Push a JS-provider state change to the other side.
   * Called by BridgeKitJs.provide() whenever binding.setState is invoked or
   * at provide()-time to seed the initial values.
   *
   * Loopback: routes through notifyStateChange (observers + stateStore).
   * Nitro: calls stateWrite with value wrapped in { v } per the wire rule so
   * the Kotlin Router.stateWrite → StateStore.writeFromJs path fires and any
   * native stateObserve / OutboundCaller.state() StateFlow emits.
   */
  pushProviderState(contractId: string, scope: BridgeScope, key: string, value: unknown): void;

  /**
   * Announce that a JS contract is now provided, independent of state.
   * Sent at BridgeKitJs.provide() time for ALL contracts (stateful or stateless)
   * through the same BridgeState.write channel, using op='provide'.
   *
   * Native side: Router.stateWrite branches on op='provide' → markJsProvided + unpark.
   * Loopback: no-op (isProvided is already true via the in-process registry).
   */
  announceProvided(contractId: string, scope: BridgeScope): void;

  /**
   * Announce that a JS contract is no longer provided.
   * Sent on binding teardown through BridgeState.write with op='unprovide'.
   *
   * Native side: Router.stateWrite branches on op='unprovide' → markJsContractsUnprovided.
   * Loopback: no-op (registry handles teardown in-process).
   */
  announceUnprovided(contractId: string, scope: BridgeScope): void;
}
