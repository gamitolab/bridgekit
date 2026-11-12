// Runtime accessors the contract layer calls without importing the runtime.
//
// The contract entry stays side-effect free and React-free at import time. The runtime
// modules register what the contract hook needs when THEY load:
//   - runtime/bridgekit.ts            -> ambient scope
//   - runtime/defaultInstance(.native) -> default BridgeKitJs instance
//   - react/hooks.ts                   -> the React hook body and useProvide
// Importing the root entry (or `@gamitolab/bridgekit/react`) loads all of them, so
// getState() and the hook form stay synchronous in both module formats. When nothing is
// registered (an app that imports only `@gamitolab/bridgekit/contract`), runtimeFallback
// loads the runtime lazily where `require` exists (React Native / Metro, Node CommonJS);
// only pure Node ESM gets the clear "import the runtime entry" error.
//
// The slots live on globalThis (own symbol, not the default-instance registry) so a
// contract created by one module instance still sees the runtime when modules are
// re-evaluated (jest.resetModules / isolateModules) or loaded once as CJS and once as
// ESM. The latest registration wins.

import type { BridgeKitJs } from '../runtime/bridgekit';
import type { BridgeContract } from './contract';
import type { BridgeScope } from './protocol';
import { createBridgeError } from './protocol';
import { loadReactFallback, loadRuntimeFallback } from './runtimeFallback';

/** Body of the `Contract()` React hook, provided by the React layer. */
export type ContractHookImpl = (
  contract: BridgeContract<unknown>,
  scopeOverride: BridgeScope | undefined,
  selector: ((consumer: unknown) => unknown) | undefined,
) => unknown;

/** Body of `Contract.useProvide(impl)`, provided by the React layer. */
export type ContractUseProvideImpl = (
  contract: BridgeContract<unknown>,
  impl: Partial<unknown>,
  opts: { scope: BridgeScope } | undefined,
) => void;

export interface ReactBindings {
  useContract: ContractHookImpl;
  useProvide: ContractUseProvideImpl;
}

interface RuntimeAccessSlots {
  ambientScope?: () => BridgeScope;
  defaultInstance?: () => BridgeKitJs;
  react?: ReactBindings;
}

const SLOTS_SYMBOL = Symbol.for('com.bridgekit.runtimeAccess');
const GLOBAL_SCOPE: BridgeScope = { kind: 'global' };

function slots(): RuntimeAccessSlots {
  const g = globalThis as Record<symbol, unknown>;
  let s = g[SLOTS_SYMBOL] as RuntimeAccessSlots | undefined;
  if (s === undefined) {
    s = {};
    g[SLOTS_SYMBOL] = s;
  }
  return s;
}

function peekSlots(): RuntimeAccessSlots | undefined {
  return (globalThis as Record<symbol, unknown>)[SLOTS_SYMBOL] as RuntimeAccessSlots | undefined;
}

/** Registered by runtime/bridgekit.ts on load. */
export function registerAmbientScope(accessor: () => BridgeScope): void {
  slots().ambientScope = accessor;
}

/** Registered by runtime/defaultInstance(.native).ts on load. */
export function registerDefaultInstance(accessor: () => BridgeKitJs): void {
  slots().defaultInstance = accessor;
}

/** Registered by react/hooks.ts on load. */
export function registerReactBindings(bindings: ReactBindings): void {
  slots().react = bindings;
}

/**
 * Ambient scope for non-React callers. Without the runtime loaded nobody can have set
 * one (setAmbientScope lives in the runtime), so the global scope is exact.
 */
export function resolveAmbientScope(): BridgeScope {
  return peekSlots()?.ambientScope?.() ?? GLOBAL_SCOPE;
}

function notLoaded(contractId: string, what: string, hint: string): Error {
  return createBridgeError(
    'BRIDGE_NOT_READY',
    `[bridgekit] ${contractId}: ${what} needs the BridgeKit runtime, which is not loaded. ` +
      `In pure ES modules the '@gamitolab/bridgekit/contract' entry cannot load it lazily. ` +
      `Add \`import '@gamitolab/bridgekit';\` once at app start${hint}.`,
    { contractId },
  );
}

export function resolveDefaultInstance(contractId: string): BridgeKitJs {
  let accessor = peekSlots()?.defaultInstance;
  // Contract-entry-only apps (React Native, Node CJS): load the runtime lazily, as before.
  if (accessor === undefined && loadRuntimeFallback()) accessor = peekSlots()?.defaultInstance;
  if (accessor === undefined) {
    throw notLoaded(
      contractId,
      'getState() without a bridgekit argument',
      ', or pass a BridgeKitJs instance to getState(bridgekit)',
    );
  }
  return accessor();
}

export function resolveReactBindings(contractId: string, what: string): ReactBindings {
  let bindings = peekSlots()?.react;
  if (bindings === undefined && loadReactFallback()) bindings = peekSlots()?.react;
  if (bindings === undefined) {
    throw notLoaded(contractId, what, " (or '@gamitolab/bridgekit/react')");
  }
  return bindings;
}
