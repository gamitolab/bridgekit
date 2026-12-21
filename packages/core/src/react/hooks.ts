// React hooks for consuming and providing bridge contracts.

import type { ReactNode } from 'react';
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { BridgeContract } from '../contract/contract';
import { buildConsumer, createNullProtoRecord, isSafeMemberKey } from '../contract/contractHook';
import type { DerivedConsumer, MarkerContractInput } from '../contract/markers';
import type { BridgeScope } from '../contract/protocol';
import { registerReactBindings } from '../contract/runtimeAccess';
import type { BridgeCallOpts, BridgeKitJs } from '../runtime/bridgekit';
import { getDefaultBridgeKit } from '../runtime/defaultInstance';
import { diagnostics } from '../runtime/diagnostics';
import type { MirrorValue } from '../runtime/stateMirror';
import { DEFAULT_SCOPE, ScopeContext } from './ScopeContext';

// ---- No-provider warning helper -------------------------------------------

/**
 * Emits a ONE-TIME dev-only warning when a scoped hook runs without a
 * BridgeScopeProvider ancestor in the tree.
 *
 * Detection: the context value is identity-equal to DEFAULT_SCOPE (the createContext
 * default) AND the caller did not pass an explicit scope override via opts?.scope.
 *
 * @param contextScope  Value returned by useContext(ScopeContext)
 * @param hasExplicitScope  true when opts?.scope was provided by the caller
 * @param hookName  Hook name for the warning message
 */
function useWarnIfNoProvider(
  contextScope: BridgeScope,
  hasExplicitScope: boolean,
  hookName: string,
): void {
  const isDefault = contextScope === DEFAULT_SCOPE;
  const warnedRef = useRef(false);
  if (!warnedRef.current && isDefault && !hasExplicitScope) {
    warnedRef.current = true;
    diagnostics.warnOnce(
      `no-provider:${hookName}`,
      `${hookName} was called without a BridgeScopeProvider ancestor. ` +
        'Falling back to global scope. ' +
        'Wrap your component tree with <BridgeScopeProvider> to use isolated scopes.',
    );
  }
}

// ---- BridgeKit context -----------------------------------------------------

const BridgeKitContext = createContext<BridgeKitJs | null>(null);

/** @internal Shared context resolver for generated contract hooks. */
export function useBridgeKit(): BridgeKitJs {
  return useContext(BridgeKitContext) ?? getDefaultBridgeKit();
}

/** @internal Shared readiness subscription for generated contract hooks. */
export function useReadinessSignal(
  bk: BridgeKitJs,
  contract: BridgeContract<unknown>,
  scope: BridgeScope,
): string {
  return useSyncExternalStore(
    // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — scope fields are the stable deps
    useCallback(
      (onStoreChange) => bk.subscribeReadiness(contract, scope, onStoreChange),
      [bk, contract, scope.kind, scope.feature, scope.instance],
    ),
    () => bk.readinessSnapshot(contract, scope),
    () => bk.readinessSnapshot(contract, scope),
  );
}

// ---- BridgeScopeProvider ---------------------------------------------------

interface BridgeScopeProviderProps {
  feature?: string;
  instance?: string;
  children: ReactNode;
}

export interface BridgeKitProviderProps {
  bridgeKit: BridgeKitJs;
  children: ReactNode;
}

/**
 * Provides a BridgeKitJs instance to every hook below it: `Contract()`, `Contract(selector)`,
 * `useProvide`, `useBridge`, `useBridgeState`, `useBridgeReady`, `useProvideBridge` and
 * `BridgeScopeProvider`. Without it they use the default instance.
 *
 * Mock mode: an app can run without a native host (a demo build, a design review, an
 * e2e seam) by rendering its tree under a provider whose instance holds fake providers.
 *
 * @example
 * ```tsx
 * import { BridgeKitProvider, createTestBridge } from '@gamitolab/bridgekit';
 *
 * const { bridgekit } = createTestBridge();
 * const host = bridgekit.provide(AmetllerHost, {
 *   getAccessToken: async () => ({ token: 'mock-token' }),
 *   trackEvent: () => {},
 * });
 * host.setState('session', { loggedIn: true });
 *
 * export function MockApp() {
 *   return (
 *     <BridgeKitProvider bridgeKit={bridgekit}>
 *       <App />
 *     </BridgeKitProvider>
 *   );
 * }
 * ```
 *
 * Imperative callers pass the same instance explicitly: `AmetllerHost.getState(bridgekit)`.
 */
export function BridgeKitProvider({ bridgeKit, children }: BridgeKitProviderProps): ReactNode {
  return createElement(BridgeKitContext.Provider, { value: bridgeKit }, children);
}

