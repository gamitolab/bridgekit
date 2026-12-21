package com.bridgekit.runtime

/**
 * Normalises integral numbers in values that cross the Nitro bridge to JS.
 *
 * Nitro's `AnyMap.fromMap` (JNI, `JAnyMap::jObjectToAnyValue`) maps `Double`, `Float` and
 * `Int` to a JS number but `Long` to int64, which reaches JS as a BigInt; the JS runtime
 * accepts only `number` for `epoch`, `seq`, `t.number` and `t.json()` numbers and rejects
 * the BigInt. `Short` and `Byte` are not accepted at all.
 *
 * [normalize] rewrites every `Long`, `Short` and `Byte` at any depth of maps and lists to a
 * `Double`. Every other value is returned unchanged; maps and lists with nothing to rewrite
 * keep their identity.
 *
 * A `Long` outside the JS safe-integer range (|v| > 2^53 - 1, `Number.MAX_SAFE_INTEGER`)
 * cannot be represented exactly by a JS number, so it throws [WireNumberRangeException]
 * instead of losing precision. Such a value is always a provider or codegen bug: the
 * contract DSL carries 64-bit integers as `t.int64`, a decimal string on the wire.
 */
internal object WireNumbers {
    /** `Number.MAX_SAFE_INTEGER`: 2^53 - 1. */
    const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L

    fun normalize(map: Map<String, Any?>): Map<String, Any?> = normalizeMap(map, "")

    /** Normalises a single value (e.g. a provider result before it is wrapped in an envelope). */
    fun normalizeValue(value: Any?): Any? = normalizeAt(value, "")

    private fun normalizeAt(value: Any?, path: String): Any? = when (value) {
        is Long -> toDouble(value, path)
        is Short -> value.toDouble()
        is Byte -> value.toDouble()
        is Map<*, *> -> {
            @Suppress("UNCHECKED_CAST")
            normalizeMap(value as Map<String, Any?>, path)
        }
        is List<*> -> normalizeList(value, path)
        else -> value
    }

    private fun normalizeMap(map: Map<String, Any?>, path: String): Map<String, Any?> {
        var out: LinkedHashMap<String, Any?>? = null
        for ((key, value) in map) {
            val normalized = normalizeAt(value, if (path.isEmpty()) key else "$path.$key")
            if (normalized !== value && out == null) out = LinkedHashMap(map)
            out?.put(key, normalized)
        }
        return out ?: map
    }

    private fun normalizeList(list: List<*>, path: String): List<Any?> {
        var out: ArrayList<Any?>? = null
        list.forEachIndexed { index, value ->
            val normalized = normalizeAt(value, "$path[$index]")
            if (normalized !== value && out == null) out = ArrayList(list)
            out?.set(index, normalized)
        }
        return out ?: list
    }

    private fun toDouble(value: Long, path: String): Double {
        if (value > MAX_SAFE_INTEGER || value < -MAX_SAFE_INTEGER) throw WireNumberRangeException(path, value)
        return value.toDouble()
    }
}

/** A `Long` bound for JS that a JS number cannot represent exactly. See [WireNumbers]. */
internal class WireNumberRangeException(val path: String, val value: Long) : IllegalArgumentException(
    "Integer $value at '${path.ifEmpty { "<root>" }}' is outside the JS safe-integer range " +
        "(|v| <= ${WireNumbers.MAX_SAFE_INTEGER}) and cannot cross the bridge as a number " +
        "without losing precision; declare 64-bit values as t.int64 (decimal string on the wire).",
)
