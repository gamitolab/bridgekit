package com.margelo.nitro.bridgekit

import com.bridgekit.runtime.WireNumbers
import com.margelo.nitro.core.AnyMap

/**
 * Bulk AnyMap ↔ Map<String, Any?> conversion helpers.
 *
 * AnyMap.fromMap / toHashMap are the single JNI hop for all cross-bridge data.
 * All Hybrid implementations must use ONLY these helpers — never iterate fields individually.
 */
object AnyMapCodec {
    /**
     * Convert a plain [Map] to [AnyMap] for passing across the Nitro bridge.
     *
     * The map is always framework-constructed (codec output), so every value must be
     * AnyMap-compatible (primitives, plain maps, lists). Passing ignoreIncompatible=false
     * makes any incompatible value throw immediately — an incompatible value here is always
     * a framework/codegen bug, not a user error, and we want it to surface loudly.
     *
     * Integral numbers are normalised first ([WireNumbers]): Nitro maps a Kotlin `Long` to
     * int64, which reaches JS as a BigInt the JS runtime rejects. Every `Long` (and
     * `Short`/`Byte`) at any depth becomes a `Double`; a value beyond the JS safe-integer
     * range throws [com.bridgekit.runtime.WireNumberRangeException].
     */
    fun toAnyMap(map: Map<String, Any?>): AnyMap =
        AnyMap.fromMap(WireNumbers.normalize(map), false)

    /**
     * Convert an [AnyMap] from the Nitro bridge to a plain [Map].
     * Returns an empty map if [anyMap] is null.
     */
    fun fromAnyMap(anyMap: AnyMap?): Map<String, Any?> =
        anyMap?.toHashMap() ?: emptyMap()
}
