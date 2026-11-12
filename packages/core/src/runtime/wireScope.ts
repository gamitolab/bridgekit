import type { BridgeScope } from '../contract/protocol';

/**
 * The form of a scope that crosses the native wire. Nitro's AnyMap rejects undefined
 * values, so a scope built as `{ kind: 'instance', feature: undefined, instance }`
 * (BridgeScopeProvider or `.scoped()` with no feature) must drop the key. Native reads
 * a missing feature or instance as "" (android Scope.kt fromEnvelopeMap, ios/runtime/Scope.swift from(envelopeMap:)), the
 * same as `serializeScope`, so dropping it does not change which binding is resolved.
 */
export function wireScope(scope: BridgeScope | undefined): BridgeScope | undefined {
  if (scope === undefined || scope === null || typeof scope !== 'object') return scope;
  const out: BridgeScope = { kind: scope.kind };
  if (scope.feature !== undefined) out.feature = scope.feature;
  if (scope.instance !== undefined) out.instance = scope.instance;
  return out;
}
