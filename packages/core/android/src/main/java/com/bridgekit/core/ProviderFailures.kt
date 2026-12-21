package com.bridgekit.core

import com.bridgekit.runtime.BridgeKitDecodeException

/**
 * One classification of a provider-side failure for every entry point (item 10), so a
 * member the provider does not have is METHOD_NOT_FOUND for methods, sync methods and
 * streams alike, and a payload the generated decode code rejects is VALIDATION_FAILED.
 *
 * The generated adapter (packages/cli/src/emit) signals both conditions with plain
 * exceptions, so two of the three rules below match their exact messages. These sentinels
 * are part of the generated API V1 and frozen:
 * - unknown member: `IllegalArgumentException("Unknown member: <m>")`, `"Unknown sync member: <m>"`
 *   and `"Unknown stream: <m>"` (assemble.ts `else ->` branches);
 * - unknown union discriminant: `IllegalArgumentException("Unknown <Type> discriminant: <value>")`
 *   (codec.ts sealed-class decode).
 * Any other [IllegalArgumentException] (a provider's `require()`) is a provider failure.
 */
internal object ProviderFailures {

    enum class Path { Invoke, InvokeSync, Stream }

    private val UNION_DISCRIMINANT = Regex("^Unknown \\S+ discriminant: .*", RegexOption.DOT_MATCHES_ALL)

    private fun unknownMemberSentinel(path: Path, member: String) = when (path) {
        Path.Invoke -> "Unknown member: $member"
        Path.InvokeSync -> "Unknown sync member: $member"
        Path.Stream -> "Unknown stream: $member"
    }

    fun isDecodeFailure(e: Throwable): Boolean =
        e is BridgeKitDecodeException ||
            (e is IllegalArgumentException && e.message?.let(UNION_DISCRIMINANT::matches) == true)

    /** `(code, message)` for [e] thrown by [member] of [contractId] on [path]. */
    fun classify(e: Throwable, path: Path, contractId: String, member: String): Pair<String, String> = when {
        e is IllegalArgumentException && e.message == unknownMemberSentinel(path, member) -> when (path) {
            Path.Invoke -> "METHOD_NOT_FOUND" to "Unknown member '$member' on '$contractId': ${e.message}"
            Path.InvokeSync -> "METHOD_NOT_FOUND" to "No sync method '$member' in contract '$contractId': ${e.message}"
            // Same text as invoke (iOS parity), not the generated stream sentinel.
            Path.Stream -> "METHOD_NOT_FOUND" to "Unknown member '$member' on '$contractId': Unknown member: $member"
        }
        isDecodeFailure(e) -> "VALIDATION_FAILED" to "Decode failed for '$member' on '$contractId': ${e.message}"
        else -> when (path) {
            Path.Invoke -> "PROVIDER_ERROR" to "${e.javaClass.simpleName}: ${e.message}"
            Path.InvokeSync -> "PROVIDER_ERROR" to "Sync call failed: ${e.javaClass.simpleName}: ${e.message}"
            Path.Stream -> "PROVIDER_ERROR" to (e.message ?: "Stream error")
        }
    }
}
