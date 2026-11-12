// buildContractHook — creates the ContractHook wrapper for any BridgeContract.
// Callable as a React hook (full snapshot) or hook(selector) for a slice.
// Statics: getState(bridgekit?), scoped(), useProvide(), id, hash, descriptor, $descriptor, $contract.

import type { BridgeKitJs } from '../runtime/bridgekit';
import type { BridgeContract } from './contract';
import { memberHashes } from './hash';
import type {
  ConsumerMembers,
  ContractHook,
  DerivedConsumer,
  MarkerContractInput,
  ScopeArg,
  StateHandle,
} from './markers';
import type { BridgeScope } from './protocol';

function isSafeMemberKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function createNullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

// A state handle resolves its mirror on every read instead of binding one at build
// time: bk.state() returns a LocalStateMirror while a JS provider is registered and the
// transport mirror otherwise, so a handle taken before the provider registers must
// still see it. subscribe() re-binds on readiness changes, the way the hooks re-resolve
// on their readiness signal, and calls cb with the value after re-binding.
function buildStateHandle(
  bk: BridgeKitJs,
  contract: BridgeContract<unknown>,
  key: string,
  scope: BridgeScope,
): StateHandle<unknown> {
  const resolve = () => bk.state(contract, key, scope);
  const read = () => resolve().readThrough(bk.isProvided(contract, { scope }));
  return {
    // readThrough(): cached snapshot while observed; otherwise status comes from
    // readiness and a provided contract costs one sync stateRead.
    get: () => read().value,
    status: () => read().status,
    subscribe: (cb: (v: unknown) => void) => {
      let mirror = resolve();
      let unsubMirror = mirror.subscribe((mv) => cb(mv.value));
      let active = true;
      const unsubReadiness = bk.subscribeReadiness(contract, scope, () => {
        if (!active) return;
        const next = resolve();
        if (next === mirror) return;
        unsubMirror();
        mirror = next;
        unsubMirror = mirror.subscribe((mv) => cb(mv.value));
        cb(mirror.get().value);
      });
      return () => {
        if (!active) return;
        active = false;
        unsubReadiness();
        unsubMirror();
      };
    },
  };
}

// Local member hashes per contract, computed once (memberHashes walks the descriptor).
const localMemberHashes = new WeakMap<BridgeContract<unknown>, Record<string, string>>();

function memberKey(contract: BridgeContract<unknown>, member: string): string | undefined {
  const desc = contract.descriptor;
  if (Object.hasOwn(desc.methods, member)) return `methods.${member}`;
  if (Object.hasOwn(desc.streams, member)) return `streams.${member}`;
  if (Object.hasOwn(desc.state, member)) return `state.${member}`;
  return undefined;
}

// Capability check (G-05) against the host member hashes the native readiness mirror
// holds for the provider isProvided() resolves in this scope. Read at call time.
function supportsMember(
  bk: BridgeKitJs,
  contract: BridgeContract<unknown>,
  scope: BridgeScope,
  member: string,
): boolean | undefined {
  const host = bk.nativeReadiness.memberHashesFor(contract.descriptor.id, scope);
  if (host === undefined) return undefined;
  const key = memberKey(contract, member);
  if (key === undefined || !Object.hasOwn(host, key)) return false;
  let local = localMemberHashes.get(contract);
  if (local === undefined) {
    local = memberHashes(contract.descriptor);
    localMemberHashes.set(contract, local);
  }
  return host[key] === local[key];
}

function buildConsumer<T extends MarkerContractInput>(
  bk: BridgeKitJs,
  contract: BridgeContract<unknown>,
  scope: BridgeScope,
  proxy: Record<string, unknown>,
): DerivedConsumer<T> {
  const desc = contract.descriptor;

  const stateHandles = createNullProtoRecord<StateHandle<unknown>>();
  for (const key of Object.keys(desc.state)) {
    if (!isSafeMemberKey(key)) continue;
    stateHandles[key] = buildStateHandle(bk, contract, key, scope);
  }

  const snap = createNullProtoRecord<unknown>();
  for (const key of Object.keys(desc.methods)) {
    if (!isSafeMemberKey(key)) continue;
    snap[key] = proxy[key];
  }
  for (const key of Object.keys(desc.streams)) {
    if (!isSafeMemberKey(key)) continue;
    snap[key] = proxy[key];
  }
  // Reserved names: defineContract rejects methods/streams called `state`, `isProvided`
  // or `supports`.
  snap.state = stateHandles;
  snap.isProvided = (): boolean => bk.isProvided(contract, { scope });
  snap.supports = (member: string): boolean | undefined =>
    supportsMember(bk, contract, scope, member);

  return snap as unknown as DerivedConsumer<T>;
}

