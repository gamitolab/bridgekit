package com.bridgekit.core

import com.bridgekit.diagnostics.BridgeKitDiagnostics
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.JsDispatcherCallbacks
import com.bridgekit.runtime.WireNumberRangeException
import com.bridgekit.runtime.WireNumbers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.onFailure
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

// Deterministic params hash for StreamHub keying.
// Uses sorted key order so params with the same entries in different order hash the same.
private fun paramsHash(payload: Map<String, Any?>?): Long {
    if (payload == null || payload.isEmpty()) return 0L
    var h = 0x811c9dc5L
    for (key in payload.keys.sorted()) {
        val v = payload[key]
        val entry = "$key=${v}"
        for (c in entry) {
            h = h xor c.code.toLong()
            h = (h * 0x01000193L) and 0xFFFFFFFFL
        }
    }
    return h
}

/**
 * BridgeKit routing engine. Implements [BridgeKitNativeDelegate] and installs itself
 * into [com.bridgekit.runtime.BridgeKitNative.delegate].
 *
 * Thread safety: all mutable state is guarded by [lock] except [epoch] (AtomicLong)
 * and [stateStore] (internally concurrent). Callback invocations happen on
 * Dispatchers.Default coroutines; JS callbacks are dispatched on the JS thread by Nitro.
 */
