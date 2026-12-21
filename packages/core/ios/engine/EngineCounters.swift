// EngineCounters.swift
// BridgeKit iOS engine — per-Router counters, the iOS counterpart of Android's
// EngineCounters. Router.dump() prints them as one line, in the same format:
//   calls=<n> errors=<n> drops=<n> fireFailures=<n> decodeFailures=<n>
//
// - calls: JS->native invoke and invokeSync, plus native->JS invoke.
// - errors: those calls that ended with an error envelope or error.
// - drops: values a consumer never received because a 64-entry drop-oldest stream
//   buffer evicted them (one drop = one value), in either direction.
// - fireFailures: native->JS fire-and-forget calls that failed.
// - decodeFailures: JS->native invoke/invokeSync calls whose result is
//   VALIDATION_FAILED (the generated decode code rejected the payload).
//
// Drops, fire failures, calls and errors are also added to the process-wide
// BridgeKitDiagnostics counters.

import Foundation

internal final class EngineCounters {
    private let lock = NSLock()
    private var calls: Int64 = 0
    private var errors: Int64 = 0
    private var drops: Int64 = 0
    private var fireFailures: Int64 = 0
    private var decodeFailures: Int64 = 0

    /// One finished JS->native invoke/invokeSync, from its result envelope.
    func recordCall(result: [String: Any?]) {
        lock.lock(); defer { lock.unlock() }
        calls += 1
        if result["ok"] as? Bool != true { errors += 1 }
        if result["code"] as? String == "VALIDATION_FAILED" { decodeFailures += 1 }
    }

    /// One finished native->JS invoke (counts in calls/errors only, as on Android).
    func recordOutboundCall(failed: Bool) {
        lock.lock(); defer { lock.unlock() }
        calls += 1
        if failed { errors += 1 }
    }

    func recordDrop() { lock.lock(); drops += 1; lock.unlock() }
    func recordFireFailure() { lock.lock(); fireFailures += 1; lock.unlock() }

    func line() -> String {
        lock.lock(); defer { lock.unlock() }
        return "calls=\(calls) errors=\(errors) drops=\(drops) fireFailures=\(fireFailures) decodeFailures=\(decodeFailures)"
    }
}
