package com.bridgekit.core

import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel

/**
 * Internal representation of a live provider binding.
 *
 * Holds the adapter and a coroutine scope tied to its lifetime.
 * Scope is cancelled when the binding is closed, which cancels all:
 *  - open stream pump Jobs tied to this binding
 *  - ongoing state flow collection jobs
 */
internal class BindingEntry(
    val definition: BridgeContractDefinition<*, *>,
    override val scope: Scope,
    val adapter: InboundContractAdapter,
    val bindingScope: CoroutineScope,
) : Binding {

    override val contractId: String get() = definition.id

    @Volatile
    private var _isLive = true
    override val isLive: Boolean get() = _isLive

    @Volatile
    internal var closeReason: CloseReason? = null
        private set

    /** An open native→JS stream of this binding and how to end it when the binding closes. */
    private class StreamRegistration(val job: Job, val onBindingClosed: () -> Unit)

    // ConcurrentHashMap — safe for concurrent put (JS/Nitro thread) vs
    // cancelAllStreamJobs (engine thread). Prevents ConcurrentModificationException.
    private val streamJobs = java.util.concurrent.ConcurrentHashMap<String, StreamRegistration>()

    override fun close(reason: CloseReason) {
        if (!_isLive) return
        closeReason = reason
        _isLive = false
        bindingScope.cancel("Binding closed: $reason")
    }

    /**
     * Track an open stream. [onBindingClosed] delivers the stream's binding-closed terminal;
     * it is run when the binding closes (see [cancelAllStreamJobs]) and must be idempotent
     * against the stream's own terminal.
     */
    fun registerStreamJob(streamId: String, job: Job, onBindingClosed: () -> Unit = {}) {
        // Recheck _isLive after acquiring the slot. If the binding was closed between
        // the caller's check and this put, end the stream immediately so it doesn't linger.
        streamJobs[streamId] = StreamRegistration(job, onBindingClosed)
        if (!_isLive) {
            if (streamJobs.remove(streamId) != null) {
                job.cancel("Binding already closed at registerStreamJob time")
                onBindingClosed()
            }
        }
    }

    /** Open streams still registered on this binding (diagnostics and tests). */
    internal val openStreamCount: Int get() = streamJobs.size

    /** Forget a stream that ended on its own (or was closed by JS) without cancelling anything. */
    fun unregisterStream(streamId: String) {
        streamJobs.remove(streamId)
    }

    fun cancelStreamJob(streamId: String) {
        streamJobs.remove(streamId)?.job?.cancel("Stream closed by engine")
    }

    /**
     * Cancel every open stream job and return their binding-closed terminal deliveries.
     * The caller runs the returned functions outside any engine lock: they call into JS.
     */
    fun cancelAllStreamJobs(): List<() -> Unit> {
        val terminators = mutableListOf<() -> Unit>()
        for (streamId in streamJobs.keys.toList()) {
            val registration = streamJobs.remove(streamId) ?: continue
            registration.job.cancel("Binding closed")
            terminators.add(registration.onBindingClosed)
        }
        return terminators
    }
}