export function buildContractHook<T extends MarkerContractInput>(
  contract: BridgeContract<unknown>,
  scopeOverride?: BridgeScope,
): ContractHook<T> {
  // Falls back to getAmbientScope() for non-React callers (getState, useProvide).
  const _getScopeImperative = (): BridgeScope => {
    if (scopeOverride) return scopeOverride;
    // Import lazily to avoid circular at module load time
    const { getAmbientScope } =
      require('../runtime/bridgekit') as typeof import('../runtime/bridgekit');
    return getAmbientScope();
  };

  // hook() IS a React hook: calls useContext/useMemo/useCallback/useSyncExternalStore
  // unconditionally. Imperative callers must use hook.getState() instead.
  // Lazy require for React keeps the contract layer import-pure.
  const hook = ((selector?: (c: DerivedConsumer<T>) => unknown): unknown => {
    const React = require('react') as typeof import('react');
    const { useCallback, useContext, useMemo, useRef, useSyncExternalStore } = React;
    const { ScopeContext } =
      require('../react/ScopeContext') as typeof import('../react/ScopeContext');
    const { useBridgeKit, useReadinessSignal } =
      require('../react/hooks') as typeof import('../react/hooks');

    const bk = useBridgeKit();

    const contextScope = useContext(ScopeContext);
    const scope = scopeOverride ?? contextScope;
    const readinessSignal = useReadinessSignal(bk, contract, scope);

    const mirrors = useMemo(() => {
      const desc = contract.descriptor;
      const result = createNullProtoRecord<ReturnType<BridgeKitJs['state']>>();
      for (const key of Object.keys(desc.state)) {
        if (!isSafeMemberKey(key)) continue;
        result[key] = bk.state(contract, key, scope);
      }
      return result;
    }, [bk, contract, scope.kind, scope.feature, scope.instance, readinessSignal]);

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
  }) as ContractHook<T>;

  // ---- getState (imperative, non-React) ------------------------------------
  Object.defineProperty(hook, 'getState', {
    value: (bridgekit?: BridgeKitJs): DerivedConsumer<T> => {
      // Lazy require: importing the contract entry must not load the runtime (B-29).
      const bk =
        bridgekit ??
        (
          require('../runtime/defaultInstance') as typeof import('../runtime/defaultInstance')
        ).getDefaultBridgeKit();
      const scope = _getScopeImperative();
      const proxy = bk.bridge(contract, { scope }) as Record<string, unknown>;
      return buildConsumer<T>(bk, contract, scope, proxy);
    },
    enumerable: false,
    writable: false,
    configurable: true,
  });

  // ---- scoped --------------------------------------------------------------
  Object.defineProperty(hook, 'scoped', {
    value: (scope: ScopeArg | BridgeScope): ContractHook<T> => {
      // Normalise ScopeArg to BridgeScope
      const bridgeScope: BridgeScope =
        'kind' in scope
          ? (scope as BridgeScope)
          : scope.instance
            ? { kind: 'instance', feature: scope.feature, instance: scope.instance }
            : scope.feature
              ? { kind: 'feature', feature: scope.feature }
              : { kind: 'global' };
      return buildContractHook<T>(contract, bridgeScope);
    },
    enumerable: false,
    writable: false,
    configurable: true,
  });

  // ---- useProvide ----------------------------------------------------------
  Object.defineProperty(hook, 'useProvide', {
    value: (impl: Partial<ConsumerMembers<T>>): void => {
      // Dynamic import keeps contract layer pure in non-React environments.
      // Pass scopeOverride only when .scoped() set it; otherwise let useProvideBridge
      // honour the ScopeContext scope.
      const { useProvideBridge } = require('../react/hooks') as typeof import('../react/hooks');
      const opts = scopeOverride ? { scope: scopeOverride } : undefined;
      useProvideBridge(contract as BridgeContract<unknown>, impl as Partial<unknown>, opts);
    },
    enumerable: false,
    writable: false,
    configurable: true,
  });

  // ---- Codegen statics ---------------------------------------------------
  Object.defineProperty(hook, 'id', {
    value: contract.descriptor.id,
    enumerable: true,
    writable: false,
    configurable: false,
  });

  Object.defineProperty(hook, 'hash', {
    value: contract.hash,
    enumerable: true,
    writable: false,
    configurable: false,
  });

  // Makes the hook quack as BridgeContract for bk.bridge(contract) call sites.
  Object.defineProperty(hook, 'descriptor', {
    value: contract.descriptor,
    enumerable: true,
    writable: false,
    configurable: false,
  });

  Object.defineProperty(hook, '$descriptor', {
    value: Object.freeze(contract.descriptor),
    enumerable: false,
    writable: false,
    configurable: false,
  });

  Object.defineProperty(hook, '$contract', {
    value: 'com.bridgekit.contract' as const,
    enumerable: true,
    writable: false,
    configurable: false,
  });

  // Phantom type only — never populated at runtime.
  Object.defineProperty(hook, '_shape', {
    value: undefined,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return hook;
}
