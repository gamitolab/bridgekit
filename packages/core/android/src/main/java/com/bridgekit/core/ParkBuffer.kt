package com.bridgekit.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Park buffer for ops arriving before a contract is provided.
 *
 * When a native consume-side call arrives and no binding exists, the call is parked
 * here (bounded to [MAX_PARKED] per contract+scope) until either:
 *  - the contract is provided → the waiting coroutines are unparked and routed
 *  - the readiness timeout fires → CONTRACT_NOT_PROVIDED
 *
 * Also used to re-park durable interests (native consume subscriptions to JS streams
 * and state observations) across epoch swaps.
 */
internal class ParkBuffer {

    companion object {
        const val MAX_PARKED = 64
    }

    private data class ParkKey(val contractId: String, val scopeKey: String)

    // Deferred signals for waiting coroutines: true = provided, false = timed-out/failed.
    // CopyOnWriteArrayList: safe for concurrent remove (one writer) + iteration (unpark/failAll).
    private val waiters = ConcurrentHashMap<ParkKey, CopyOnWriteArrayList<CompletableDeferred<Boolean>>>()

    /**
     * Waiters that belong to the current JS bundle (a JS->native call parked for a native
     * provider). [failEpochBound] fails them on reload; native waits are not in this set.
     */
    private val epochBound: MutableSet<CompletableDeferred<Boolean>> = ConcurrentHashMap.newKeySet()

    /**
     * Register a waiter for (contractId, scope).
     * Returns a [CompletableDeferred] that completes true when the contract is provided,
     * or false when the caller should fail.
     *
     * If the buffer is already full, returns null (caller should fail immediately).
     */
    fun park(contractId: String, scope: Scope, epochBound: Boolean = false): CompletableDeferred<Boolean>? {
        val key = ParkKey(contractId, scope.serialize())
        val list = waiters.getOrPut(key) { CopyOnWriteArrayList() }
        // Capacity check: only count waiters that have not yet completed.
        // H-ParkBuffer: timed-out waiters complete with false but stay in the list today.
        // Fix: remove completed (dead) entries before checking capacity.
        list.removeIf { it.isCompleted }
        if (list.size >= MAX_PARKED) return null
        val deferred = CompletableDeferred<Boolean>()
        list.add(deferred)
        if (epochBound) {
            this.epochBound.add(deferred)
            deferred.invokeOnCompletion { this.epochBound.remove(deferred) }
        }
        return deferred
    }

    /**
     * Unpark all waiters for (contractId, scope) — called when a binding is provided.
     * Completes each waiting deferred with true.
     */
    fun unpark(contractId: String, scope: Scope) {
        val key = ParkKey(contractId, scope.serialize())
        val list = waiters.remove(key) ?: return
        for (deferred in list) {
            deferred.complete(true)
        }
    }

    /**
     * Unpark waiters whose requested scope can be satisfied by [providedScope].
     * Mirrors resolution order: instance → feature → global.
     */
    fun unparkProvided(contractId: String, providedScope: Scope) {
        val providedScopeKey = providedScope.serialize()
        val matchingKeys = waiters.keys.filter { key ->
            key.contractId == contractId && candidateScopes(Scope.deserialize(key.scopeKey)).any { it.serialize() == providedScopeKey }
        }
        for (key in matchingKeys) {
            val list = waiters.remove(key) ?: continue
            for (deferred in list) {
                deferred.complete(true)
            }
        }
    }

    /**
     * Fail all waiters for (contractId, scope) with false — called on timeout or close.
     */
    fun failAll(contractId: String, scope: Scope) {
        val key = ParkKey(contractId, scope.serialize())
        val list = waiters.remove(key) ?: return
        for (deferred in list) {
            deferred.complete(false)
        }
    }

    /**
     * Fail the waiters parked by the previous JS bundle (B-15): called on epoch swap. Native
     * waits (`awaitProvided` from native code) keep waiting for a provide or their timeout.
     */
    fun failEpochBound() {
        for (deferred in epochBound.toList()) deferred.complete(false)
        for ((_, list) in waiters) list.removeIf { it.isCompleted }
    }

    /**
     * Fail all parked ops across all contracts.
     */
    fun failAllPending() {
        for ((_, list) in waiters) {
            for (deferred in list) {
                deferred.complete(false)
            }
        }
        waiters.clear()
    }

    fun dump(): String {
        val entries = waiters.entries.filter { it.value.isNotEmpty() }
        if (entries.isEmpty()) return "parked=0"
        return entries.joinToString(separator = "\n") { (k, v) ->
            "parked|${k.contractId}|${k.scopeKey}|count=${v.size}"
        }
    }

    private fun candidateScopes(scope: Scope): List<Scope> = when (scope) {
        is Scope.Instance -> listOf(scope, Scope.Feature(scope.feature), Scope.Global)
        is Scope.Feature -> listOf(scope, Scope.Global)
        is Scope.Global -> listOf(Scope.Global)
    }
}
