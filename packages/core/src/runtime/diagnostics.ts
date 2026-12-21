// ---------------------------------------------------------------------------
// Diagnostics — dev-mode structured trace + counters.
// ---------------------------------------------------------------------------

import type { BridgeErrorCode } from '../contract/protocol';
import { isBridgeKitDev } from './env';

// ---- fire-dropped event ------------------------------------------------------

/**
 * A fire-and-forget (`Void`) call that did not reach a provider, or whose provider
 * failed. `Void` never throws or rejects to its caller; this event is how the
 * failure becomes observable in every build.
 */
export interface FireDroppedEvent {
  contractId: string;
  member: string;
  /** Why the fire was dropped (e.g. METHOD_NOT_FOUND, PROVIDER_ERROR, VALIDATION_FAILED). */
  code: BridgeErrorCode;
  message: string;
}

export type FireDroppedListener = (event: FireDroppedEvent) => void;

// ---- trace event -----------------------------------------------------------

export interface TraceEvent {
  op: string;
  contractId: string;
  member: string;
  scopeKey: string;
  durationMs: number;
  side: 'js';
  code?: string;
}

// ---- counters ---------------------------------------------------------------

interface Counters {
  calls: number;
  errors: number;
  firesDropped: number;
}

// ---- Open-stream counter ---------------------------------------------------
// Separate from Counters so it can be queried independently by dump().

// ---- DiagnosticsImpl -------------------------------------------------------

class DiagnosticsImpl {
  private _enabled: boolean = isBridgeKitDev();
  private _seq = 0;
  private _counters: Counters = { calls: 0, errors: 0, firesDropped: 0 };
  private _openStreams = 0;
  /** W3-4: cumulative count of stream items dropped due to bounded consumer queue. */
  private _streamDrops = 0;

  setEnabled(enabled: boolean): void {
    this._enabled = enabled;
  }

  trace(event: TraceEvent): void {
    if (!this._enabled) return;
    const seq = ++this._seq;
    console.debug('[bridgekit]', { seq, ...event });
  }

  incrementCalls(): void {
    this._counters.calls++;
  }

  incrementErrors(): void {
    this._counters.errors++;
  }

  incrementFiresDropped(): void {
    this._counters.firesDropped++;
  }

  private _fireDroppedListeners = new Set<FireDroppedListener>();

  /**
   * Observe every dropped fire-and-forget (`Void`) call, in every build.
   * Returns an unsubscribe function. A listener that throws is ignored.
   */
  onFireDropped(listener: FireDroppedListener): () => void {
    this._fireDroppedListeners.add(listener);
    return () => {
      this._fireDroppedListeners.delete(listener);
    };
  }

  /**
   * Report a dropped `Void` call: counts it, warns once per contract.member and code
   * (in every build, not only dev), and notifies `onFireDropped` listeners.
   * Never throws.
   */
  reportFireDropped(event: FireDroppedEvent): void {
    this._counters.firesDropped++;
    const key = `fire-dropped:${event.contractId}.${event.member}:${event.code}`;
    if (!this._warned.has(key)) {
      this._warned.add(key);
      try {
        // eslint-disable-next-line no-console
        console.warn(
          `[BridgeKit] fire ${event.contractId}.${event.member} dropped (${event.code}): ${event.message}`,
        );
      } catch {
        // A broken console must not make a Void call throw.
      }
    }
    for (const listener of Array.from(this._fireDroppedListeners)) {
      try {
        listener(event);
      } catch {
        // A throwing listener must not make a Void call throw.
      }
    }
  }

  incrementOpenStreams(): void {
    this._openStreams++;
  }

  decrementOpenStreams(): void {
    if (this._openStreams > 0) this._openStreams--;
  }

  /** Start tracking one stream consumer and return an idempotent finish callback. */
  trackOpenStream(): () => void {
    this.incrementOpenStreams();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.decrementOpenStreams();
    };
  }

  getOpenStreams(): number {
    return this._openStreams;
  }

  /** W3-4: Increment when an item is dropped from a bounded consumer queue. */
  incrementStreamDrops(): void {
    this._streamDrops++;
  }

  /** W3-4: Total items dropped across all bounded consumer queues since last reset(). */
  getStreamDrops(): number {
    return this._streamDrops;
  }

  getCounters(): Counters {
    return { ...this._counters };
  }

  /**
   * Emit a one-time dev-only warning. Guarded by `__DEV__` / NODE_ENV.
   * Each unique `key` is warned at most once per process lifetime.
   * Uses console.warn routed through diagnostics so callers never touch console directly.
   */
  private _warned = new Set<string>();

  warnOnce(key: string, message: string): void {
    if (!isBridgeKitDev()) return;
    if (this._warned.has(key)) return;
    this._warned.add(key);
    // eslint-disable-next-line no-console
    console.warn(`[BridgeKit] ${message}`);
  }

  /** Clear warned keys (for test isolation). */
  clearWarnings(): void {
    this._warned.clear();
  }

  reset(): void {
    this._seq = 0;
    this._counters = { calls: 0, errors: 0, firesDropped: 0 };
    this._openStreams = 0;
    this._streamDrops = 0;
    this._warned.clear();
  }
}

export const diagnostics = new DiagnosticsImpl();

/**
 * Enable/disable dev tracing. Default follows __DEV__ / NODE_ENV.
 */
export function setBridgeKitDevTracing(enabled: boolean): void {
  diagnostics.setEnabled(enabled);
}
