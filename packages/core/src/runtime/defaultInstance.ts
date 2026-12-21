// ---------------------------------------------------------------------------
// Default BridgeKitJs singleton — registered under Symbol.for('com.bridgekit.registry').
// Second copy throws in dev / warns in prod.
// ---------------------------------------------------------------------------

import { registerDefaultInstance } from '../contract/runtimeAccess';
import { BridgeKitJs } from './bridgekit';
import { isBridgeKitDev } from './env';
import { LoopbackTransport } from './loopbackTransport';

const REGISTRY_SYMBOL = Symbol.for('com.bridgekit.registry');
// Must match the version in packages/core/package.json.
const PACKAGE_VERSION = '0.3.0-alpha.6';

interface GlobalRegistry {
  instance: BridgeKitJs;
  version: string;
}

let _default: BridgeKitJs | null = null;

/**
 * Get or create the default BridgeKitJs instance (loopback-backed).
 * Lazy — no top-level side effects beyond module evaluation.
 */
export function getDefaultBridgeKit(): BridgeKitJs {
  if (_default !== null) return _default;

  const global = globalThis as Record<symbol, unknown>;

  if (global[REGISTRY_SYMBOL]) {
    const existing = global[REGISTRY_SYMBOL] as GlobalRegistry;
    const msg =
      `[bridgekit] Duplicate @gamitolab/bridgekit detected. ` +
      `Already loaded version: ${existing.version}, this copy: ${PACKAGE_VERSION}. ` +
      `Ensure @gamitolab/bridgekit is deduplicated in your bundle.`;
    if (isBridgeKitDev()) {
      throw new Error(msg);
    } else {
      console.warn(msg);
    }
    _default = existing.instance;
    return _default;
  }

  const transport = new LoopbackTransport();
  const instance = new BridgeKitJs(transport);
  instance.connect();

  const registry: GlobalRegistry = { instance, version: PACKAGE_VERSION };
  global[REGISTRY_SYMBOL] = registry;

  _default = instance;
  return _default;
}

// Contract.getState() without a bridgekit argument resolves this instance through
// runtimeAccess: loading the runtime entry is what makes it available.
registerDefaultInstance(getDefaultBridgeKit);