internal class Router(
    internal val stateStore: StateStore,
    private val parkBuffer: ParkBuffer,
    private val diagnostics: BridgeKitDiagnostics = BridgeKitDiagnostics,
    internal val readinessTimeoutMs: Long = 5_000,
    internal val callTimeoutMs: Long = 30_000,
    /**
     * Wire hash skew enforcement.
     *   false (default) = OBSERVE: log mismatches via diagnostics, never reject.
     *   true = ENFORCE: return INCOMPATIBLE_CONTRACT on mismatch without dispatching.
     */
    internal val strictHashCheck: Boolean = false,
    // Coroutine scope for all stream pumps + state observations.
    private var engineScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) : com.bridgekit.runtime.BridgeKitNativeDelegate {

    private val lock = Any()

    // ---- binding registry -------------------------------------------------------

    // (contractId, scopeKey) → BindingEntry
    private val bindings = ConcurrentHashMap<String, BindingEntry>()
    private fun bindingKey(contractId: String, scope: Scope) = "$contractId|${scope.serialize()}"

    // ---- epoch ------------------------------------------------------------------

    private val epochCounter = AtomicLong(0)
    private val epoch: Long get() = epochCounter.get()
    private var readinessSeq: Long = 0

    // ---- JS dispatcher ----------------------------------------------------------

    @Volatile
    private var jsCallbacks: JsDispatcherCallbacks? = null

    // ---- JS-consume stream tracking (native consumes JS-provided streams) -------

    private val jsStreamJobs = ConcurrentHashMap<String, Job>()
    private val jsStreamIdCounter = AtomicLong(0)

    // ---- stream pump tracking (native-provided → JS) ----------------------------

    /**
     * One open native→JS stream. [ended] is the stream's once-gate for its JS terminal:
     * whoever claims it first (the hub terminal, a binding close, a JS closeStream or an
     * epoch swap) decides whether JS gets an `onEnd`, and nothing reaches JS after it.
     */
    private class StreamPump(val epoch: Long, val job: Job, val ended: AtomicBoolean, val binding: BindingEntry)

    private val streamPumpJobs = ConcurrentHashMap<String, StreamPump>() // streamId → pump

    private var streamHub = StreamHub(engineScope) { recordDrops(it) }

    // ---- JS-provided contract set (for epoch-swap markings) --------------------

    private val jsProvidedContracts = ConcurrentHashMap.newKeySet<String>()
    private fun providedKey(contractId: String, scope: Scope) = bindingKey(contractId, scope)

    private val finalClosedBindings = ConcurrentHashMap.newKeySet<String>()

    // ============================================================================
    // BridgeKitNativeDelegate implementation
    // ============================================================================

    override fun invoke(env: Map<String, Any?>, completeRaw: (Map<String, Any?>) -> Unit) {
        val complete: (Map<String, Any?>) -> Unit = { result ->
            counters.recordCall(result)
            completeRaw(result)
        }
        val contractId = env["contractId"] as? String ?: return complete(errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId"))
        val member = env["member"] as? String ?: return complete(errEnv("METHOD_NOT_FOUND", "Missing member"))
        val scope = parseScopeEnv(env)
        val epochEnv = (env["epoch"] as? Number)?.toLong() ?: 0L
        val correlationId = env["correlationId"] as? String ?: ""
        val payload = extractPayload(env)

        val t0 = System.currentTimeMillis()
        val currentEpoch = epoch

        engineScope.launch {
            // D1 epoch guard: reject stale ops before any side-effect.
            // epochEnv == 0L means "pre-connection" (no epoch in envelope) — do NOT reject.
            if (epochEnv != 0L && epochEnv < currentEpoch) {
                complete(errEnv("BRIDGE_NOT_READY", "Stale epoch: request epoch=$epochEnv current=$currentEpoch", contractId, member, scope))
                return@launch
            }
            val result = invokeWithReadiness(contractId, scope, member, payload, epochEnv, currentEpoch, correlationId, env)
            val dur = System.currentTimeMillis() - t0
            diagnostics.trace("invoke", contractId, member, scope.serialize(), if (result["ok"] == true) "OK" else (result["code"] as? String ?: "ERR"), dur, currentEpoch)
            complete(result)
        }
    }

    override fun invokeSync(env: Map<String, Any?>): Map<String, Any?> =
        invokeSyncUncounted(env).also { counters.recordCall(it) }

    private fun invokeSyncUncounted(env: Map<String, Any?>): Map<String, Any?> {
        val contractId = env["contractId"] as? String ?: return errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId")
        val member = env["member"] as? String ?: return errEnv("METHOD_NOT_FOUND", "Missing member")
        val scope = parseScopeEnv(env)
        val payload = extractPayload(env)

        val binding = resolveBinding(contractId, scope)
            ?: return errEnv("CONTRACT_NOT_PROVIDED", "Contract '$contractId' not provided in scope ${scope.serialize()}", contractId, member, scope)

        // Wire hash skew check before dispatch (enforced only in strict mode).
        checkContractHash(contractId, member, scope, binding, env)?.let { return it }

        return try {
            // Normalised here, inside the try, so an out-of-range number becomes this call's
            // error envelope instead of a throw in the codec (AnyMapCodec.toAnyMap).
            val result = WireNumbers.normalizeValue(binding.adapter.invokeSync(member, payload))
            okEnv(result)
        } catch (e: com.bridgekit.runtime.BridgeKitDecodeException) {
            errEnv("VALIDATION_FAILED", "Decode failed for '$member' on '$contractId': ${e.message}", contractId, member, scope)
        } catch (e: Throwable) {
            // Throwable, not Exception: an Error from the provider (e.g. TODO()) must not
            // escape into the Nitro call.
            if (isUnknownMember(e, UNKNOWN_SYNC_MEMBER_PREFIX, member)) {
                errEnv("METHOD_NOT_FOUND", "No sync method '$member' in contract '$contractId': ${e.message}", contractId, member, scope)
            } else {
                errEnv("PROVIDER_ERROR", "Sync call failed: ${e.javaClass.simpleName}: ${e.message}", contractId, member, scope)
            }
        }
    }

    override fun connectDispatcher(
        epochInfo: Map<String, Any?>,
        callbacks: JsDispatcherCallbacks,
    ): Map<String, Any?> {
        val newEpoch: Long
        val snapshot: List<Map<String, Any?>>
        val nativeProvided: List<Map<String, Any?>>

        synchronized(lock) {
            newEpoch = epochCounter.incrementAndGet()
            // 1. Cancel prior-epoch stream pump jobs + StreamHub
            // The prior dispatcher is gone: claim each gate silently (no terminal to JS).
            val priorEpochJobs = streamPumpJobs.values.filter { it.epoch < newEpoch }
            for ((streamId, pump) in streamPumpJobs.entries.filter { it.value.epoch < newEpoch }) {
                pump.ended.set(true)
                pump.job.cancel("Epoch swap: prior epoch $newEpoch")
                // The binding outlives the reload; its registration of this stream does not.
                pump.binding.unregisterStream(streamId)
            }
            streamPumpJobs.entries.removeIf { it.value.epoch < newEpoch }
            streamHub.cancelAll()
            // Recreate streamHub with the current engineScope for the new epoch
            streamHub = StreamHub(engineScope) { recordDrops(it) }

            // 2. Cancel prior-epoch JS-consume stream jobs
            for (job in jsStreamJobs.values) job.cancel("Epoch swap $newEpoch")
            jsStreamJobs.clear()

            // Close and clear all prior-epoch JS→native stream channels and end deferreds.
            // Without this, prior-epoch Flow coroutines hang waiting on a channel that will
            // never receive items or a terminal from the now-disconnected JS side.
            for (ch in jsStreamChannels.values) ch.close()
            jsStreamChannels.clear()
            for (deferred in jsStreamEnds.values) deferred.complete(
                mapOf("ok" to false, "code" to "BRIDGE_NOT_READY", "message" to "Epoch swap: prior stream invalidated")
            )
            jsStreamEnds.clear()

            // 3. Fail what belonged to the previous bundle: JS->native calls still parked for
            //    a native provider (B-15; native awaitProvided waits are kept) and native->JS
            //    calls in flight, which the new runtime will never answer (B-19).
            parkBuffer.failEpochBound()
            for (call in outboundInFlight.values) {
                call.deferred.complete(reloadedEnv(call.contractId, call.member, call.scope))
            }
            outboundInFlight.clear()

            // 4. Mark all JS-provided contracts unprovided + clear scoped readiness keys
            stateStore.markJsContractsUnprovided(jsProvidedContracts.map { it.substringBefore("|") }.toSet())
            jsProvidedContracts.clear()

            // 5. Remove stale state observers for previous epoch
            stateStore.clearObserversForEpoch(newEpoch - 1)

            // 6. Install new dispatcher
            jsCallbacks = callbacks

            snapshot = buildNativeStateSnapshotLocked()
            nativeProvided = buildNativeProvidedLocked()

            // Enqueued (never run) under the lock so concurrent connects reach the serial lane
            // in epoch order. Snapshot taken now: a later listener is not called for this epoch.
            notifyJsConnectionListeners(newEpoch, connectionListeners.toList())
        }

        diagnostics.trace("connectDispatcher", "engine", epoch = newEpoch)
        return mapOf(
            "epoch" to newEpoch,
            "snapshot" to snapshot,
            "nativeProvided" to nativeProvided,
        )
    }

    override fun openStream(
        env: Map<String, Any?>,
        onNext: (Map<String, Any?>) -> Unit,
        onEnd: (Map<String, Any?>) -> Unit,
    ): String {
        val contractId = env["contractId"] as? String ?: run {
            onEnd(errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId"))
            return ""
        }
        val member = env["member"] as? String ?: run {
            onEnd(errEnv("METHOD_NOT_FOUND", "Missing member"))
            return ""
        }
        val scope = parseScopeEnv(env)
        val streamEpoch = (env["epoch"] as? Number)?.toLong() ?: epoch
        val payload = extractPayload(env)

        // D1 epoch guard: reject stale openStream before any side-effect.
        val currentEpochAtOpen = epoch
        if (streamEpoch != 0L && streamEpoch < currentEpochAtOpen) {
            onEnd(errEnv("BRIDGE_NOT_READY", "Stale epoch: request epoch=$streamEpoch current=$currentEpochAtOpen", contractId, member, scope))
            return ""
        }

        val binding = resolveBinding(contractId, scope) ?: run {
            onEnd(errEnv("CONTRACT_NOT_PROVIDED", "Contract '$contractId' not provided", contractId, member, scope))
            return ""
        }

        // Wire hash skew check before opening the stream (enforced only in strict mode).
        checkContractHash(contractId, member, scope, binding, env)?.let {
            onEnd(it)
            return ""
        }

        // Multiplex consumers of the same provider+params through StreamHub.
        val pHash = paramsHash(payload)
        val streamId = "${contractId}_${member}_${pHash}_${System.nanoTime()}"
        val ended = AtomicBoolean(false)

        val job = streamHub.attach(
            contractId = contractId,
            member = member,
            scope = scope,
            paramsHash = pHash,
            adapter = binding.adapter,
            payload = payload,
            streamEpoch = streamEpoch,
            streamId = streamId,
            // The JS side already puts these on the open envelope for `latestOnly` /
            // `sticky` stream descriptors, and StreamHub already turns them into
            // replay = 1. The Router simply never read them, so the flag was
            // declarable in a contract and silently inert end to end.
            latestOnly = env["latestOnly"] as? Boolean ?: false,
            sticky = env["sticky"] as? Boolean ?: false,
            onNext = { value -> if (!ended.get()) onNext(value) },
            onEnd = { endEnv ->
                if (ended.compareAndSet(false, true)) {
                    streamPumpJobs.remove(streamId)
                    binding.unregisterStream(streamId)
                    onEnd(endEnv)
                }
            },
            binding = binding,
        )

        val pump = StreamPump(streamEpoch, job, ended, binding)
        streamPumpJobs[streamId] = pump
        // B-16: closing the binding (final or replacing) ends this stream for JS with one
        // CONTRACT_NOT_PROVIDED terminal; without it the JS consumer waits forever.
        binding.registerStreamJob(streamId, job) {
            if (ended.compareAndSet(false, true)) {
                streamPumpJobs.remove(streamId)
                onEnd(
                    errEnv(
                        "CONTRACT_NOT_PROVIDED",
                        "Contract '$contractId' not provided: binding closed",
                        contractId, member, scope,
                    ),
                )
            }
        }
        // B-13 / B-20: the stream may already have ended (it can finish before attach
        // returns). Its onEnd ran before the two insertions above, so undo them here.
        if (ended.get()) {
            streamPumpJobs.remove(streamId, pump)
            binding.unregisterStream(streamId)
        }

        diagnostics.trace("openStream", contractId, member, scope.serialize(), epoch = streamEpoch)
        return streamId
    }

    override fun closeStream(streamId: String) {
        val pump = streamPumpJobs.remove(streamId) ?: return
        // JS asked for the close: claim the gate silently, JS expects no terminal.
        pump.ended.set(true)
        pump.job.cancel("closeStream by JS")
        pump.binding.unregisterStream(streamId)
        diagnostics.trace("closeStream", streamId)
    }

    override fun emitFromJs(streamId: String, value: Map<String, Any?>) {
        // Route into the JS→native stream channel
        val channel = jsStreamChannels[streamId] ?: return // logged no-op
        // A drop-oldest channel never refuses a value while open; the channel's own eviction
        // hook counts slow-consumer drops (item 12). A refusal means the stream already
        // ended: a late value from JS, ignored.
        channel.trySend(value).onFailure {
            diagnostics.trace("emitFromJs_late", streamId, code = "STREAM_ENDED")
        }
    }

    override fun endFromJs(streamId: String, end: Map<String, Any?>) {
        jsStreamEnds[streamId]?.complete(end)
    }

    override fun stateRead(env: Map<String, Any?>): Map<String, Any?> {
        val contractId = env["contractId"] as? String ?: return errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId")
        val stateKey = env["member"] as? String ?: return errEnv("VALIDATION_FAILED", "Missing member/stateKey")
        val scope = parseScopeEnv(env)

        val value = stateStore.read(contractId, scope, stateKey, null)
        return okEnv(mapOf("v" to value.valueOrNull()))
    }

    override fun stateObserve(env: Map<String, Any?>, onChange: (Map<String, Any?>) -> Unit): String {
        val contractId = env["contractId"] as? String ?: return ""
        val stateKey = env["member"] as? String ?: return ""
        val scope = parseScopeEnv(env)

        return stateStore.observe(contractId, scope, stateKey, epoch, onChange)
    }

    override fun stateUnobserve(obsId: String) {
        stateStore.unobserve(obsId)
    }

    override fun stateWrite(env: Map<String, Any?>): Map<String, Any?> {
        val contractId = env["contractId"] as? String ?: return errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId")
        val scope = parseScopeEnv(env)
        val op = env["op"] as? String

        return synchronized(lock) {
            // D1 epoch guard: reject stale stateWrite (including provide/unprovide ops)
            // atomically with the mutation. epochEnv == 0L = pre-connection sentinel,
            // do NOT reject.
            val epochEnv = (env["epoch"] as? Number)?.toLong() ?: 0L
            val currentEpochAtWrite = epoch
            if (epochEnv != 0L && epochEnv < currentEpochAtWrite) {
                return@synchronized errEnv("BRIDGE_NOT_READY", "Stale epoch: request epoch=$epochEnv current=$currentEpochAtWrite", contractId)
            }

            // Branch on op='provide' / op='unprovide' BEFORE touching the state store.
            // These are explicit readiness announcements sent by JS runtime at provide()/close()
            // time, reusing the existing BridgeState.write Nitro channel.
            when (op) {
                "provide" -> {
                    // A JS contract is now available. Mark it and unpark any native waiters.
                    // Do NOT write state — there is no state payload in a provide envelope.
                    val nativeOwns = resolveBinding(contractId, scope) != null
                    if (!nativeOwns) {
                        markJsProvided(contractId, scope)
                        parkBuffer.unparkProvided(contractId, scope)
                    }
                    return@synchronized okEnv(null)
                }
                "unprovide" -> {
                    // A JS contract is gone. Remove from the provided set.
                    // Also let StateStore apply the Replacing→Unprovided grace window for state.
                    jsProvidedContracts.remove(providedKey(contractId, scope))
                    // B-17: only this scope; sibling instances keep their state.
                    stateStore.markJsContractUnprovided(contractId, scope)
                    return@synchronized okEnv(null)
                }
            }

            // -- existing stateWrite path (op='stateWrite' or absent) -----------------
            val stateKey = env["member"] as? String
                ?: return@synchronized errEnv("VALIDATION_FAILED", "Missing member/stateKey")
            val valueWrapped = env["payload"] as? Map<*, *>
            @Suppress("UNCHECKED_CAST")
            val value = (valueWrapped as? Map<String, Any?>)?.get("v")

            // If native does NOT own this binding, JS is the provider.
            // Record it so isProvided / awaitProvided are truthful, and unpark any waiters.
            val nativeOwns = resolveBinding(contractId, scope) != null
            if (!nativeOwns) {
                markJsProvided(contractId, scope)
                parkBuffer.unparkProvided(contractId, scope)
            }
            stateStore.writeFromJs(contractId, scope, stateKey, value, nativeOwns)
        }
    }

    // ============================================================================
    // Internal API (used by BridgeKit)
    // ============================================================================

    /**
     * Register a native provider binding. Returns the BindingEntry.
     * If a binding already exists for (contractId, scope), it is closed with Replacing
     * and replaced.
     */
    internal fun registerBinding(entry: BindingEntry) {
        val delta: Map<String, Any?>
        val callbacks: JsDispatcherCallbacks?
        var replacedStreamTerminators: List<() -> Unit> = emptyList()
        synchronized(lock) {
            val key = bindingKey(entry.contractId, entry.scope)
            finalClosedBindings.remove(key)
            val previous = bindings.put(key, entry)
            if (previous != null && previous.isLive) {
                previous.close(CloseReason.Replacing)
                // The replaced provider's open streams end too (same terminal as a close).
                replacedStreamTerminators = previous.cancelAllStreamJobs()
                // Unpark waiters after a brief grace (handled by consumers via retry after replace)
            }
            // Seed state store with initial values
            for ((stateKey, initial) in entry.adapter.stateInitials) {
                // Normalised at the origin so stateRead, the connect snapshot and observers
                // never hold a Long (BigInt in JS). An out-of-range initial is a codegen or
                // provider bug and fails this provide() loudly.
                stateStore.seedNativeState(entry.contractId, entry.scope, stateKey, WireNumbers.normalizeValue(initial))
            }
            // Unpark any waiting consumers whose fallback chain can resolve this binding.
            parkBuffer.unparkProvided(entry.contractId, entry.scope)
            callbacks = jsCallbacks
            delta = readinessDeltaLocked("provide", entry.contractId, entry.scope, epoch) +
                ("memberHashes" to entry.definition.memberHashes)
        }
        // Subscribe to each provider state flow for change propagation
        for ((stateKey, stateFlow) in entry.adapter.stateFlows()) {
            val collectJob = engineScope.launch {
                stateFlow.collect { value ->
                    val normalized = try {
                        WireNumbers.normalizeValue(value)
                    } catch (e: WireNumberRangeException) {
                        // Keep the last good value: storing this one would make stateRead and
                        // the connect snapshot throw in AnyMapCodec.toAnyMap.
                        diagnostics.trace(
                            "stateRejected", entry.contractId, stateKey, entry.scope.serialize(),
                            code = "VALIDATION_FAILED", epoch = epoch,
                        )
                        return@collect
                    }
                    stateStore.setNativeValue(entry.contractId, entry.scope, stateKey, normalized)
                }
            }
            entry.bindingScope.coroutineContext[Job]?.invokeOnCompletion { collectJob.cancel() }
        }
        for (terminate in replacedStreamTerminators) terminate()
        callbacks?.onStateWrite(delta)
        diagnostics.trace("provide", entry.contractId, scope = entry.scope.serialize(), epoch = epoch)
    }

    /**
     * Resolve binding with instance→feature→global fallback.
     */
    internal fun resolveBinding(contractId: String, scope: Scope): BindingEntry? {
        if (scope is Scope.Instance) {
            bindings[bindingKey(contractId, scope)]?.let { return it }
            bindings[bindingKey(contractId, Scope.Feature(scope.feature))]?.let { return it }
        } else if (scope is Scope.Feature) {
            bindings[bindingKey(contractId, scope)]?.let { return it }
        }
        return bindings[bindingKey(contractId, Scope.Global)]
    }

    /**
     * Remove a binding. Called by Binding.close().
     */
    internal fun removeBinding(entry: BindingEntry) {
        val delta: Map<String, Any?>?
        val callbacks: JsDispatcherCallbacks?
        val streamTerminators: List<() -> Unit>
        synchronized(lock) {
            val key = bindingKey(entry.contractId, entry.scope)
            val removed = bindings.remove(key, entry)
            // B-18: a stale close (the entry was already replaced) must not touch the live
            // replacement's state.
            if (removed) stateStore.markUnprovided(entry.contractId, entry.scope)
            streamTerminators = entry.cancelAllStreamJobs()
            if (removed && entry.closeReason == CloseReason.Final) {
                finalClosedBindings.add(key)
            }
            callbacks = jsCallbacks
            delta = if (removed) readinessDeltaLocked("unprovide", entry.contractId, entry.scope, epoch) else null
        }
        // Terminals call into JS: deliver them outside the engine lock.
        for (terminate in streamTerminators) terminate()
        if (delta != null) callbacks?.onStateWrite(delta)
    }

    /**
     * Await until (contractId, scope) is provided, with timeout.
     * Returns true if provided (native or JS), false if timed out.
     */
    internal suspend fun awaitProvided(
        contractId: String,
        scope: Scope,
        timeoutMs: Long,
        /** True for a wait on behalf of a JS call: a reload fails it (B-15). */
        epochBound: Boolean = false,
    ): Boolean {
        val deferred = synchronized(lock) {
            if (resolveBinding(contractId, scope) != null) return true
            if (isJsProvided(contractId, scope)) return true
            if (isFinalClosed(contractId, scope)) return false
            parkBuffer.park(contractId, scope, epochBound)
        } ?: return false
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            false
        } finally {
            // Release the park slot whatever ended the wait (timeout, caller cancellation).
            // ParkBuffer.park prunes only completed waiters, so a waiter left pending here
            // would hold one of the MAX_PARKED slots forever. No-op if a provide already
            // completed it with true.
            deferred.complete(false)
        }
    }

    /**
     * Is the contract currently provided?
     * Returns true for both native-registered bindings and JS-provided contracts
     * (tracked via markJsProvided when JS calls provide() on the JS registry).
     */
    internal fun isProvided(contractId: String, scope: Scope): Boolean =
        synchronized(lock) { resolveBinding(contractId, scope) != null || isJsProvided(contractId, scope) }

    /**
     * Return the current epoch.
     */
    internal fun currentEpoch(): Long = epoch

    /**
     * Track a JS-provided contract id.
     * Registered implicitly when a JS-directed invoke/stream/stateWrite arrives.
     */
    internal fun markJsProvided(contractId: String) {
        markJsProvided(contractId, Scope.Global)
    }

    internal fun markJsProvided(contractId: String, scope: Scope) {
        jsProvidedContracts.add(providedKey(contractId, scope))
    }

    internal fun getJsCallbacks(): JsDispatcherCallbacks? = jsCallbacks

    /** Counters printed by [dump]; see [EngineCounters]. */
    internal val counters = EngineCounters()

    /** A native->JS fire-and-forget call failed. */
    internal fun recordFireFailure() {
        counters.fireFailures.incrementAndGet()
        diagnostics.recordFireFail()
    }

    /** [count] stream values were evicted by a drop-oldest buffer before delivery. */
    internal fun recordDrops(count: Long) {
        counters.drops.addAndGet(count)
        repeat(count.toInt()) { diagnostics.recordDrop() }
    }

    // ---- native->JS calls in flight (B-19) ----------------------------------------

    private class OutboundCall(
        val deferred: kotlinx.coroutines.CompletableDeferred<Map<String, Any?>>,
        val contractId: String,
        val member: String,
        val scope: Scope,
    )

    private val outboundInFlight = ConcurrentHashMap<Long, OutboundCall>()
    private val outboundIds = AtomicLong(0)

    /**
     * Track a native->JS call sent through [callbacks] so a reload fails it at once. If the
     * runtime was already replaced, [deferred] is failed immediately. Returns the id to pass
     * to [untrackOutbound] when the call ends.
     */
    internal fun trackOutbound(
        callbacks: JsDispatcherCallbacks,
        deferred: kotlinx.coroutines.CompletableDeferred<Map<String, Any?>>,
        contractId: String,
        member: String,
        scope: Scope,
    ): Long = synchronized(lock) {
        val id = outboundIds.incrementAndGet()
        if (jsCallbacks !== callbacks) {
            deferred.complete(reloadedEnv(contractId, member, scope))
        } else {
            outboundInFlight[id] = OutboundCall(deferred, contractId, member, scope)
        }
        id
    }

    internal fun untrackOutbound(id: Long) {
        outboundInFlight.remove(id)
    }

    private fun reloadedEnv(contractId: String, member: String, scope: Scope) = errEnv(
        "BRIDGE_NOT_READY",
        "JS runtime reloaded while the call to '$member' on '$contractId' was in flight",
        contractId, member, scope,
    )

    // ---- JS connection listeners ----------------------------------------------

    /** One registration; [closed] is read at delivery time so a close wins over a queued delivery. */
    private class ConnectionListener(val listener: (Long) -> Unit) {
        @Volatile var closed = false
    }

    private val connectionListeners = java.util.concurrent.CopyOnWriteArrayList<ConnectionListener>()

    /**
     * Serial lane for listener delivery: connections are delivered in epoch order, off the
     * connecting (JS) thread and outside [lock], so a slow or re-entrant listener can neither
     * stall the JS bundle start nor deadlock the engine.
     */
    private val connectionListenerScope =
        CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))

    internal fun addJsConnectionListener(listener: (Long) -> Unit): java.io.Closeable {
        val registration = ConnectionListener(listener)
        connectionListeners.add(registration)
        return java.io.Closeable {
            registration.closed = true
            connectionListeners.remove(registration)
        }
    }

    private fun notifyJsConnectionListeners(newEpoch: Long, listeners: List<ConnectionListener>) {
        if (listeners.isEmpty()) return
        connectionListenerScope.launch {
            for (registration in listeners) {
                if (registration.closed) continue
                try {
                    registration.listener(newEpoch)
                } catch (e: Throwable) {
                    // Throwable: a host Error must not kill the lane for the other listeners.
                    diagnostics.trace(
                        "jsConnectionListenerFailed", "engine",
                        code = e.javaClass.simpleName, epoch = newEpoch,
                    )
                }
            }
        }
    }

    // ---- JS→native stream channels (for consume-side flow) ---------------------

    internal val jsStreamChannels = ConcurrentHashMap<String, Channel<Map<String, Any?>>>()
    internal val jsStreamEnds = ConcurrentHashMap<String, kotlinx.coroutines.CompletableDeferred<Map<String, Any?>>>()

    // ============================================================================
    // Private helpers
    // ============================================================================

    private suspend fun invokeWithReadiness(
        contractId: String,
        scope: Scope,
        member: String,
        payload: Map<String, Any?>?,
        epochEnv: Long,
        currentEpoch: Long,
        correlationId: String,
        env: Map<String, Any?>,
    ): Map<String, Any?> {
        var binding = resolveBinding(contractId, scope)

        if (binding == null) {
            if (isFinalClosed(contractId, scope)) {
                return errEnv("CONTRACT_NOT_PROVIDED", "Contract '$contractId' not provided in scope ${scope.serialize()}", contractId, member, scope)
            }
            val provided = awaitProvided(contractId, scope, readinessTimeoutMs, epochBound = true)
            if (!provided) {
                return errEnv(
                    "CONTRACT_NOT_PROVIDED",
                    "Contract '$contractId' not provided in scope ${scope.serialize()} after ${readinessTimeoutMs}ms",
                    contractId, member, scope,
                )
            }
            binding = resolveBinding(contractId, scope)
                ?: return errEnv("CONTRACT_NOT_PROVIDED", "Contract '$contractId' vanished after park", contractId, member, scope)
        }

        // Wire hash skew check before dispatch (enforced only in strict mode).
        checkContractHash(contractId, member, scope, binding, env)?.let { return it }

        return try {
            val result = withTimeout(callTimeoutMs) {
                binding.adapter.invoke(member, payload)
            }
            // Normalised here, inside the try: AnyMapCodec.toAnyMap would otherwise throw in
            // the completion callback before the JS promise is resolved, and it would hang.
            okEnv(WireNumbers.normalizeValue(result))
        } catch (e: TimeoutCancellationException) {
            errEnv("TIMEOUT", "Call to '$member' on '$contractId' timed out after ${callTimeoutMs}ms", contractId, member, scope)
        } catch (e: com.bridgekit.runtime.BridgeKitDecodeException) {
            errEnv("VALIDATION_FAILED", "Decode failed for '$member' on '$contractId': ${e.message}", contractId, member, scope)
        } catch (e: Throwable) {
            // Throwable, not Exception: an Error from the provider (e.g. TODO() →
            // NotImplementedError) used to escape, kill this coroutine and leave `complete`
            // uncalled, so the JS promise hung until its own timeout.
            if (isUnknownMember(e, UNKNOWN_MEMBER_PREFIX, member)) {
                errEnv("METHOD_NOT_FOUND", "Unknown member '$member' on '$contractId': ${e.message}", contractId, member, scope)
            } else {
                errEnv("PROVIDER_ERROR", "${e.javaClass.simpleName}: ${e.message}", contractId, member, scope)
            }
        }
    }

    /**
     * True only for the generated adapter's unknown-member signal: its `else ->` branch
     * throws `IllegalArgumentException("Unknown member: $member")` (or
     * `"Unknown sync member: $member"`). Any other IllegalArgumentException — a provider's
     * `require()` included — is a provider failure, not a missing member.
     */
    private fun isUnknownMember(e: Throwable, prefix: String, member: String): Boolean =
        e is IllegalArgumentException && e.message == "$prefix$member"

    private fun buildNativeStateSnapshot(): List<Map<String, Any?>> {
        synchronized(lock) {
            return buildNativeStateSnapshotLocked()
        }
    }

    private fun buildNativeStateSnapshotLocked(): List<Map<String, Any?>> {
        val snapshot = mutableListOf<Map<String, Any?>>()
        for ((_, entry) in bindings) {
            if (!entry.isLive) continue
            for ((stateKey, _) in entry.adapter.stateInitials) {
                val bv = stateStore.read(entry.contractId, entry.scope, stateKey, null)
                val value = bv.valueOrNull()
                snapshot.add(mapOf(
                    "contractId" to entry.contractId,
                    "key" to stateKey,
                    "scope" to scopeToEnvMap(entry.scope),
                    "v" to value,
                ))
            }
        }
        return snapshot
    }

    private fun buildNativeProvidedLocked(): List<Map<String, Any?>> = bindings.values
        .filter { it.isLive }
        .map { entry ->
            mapOf(
                "contractId" to entry.contractId,
                "scope" to scopeToEnvMap(entry.scope),
                // Capability info (item 11, additive): older peers ignore it.
                "memberHashes" to entry.definition.memberHashes,
            )
        }

    private fun isJsProvided(contractId: String, scope: Scope): Boolean = candidateScopes(scope)
        .any { candidate -> jsProvidedContracts.contains(providedKey(contractId, candidate)) }

    private fun isFinalClosed(contractId: String, scope: Scope): Boolean = synchronized(lock) {
        candidateScopes(scope).any { candidate -> finalClosedBindings.contains(bindingKey(contractId, candidate)) }
    }

    private fun candidateScopes(scope: Scope): List<Scope> = when (scope) {
        is Scope.Instance -> listOf(scope, Scope.Feature(scope.feature), Scope.Global)
        is Scope.Feature -> listOf(scope, Scope.Global)
        is Scope.Global -> listOf(Scope.Global)
    }

    private fun readinessDeltaLocked(op: String, contractId: String, scope: Scope, epoch: Long): Map<String, Any?> = mapOf(
        "op" to op,
        "contractId" to contractId,
        "scope" to scopeToEnvMap(scope),
        "epoch" to epoch,
        "seq" to ++readinessSeq,
        "member" to "",
        "correlationId" to "",
    )

    internal fun dump(): String = buildString {
        appendLine("epoch=$epoch bindings=${bindings.size} streamPumps=${streamPumpJobs.size}")
        for ((key, entry) in bindings) {
            appendLine("binding|$key|live=${entry.isLive}")
        }
        appendLine(parkBuffer.dump())
        appendLine(stateStore.dump())
        appendLine(counters.line())
    }

    // ============================================================================
    // Envelope helpers
    // ============================================================================

    private fun parseScopeEnv(env: Map<String, Any?>): Scope {
        val scopeObj = env["scope"] as? Map<*, *> ?: return Scope.Global
        @Suppress("UNCHECKED_CAST")
        return Scope.fromEnvelopeMap(scopeObj as Map<String, Any?>)
    }

    private fun extractPayload(env: Map<String, Any?>): Map<String, Any?>? {
        val p = env["payload"] ?: return null
        @Suppress("UNCHECKED_CAST")
        return p as? Map<String, Any?>
    }

    /**
     * Wire hash skew check. Compares the caller's envelope contractHash against the
     * native binding's generated contractHash.
     *
     * Returns an INCOMPATIBLE_CONTRACT error envelope ONLY when [strictHashCheck] is
     * enabled AND the hashes both exist and differ. In observe mode (default) or when
     * either hash is absent, it records the skew for diagnostics and returns null.
     */
    private fun checkContractHash(
        contractId: String,
        member: String,
        scope: Scope,
        binding: BindingEntry,
        env: Map<String, Any?>,
    ): Map<String, Any?>? {
        val callerHash = env["contractHash"] as? String ?: return null
        val receiverHash = binding.definition.contractHash
        if (callerHash == receiverHash) return null

        // Skew detected. Always record it for observability.
        diagnostics.trace(
            "hashSkew", contractId, member, scope.serialize(),
            code = "INCOMPATIBLE_CONTRACT", epoch = epoch,
        )
        if (!strictHashCheck) return null

        return buildMap {
            put("ok", false)
            put("code", "INCOMPATIBLE_CONTRACT")
            put(
                "message",
                "Contract '$contractId' hash mismatch: caller=$callerHash receiver=$receiverHash",
            )
            put("contractId", contractId)
            put("member", member)
            put("scope", scopeToEnvMap(scope))
            put("details", mapOf("callerHash" to callerHash, "receiverHash" to receiverHash))
        }
    }

    internal companion object {
        const val STREAM_BUFFER_CAPACITY = 64

        // Messages of the generated InboundContractAdapter's `else ->` branches
        // (packages/cli/src/emit/assemble.ts). Generated API V1: frozen.
        private const val UNKNOWN_MEMBER_PREFIX = "Unknown member: "
        private const val UNKNOWN_SYNC_MEMBER_PREFIX = "Unknown sync member: "

        fun okEnv(value: Any?): Map<String, Any?> = mapOf("ok" to true, "value" to value)

        fun errEnv(
            code: String,
            message: String,
            contractId: String? = null,
            member: String? = null,
            scope: Scope? = null,
        ): Map<String, Any?> = buildMap {
            put("ok", false)
            put("code", code)
            put("message", message)
            if (contractId != null) put("contractId", contractId)
            if (member != null) put("member", member)
            if (scope != null) put("scope", scopeToEnvMap(scope))
        }

        fun scopeToEnvMap(scope: Scope): Map<String, Any?> = when (scope) {
            is Scope.Global -> mapOf("kind" to "global")
            is Scope.Feature -> mapOf("kind" to "feature", "feature" to scope.name)
            is Scope.Instance -> mapOf("kind" to "instance", "feature" to scope.feature, "instance" to scope.tag)
        }
    }
}
