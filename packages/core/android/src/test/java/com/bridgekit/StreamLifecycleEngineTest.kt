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

    // ---- B-13 / B-20 ---------------------------------------------------------------------

    @Test
    fun `B-13 a stream that ends before openStream returns leaves no pump behind`() {
        // Unconfined runs the whole stream inside openStream, before it records the pump.
        val router = newRouter(CoroutineScope(SupervisorJob() + Dispatchers.Unconfined))
        val entry = router.provide("x")

        val (_, consumer) = router.open("finite")

        assertEquals(mapOf("ok" to true, "value" to null), consumer.ends.poll(1, TimeUnit.SECONDS))
        assertEquals(0, router.streamPumpCount())
        assertEquals("binding registrations", 0, entry.openStreamCount)
    }

    @Test
    fun `B-20 binding stream registrations are pruned on natural end, closeStream and epoch swap`() {
        val router = newRouter()
        val entry = router.provide("x")

        // Natural end.
        val (_, finite) = router.open("finite")
        finite.ends.poll(3, TimeUnit.SECONDS)
        awaitUntil { entry.openStreamCount == 0 }
        assertEquals("after natural end", 0, entry.openStreamCount)

        // JS closeStream.
        val (closedId, closed) = router.open("ticks")
        awaitUntil { closed.values.isNotEmpty() }
        router.closeStream(closedId)
        assertEquals("after closeStream", 0, entry.openStreamCount)

        // Epoch swap (JS reload): the binding outlives the reload, its stream does not.
        val (_, swapped) = router.open("ticks")
        awaitUntil { swapped.values.isNotEmpty() }
        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())
        assertEquals("after epoch swap", 0, entry.openStreamCount)
        assertEquals(0, router.streamPumpCount())

        // Closing the binding afterwards sends nothing more to the swapped stream.
        entry.close(CloseReason.Final)
        router.removeBinding(entry)
        assertEquals(0, swapped.ends.size)
    }

    // ---- B-21 ------------------------------------------------------------------------------

    @Test
    fun `B-21 a stream error terminal carries the envelope scope map`() {
        val router = newRouter()
        router.provide("x", Scope.Feature("checkout"))
        val scopeEnv = mapOf("kind" to "feature", "feature" to "checkout")

        val (_, consumer) = router.open("boom", scopeEnv)

        val end = consumer.ends.poll(3, TimeUnit.SECONDS)!!
        assertEquals(false, end["ok"])
        assertEquals(scopeEnv, end["scope"])
    }

    // ---- B-14 ------------------------------------------------------------------------------

    @Test
    fun `B-14 a JS-provided stream delivers every value before its terminal, in order`() = runBlocking {
        repeat(300) { round ->
            val router = newRouter()
            val stub = StubJsDispatcher()
            router.connectDispatcher(emptyMap(), stub.asCallbacks())
            val caller = OutboundCallerImpl("js.stream", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 1_000)

            val collected = async(Dispatchers.Default) { caller.stream("numbers", null).toList() }
            awaitUntil { stub.streamOpens.isNotEmpty() }
            val streamId = stub.streamOpens.single()["streamId"] as String
            // JS emits a short burst (under the 64 buffer) and ends, all on one thread.
            for (i in 0 until 10) router.emitFromJs(streamId, mapOf("v" to i.toDouble()))
            router.endFromJs(streamId, mapOf("ok" to true))

            val values = withTimeout(3_000) { collected.await() }
            assertEquals("round $round", (0 until 10).map { it.toDouble() }, values)
        }
    }

    @Test
    fun `B-14 an error terminal still arrives after the values`() = runBlocking {
        val router = newRouter()
        val stub = StubJsDispatcher()
        router.connectDispatcher(emptyMap(), stub.asCallbacks())
        val caller = OutboundCallerImpl("js.stream", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 1_000)
        val received = CopyOnWriteArrayList<Any?>()

        val outcome = async(Dispatchers.Default) {
            runCatching { caller.stream("numbers", null).collect { received.add(it) } }
        }
        awaitUntil { stub.streamOpens.isNotEmpty() }
        val streamId = stub.streamOpens.single()["streamId"] as String
        router.emitFromJs(streamId, mapOf("v" to 1.0))
        router.endFromJs(streamId, mapOf("ok" to false, "code" to "PROVIDER_ERROR", "message" to "js failed"))

        val error = withTimeout(3_000) { outcome.await() }.exceptionOrNull()
        assertEquals(listOf<Any?>(1.0), received.toList())
        assertTrue("expected a BridgeKitException, got $error", error is com.bridgekit.core.BridgeKitException)
    }
}
