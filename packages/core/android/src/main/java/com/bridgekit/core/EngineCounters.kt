package com.bridgekit.core

import java.util.concurrent.atomic.AtomicLong

/**
 * Per-engine counters, printed by `Router.dump()` as one line in the same format as iOS:
 * `calls=<n> errors=<n> drops=<n> fireFailures=<n> decodeFailures=<n>`.
 *
 * - calls: JS->native invoke and invokeSync, plus native->JS invoke.
 * - errors: those calls that ended with an error envelope or exception.
 * - drops: values a consumer never received because a 64-entry drop-oldest stream buffer
 *   evicted them (one drop = one value), in either direction.
 * - fireFailures: native->JS fire-and-forget calls that failed.
 * - decodeFailures: calls whose payload the generated decode code rejected (VALIDATION_FAILED).
 *
 * Drops and fire failures are also added to the process-wide
 * [com.bridgekit.diagnostics.BridgeKitDiagnostics] counters.
 */
internal class EngineCounters {
    val calls = AtomicLong(0)
    val errors = AtomicLong(0)
    val drops = AtomicLong(0)
    val fireFailures = AtomicLong(0)
    val decodeFailures = AtomicLong(0)

    /** Count one finished call from its result envelope. */
    fun recordCall(result: Map<String, Any?>) {
        calls.incrementAndGet()
        if (result["ok"] != true) errors.incrementAndGet()
        if (result["code"] == "VALIDATION_FAILED") decodeFailures.incrementAndGet()
    }

    fun line(): String =
        "calls=${calls.get()} errors=${errors.get()} drops=${drops.get()} " +
            "fireFailures=${fireFailures.get()} decodeFailures=${decodeFailures.get()}"
}
