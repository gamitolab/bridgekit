// ParkBuffer.swift
// BridgeKit iOS engine — park buffer for ops arriving before a contract is provided.
//
// Waiters are OnceContinuationResult<Bool> (true = provided, false = timed out).
// Bounded to MAX_PARKED=64 per (contractId, scopeKey).
// Completed waiters are pruned BEFORE the capacity check so timeouts don't eat slots.

import Foundation

internal final class ParkBuffer {

    internal static let MAX_PARKED = 64

    private struct ParkKey: Hashable {
        let contractId: String
        let scopeKey: String
    }

    private struct Waiter {
        let cont: OnceContinuationResult<Bool>
        /// True for a JS→native invoke parked by one JS runtime: the epoch swap fails
        /// it, its caller is gone. A native awaitProvided survives the swap (B-15).
        let failsOnEpochSwap: Bool
    }

    // Guarded by the engine NSRecursiveLock (Router holds it around all park/unpark/failAll calls).
    private var waiters: [ParkKey: [Waiter]] = [:]

    // MARK: - registerWaiter

    /// Register a waiter for (contractId, scope).
    ///
    /// Returns `true` if the waiter was registered, `false` if the buffer is full.
    /// Prunes completed waiters before the capacity check.
    internal func registerWaiter(
        contractId: String,
        scope: Scope,
        cont: OnceContinuationResult<Bool>,
        failsOnEpochSwap: Bool = false
    ) -> Bool {
        let key = ParkKey(contractId: contractId, scopeKey: scope.serialized())
        var list = waiters[key] ?? []
        list = list.filter { !$0.cont.isConsumed }
        if list.count >= ParkBuffer.MAX_PARKED {
            return false
        }
        list.append(Waiter(cont: cont, failsOnEpochSwap: failsOnEpochSwap))
        waiters[key] = list
        return true
    }

    // MARK: - removeWaiter

    /// A waiter left on its own (timeout). Drops it, and its key when it was the
    /// last one, so park/timeout cycles on many distinct scopes do not grow the map.
    internal func removeWaiter(contractId: String, scope: Scope, cont: OnceContinuationResult<Bool>) {
        let key = ParkKey(contractId: contractId, scopeKey: scope.serialized())
        guard let list = waiters[key] else { return }
        let kept = list.filter { $0.cont !== cont && !$0.cont.isConsumed }
        waiters[key] = kept.isEmpty ? nil : kept
    }

    // MARK: - unpark

    /// Resume all waiters for (contractId, scope) with `true`.
    internal func unpark(contractId: String, scope: Scope) {
        let key = ParkKey(contractId: contractId, scopeKey: scope.serialized())
        guard let list = waiters.removeValue(forKey: key) else { return }
        for waiter in list {
            waiter.cont.resume(returning: true)
        }
    }

    /// Resume waiters whose requested scope can be satisfied by the provided scope.
    /// Mirrors Router resolution order: instance → feature → global.
    internal func unparkProvided(contractId: String, providedScope: Scope) {
        let providedScopeKey = providedScope.serialized()
        let matchingKeys = waiters.keys.filter { key in
            key.contractId == contractId && candidateScopes(Scope.deserialize(key.scopeKey)).contains { $0.serialized() == providedScopeKey }
        }
        for key in matchingKeys {
            guard let list = waiters.removeValue(forKey: key) else { continue }
            for waiter in list {
                waiter.cont.resume(returning: true)
            }
        }
    }

    // MARK: - failAll (per-key)

    /// Fail all waiters for (contractId, scope) with `false`.
    internal func failAll(contractId: String, scope: Scope) {
        let key = ParkKey(contractId: contractId, scopeKey: scope.serialized())
        guard let list = waiters.removeValue(forKey: key) else { return }
        for waiter in list {
            waiter.cont.resume(returning: false)
        }
    }

    // MARK: - failEpochBoundWaiters (epoch swap)

    /// Epoch swap: fail the JS→native invokes parked by the previous JS runtime.
    /// Native awaitProvided waiters stay parked until provided or their own timeout.
    internal func failEpochBoundWaiters() {
        for (key, list) in waiters {
            var kept: [Waiter] = []
            for waiter in list {
                if waiter.failsOnEpochSwap {
                    waiter.cont.resume(returning: false)
                } else if !waiter.cont.isConsumed {
                    kept.append(waiter)
                }
            }
            waiters[key] = kept.isEmpty ? nil : kept
        }
    }

    /// Number of (contract, scope) keys with parked waiters (tests and dump).
    internal var keyCount: Int { waiters.count }

    // MARK: - dump

    internal func dump() -> String {
        let entries = waiters.filter { !$0.value.isEmpty }
        if entries.isEmpty { return "parked=0" }
        return entries.map { k, v in
            "parked|\(k.contractId)|\(k.scopeKey)|count=\(v.count)"
        }.joined(separator: "\n")
    }

    private func candidateScopes(_ scope: Scope) -> [Scope] {
        switch scope {
        case .instance(let feature, _):
            return [scope, .feature(feature), .global]
        case .feature:
            return [scope, .global]
        case .global:
            return [.global]
        }
    }
}