/**
 * Provides BridgeKit scope for the subtree via React Context.
 * Any useBridge / useProvideBridge / useBridgeState calls below inherit this scope.
 *
 * Nested providers are fully isolated — no cross-talk between sibling subtrees.
 */
export function BridgeScopeProvider({
  feature,
  instance,
  children,
}: BridgeScopeProviderProps): ReactNode {
  const bridgeKit = useBridgeKit();
  const scope: BridgeScope = useMemo(
    () =>
      instance
        ? { kind: 'instance', feature, instance }
        : feature
          ? { kind: 'feature', feature }
          : { kind: 'global' },
    [feature, instance],
  );

  return createElement(
    ScopeContext.Provider,
    { value: scope },
    createElement(BridgeKitContext.Provider, { value: bridgeKit }, children),
  );
}

// ---- useBridge -------------------------------------------------------------

/**
 * Returns a stable typed proxy for a contract's methods and streams.
 * The proxy is stable across renders — safe to destructure.
 * State is not on this proxy: read it with `useBridgeState`, `Contract()` or
 * `Contract.getState()`.
 */
export function useBridge<TShape>(
  contract: BridgeContract<TShape>,
  opts?: { scope?: BridgeScope },
): Omit<TShape, 'state'> {
  const bk = useBridgeKit();
  const contextScope = useContext(ScopeContext);
  const scope = opts?.scope ?? contextScope;
  useWarnIfNoProvider(contextScope, opts?.scope !== undefined, 'useBridge');
  useReadinessSignal(bk, contract as BridgeContract<unknown>, scope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — scope fields are the stable deps
  return useMemo(
    () => bk.bridge(contract, { scope }),
    [bk, contract, scope.kind, scope.feature, scope.instance],
  );
}

// ---- useProvideBridge -------------------------------------------------------

/**
 * Register a contract implementation on mount; close('final') on unmount.
 * StrictMode-safe: double-mount supersedes the first registration harmlessly.
 * Impl captured latest via ref — re-renders don't re-register.
 *
 * Effect is keyed by scope identity so switching scope closes the old registration
 * and opens a new one. The impl ref is snapshotted at effect time (post-commit)
 * to avoid exposing a speculative concurrent-render value to bridge callers.
 */
export function useProvideBridge<TShape>(
  contract: BridgeContract<TShape>,
  impl: Partial<TShape>,
  opts?: { scope?: BridgeScope },
): void {
  const bk = useBridgeKit();
  const contextScope = useContext(ScopeContext);
  const scope = opts?.scope ?? contextScope;
  useWarnIfNoProvider(contextScope, opts?.scope !== undefined, 'useProvideBridge');

  const implRef = useRef<Partial<TShape>>(impl);

  // Update ref during render so it always holds the latest impl.
  // Updating a ref during render is safe — synchronous, no side effects on other
  // components, and avoids the extra render cycle of a no-deps effect.
  implRef.current = impl;

  const scopeKind = scope.kind;
  const scopeFeature = (scope as { feature?: string }).feature;
  const scopeInstance = (scope as { instance?: string }).instance;

  // Keyed by scope identity so a scope change triggers close+re-register.
  // Provider registration is an external-system side effect — useEffect is correct here.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — scope fields are the stable deps
  useEffect(() => {
    // Snapshot implRef.current at effect time (post-commit) so the Proxy delegates
    // to the committed impl, not a speculative value from an aborted render.
    const registrationRef = implRef;

    const proxyImpl = new Proxy({} as Partial<TShape>, {
      get(_t, prop: string) {
        const current = registrationRef.current as Record<string, unknown>;
        return current[prop];
      },
    });
    const binding = bk.provide(contract, proxyImpl, { scope });
    return () => {
      binding.close('final');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bk, contract, scopeKind, scopeFeature, scopeInstance]);
}

// ---- useBridgeState --------------------------------------------------------

/**
 * Subscribe to a contract's state key.
 * Returns { value, status }.
 */
export function useBridgeState<TShape, K extends string>(
  contract: BridgeContract<TShape>,
  key: K,
  opts?: { scope?: BridgeScope },
): MirrorValue<unknown> {
  const bk = useBridgeKit();
  const contextScope = useContext(ScopeContext);
  const scope = opts?.scope ?? contextScope;
  useWarnIfNoProvider(contextScope, opts?.scope !== undefined, 'useBridgeState');
  const readinessSignal = useReadinessSignal(bk, contract as BridgeContract<unknown>, scope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — scope fields are the stable deps
  const mirror = useMemo(
    () => bk.state(contract as BridgeContract<unknown>, key, scope),
    [bk, contract, key, scope.kind, scope.feature, scope.instance, readinessSignal],
  );

  return useSyncExternalStore(
    useCallback((onStoreChange) => mirror.subscribe(() => onStoreChange()), [mirror]),
    () => mirror.get(),
    () => mirror.get(),
  );
}

// ---- useBridgeReady --------------------------------------------------------

/**
 * Reactive boolean: true when the contract is provided in the given scope.
 * Re-evaluates when scope changes; initial state is derived at render time.
 */
export function useBridgeReady<TShape>(
  contract: BridgeContract<TShape>,
  opts?: { scope?: BridgeScope },
): boolean {
  const bk = useBridgeKit();
  const contextScope = useContext(ScopeContext);
  const scope = opts?.scope ?? contextScope;
  useReadinessSignal(bk, contract as BridgeContract<unknown>, scope);

  return bk.isProvided(contract as BridgeContract<unknown>, { scope });
}

// ---- Contract() hook body ----------------------------------------------------

/**
 * @internal Body of the `Contract()` / `Contract(selector)` React hook. The contract
 * layer cannot import React, so this module registers it (below) and the contract hook
 * calls it through runtimeAccess. Snapshot of methods, streams and state handles that
 * re-renders when a state mirror emits or readiness changes.
 */
function useContractConsumer<T extends MarkerContractInput>(
  contract: BridgeContract<unknown>,
  scopeOverride: BridgeScope | undefined,
  selector: ((c: DerivedConsumer<T>) => unknown) | undefined,
): unknown {
  const bk = useBridgeKit();

  const contextScope = useContext(ScopeContext);
  const scope = scopeOverride ?? contextScope;
  const readinessSignal = useReadinessSignal(bk, contract, scope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — scope fields and the readiness signal are the deps
  const mirrors = useMemo(() => {
    const desc = contract.descriptor;
    const result = createNullProtoRecord<ReturnType<BridgeKitJs['state']>>();
    for (const key of Object.keys(desc.state)) {
      if (!isSafeMemberKey(key)) continue;
      result[key] = bk.state(contract, key, scope);
    }
    return result;
  }, [bk, contract, scope.kind, scope.feature, scope.instance, readinessSignal]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — scope fields are the stable deps
  const proxy = useMemo(
    () => bk.bridge(contract, { scope }) as Record<string, unknown>,
    [bk, contract, scope.kind, scope.feature, scope.instance],
  );

  // useSyncExternalStore requires getSnapshot to return a referentially stable value
  // until the store changes (new object every call would loop). Cache is invalidated
  // when a mirror emits or when proxy/mirrors identity changes.
  const cacheRef = useRef<{ deps: unknown; dirty: boolean; snap: DerivedConsumer<T> | null }>({
    deps: null,
    dirty: true,
    snap: null,
  });

  // Fan-out over all state mirrors; mark dirty before notifying so getSnapshot rebuilds.
  const subscribe = useCallback(
    (onStoreChange: () => void): (() => void) => {
      const unsubs = Object.values(mirrors).map((mirror) =>
        mirror.subscribe(() => {
          cacheRef.current.dirty = true;
          onStoreChange();
        }),
      );
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [mirrors],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — same deps as before the move
  const getSnapshot = useCallback((): DerivedConsumer<T> => {
    const cache = cacheRef.current;
    const depsKey = { proxy, mirrors };
    const depsChanged =
      cache.deps === null ||
      (cache.deps as { proxy: unknown; mirrors: unknown }).proxy !== proxy ||
      (cache.deps as { proxy: unknown; mirrors: unknown }).mirrors !== mirrors;
    if (cache.snap !== null && !cache.dirty && !depsChanged) {
      return cache.snap;
    }

    const built = buildConsumer<T>(bk, contract, scope, proxy);
    cache.snap = built;
    cache.deps = depsKey;
    cache.dirty = false;
    return built;
  }, [bk, scope, proxy, mirrors]);

  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (selector === undefined) return snap;
  return selector(snap);
}

// Loading the React layer (root entry, native entry or '@gamitolab/bridgekit/react')
// makes the contract hook form and Contract.useProvide() work.
registerReactBindings({
  useContract: useContractConsumer as (
    contract: BridgeContract<unknown>,
    scopeOverride: BridgeScope | undefined,
    selector: ((consumer: unknown) => unknown) | undefined,
  ) => unknown,
  useProvide: (contract, impl, opts) => useProvideBridge(contract, impl, opts),
});

export type { BridgeCallOpts };
