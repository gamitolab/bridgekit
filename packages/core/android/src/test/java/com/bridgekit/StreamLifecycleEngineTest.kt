package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.CloseReason
import com.bridgekit.core.OutboundCallerImpl
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Stream lifecycle in the engine: B-12 (replaced binding), B-13 / B-20 (bookkeeping of
 * finished streams), B-21 (error terminal scope) and B-14 (JS-provided stream ordering).
 */
class StreamLifecycleEngineTest {

    private val contractId = "stream.lifecycle"

    /** `ticks` emits [label] once and stays open; `finite` emits once and completes; `boom` fails. */
    private class LabelledAdapter(private val label: String) : InboundContractAdapter {
        override val stateInitials: Map<String, Any?> = emptyMap()
        override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = null
        override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
        override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = when (member) {
            "ticks" -> flow {
                emit(label)
                awaitCancellation()
            }
            "finite" -> flowOf(label)
            "boom" -> flow { throw IllegalStateException("upstream failed") }
            else -> throw IllegalArgumentException("Unknown stream: $member")
        }
        override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
    }

    private class Consumer {
        val values = CopyOnWriteArrayList<Map<String, Any?>>()
        val ends = LinkedBlockingQueue<Map<String, Any?>>()
    }

    private fun newRouter(engineScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)) =
        Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 1_000, engineScope = engineScope)

    private fun Router.provide(label: String, scope: Scope = Scope.Global): BindingEntry {
        val adapter = LabelledAdapter(label)
        val definition = object : BridgeContractDefinition<Any, Any>(contractId, "h", emptyMap()) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        val entry = BindingEntry(definition, scope, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default))
        registerBinding(entry)
        return entry
    }

    private fun Router.open(
        member: String,
        scopeEnv: Map<String, Any?> = mapOf("kind" to "global"),
        consumer: Consumer = Consumer(),
        onEnd: (Map<String, Any?>) -> Unit = {},
    ): Pair<String, Consumer> {
        val streamId = openStream(
            mapOf("contractId" to contractId, "member" to member, "scope" to scopeEnv),
            onNext = { consumer.values.add(it) },
            onEnd = { consumer.ends.add(it); onEnd(it) },
        )
        return streamId to consumer
    }

    private fun Router.streamPumpCount(): Int =
        Regex("streamPumps=(\\d+)").find(dump())!!.groupValues[1].toInt()

    private fun awaitUntil(timeoutMs: Long = 3_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < deadline) Thread.sleep(5)
    }

    // ---- B-12 -------------------------------------------------------------------------

    @Test
    fun `B-12 a stream reopened from the old stream's onEnd reaches the new provider`() {
        repeat(20) { round ->
            val router = newRouter()
            router.provide("old")
            val reopened = LinkedBlockingQueue<Consumer>()
            val (_, first) = router.open("ticks", onEnd = {
                // Reopen synchronously from inside the terminal, as a JS auto-reopen does.
                reopened.add(router.open("ticks").second)
            })
            awaitUntil { first.values.isNotEmpty() }

            router.provide("new") // replaces "old": its stream ends with CONTRACT_NOT_PROVIDED

            assertEquals("round $round", "CONTRACT_NOT_PROVIDED", first.ends.poll(3, TimeUnit.SECONDS)?.get("code"))
            val second = reopened.poll(3, TimeUnit.SECONDS)!!
            awaitUntil { second.values.isNotEmpty() }
            assertEquals("round $round", listOf(mapOf("v" to "new")), second.values.toList())
        }
    }
}
