package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.OutboundCallerImpl
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Per-engine counters printed by `dump()`: fire failures (item 7) and slow-consumer drops
 * (item 12). One drop = one value a consumer never received because a 64-entry
 * drop-oldest buffer evicted it.
 */
class EngineCountersTest {

    private fun newRouter() = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 1_000, callTimeoutMs = 2_000)

    private fun Router.counter(name: String): Long =
        Regex("\\b$name=(\\d+)").find(dump())?.groupValues?.get(1)?.toLong()
            ?: error("no $name in dump:\n${dump()}")

    private fun awaitUntil(timeoutMs: Long = 3_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < deadline) Thread.sleep(5)
    }

    // ---- item 7: calls, errors, fire failures ----------------------------------

    @Test
    fun `dump prints the counter line`() {
        assertTrue(
            newRouter().dump().lines().any {
                it.matches(Regex("calls=\\d+ errors=\\d+ drops=\\d+ fireFailures=\\d+ decodeFailures=\\d+"))
            },
        )
    }

    @Test
    fun `a failed fire-and-forget call is counted, a successful one is not`() {
        val router = newRouter()
        val stub = StubJsDispatcher()
        router.connectDispatcher(emptyMap(), stub.asCallbacks())
        val caller = OutboundCallerImpl("js.events", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 2_000)

        caller.fire("track", null)
        awaitUntil { stub.invocations.size == 1 }
        Thread.sleep(100)
        assertEquals(0L, router.counter("fireFailures"))

        stub.nextInvokeResponse = mapOf("ok" to false, "code" to "PROVIDER_ERROR", "message" to "js threw")
        caller.fire("track", null)
        awaitUntil { router.counter("fireFailures") == 1L }
        assertEquals(1L, router.counter("fireFailures"))
    }

    @Test
    fun `calls and errors count JS-to-native invokes`() {
        val router = newRouter()
        val adapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = emptyMap()
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? =
                if (member == "bad") throw IllegalStateException("x") else "ok"
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = "ok"
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
            override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
        }
        val definition = object : BridgeContractDefinition<Any, Any>("native.calls", "h", emptyMap()) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        router.registerBinding(BindingEntry(definition, Scope.Global, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default)))
        val done = LinkedBlockingQueue<Map<String, Any?>>()
        for (member in listOf("good", "bad")) {
            router.invoke(mapOf("contractId" to "native.calls", "member" to member, "scope" to mapOf("kind" to "global"))) { done.add(it) }
            done.poll(3, TimeUnit.SECONDS)
        }
        router.invokeSync(mapOf("contractId" to "native.calls", "member" to "s", "scope" to mapOf("kind" to "global")))

        assertEquals(3L, router.counter("calls"))
        assertEquals(1L, router.counter("errors"))
    }

    // ---- item 12: slow-consumer drops -------------------------------------------

    @Test
    fun `a slow native consumer of a JS stream counts every dropped value`() = runBlocking {
        val router = newRouter()
        val stub = StubJsDispatcher()
        router.connectDispatcher(emptyMap(), stub.asCallbacks())
        val caller = OutboundCallerImpl("js.stream", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 2_000)
        val gate = CompletableDeferred<Unit>()
        val delivered = AtomicInteger(0)

        val collecting = async(Dispatchers.Default) {
            caller.stream("numbers", null).collect {
                delivered.incrementAndGet()
                gate.await() // stuck on the first value until JS has sent everything
            }
        }
        awaitUntil { stub.streamOpens.isNotEmpty() }
        val streamId = stub.streamOpens.single()["streamId"] as String
        val emitted = 500
        for (i in 0 until emitted) router.emitFromJs(streamId, mapOf("v" to i.toDouble()))
        router.endFromJs(streamId, mapOf("ok" to true))
        gate.complete(Unit)
        withTimeout(5_000) { collecting.await() }

        val drops = router.counter("drops")
        assertTrue("expected drops, got $drops", drops > 0)
        assertEquals(emitted.toLong(), delivered.get() + drops)
    }

    @Test
    fun `a slow JS consumer of a native stream counts every dropped value`() {
        val router = newRouter()
        val emitted = 500
        val upstreamDone = AtomicBoolean(false)
        val adapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = emptyMap()
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = null
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = flow {
                for (i in 0 until emitted) emit(i.toDouble())
                upstreamDone.set(true)
            }
            override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
        }
        val definition = object : BridgeContractDefinition<Any, Any>("native.burst", "h", emptyMap()) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        router.registerBinding(BindingEntry(definition, Scope.Global, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default)))
        val released = CountDownLatch(1)
        val delivered = AtomicInteger(0)
        val ends = LinkedBlockingQueue<Map<String, Any?>>()

        router.openStream(
            mapOf("contractId" to "native.burst", "member" to "burst", "scope" to mapOf("kind" to "global")),
            onNext = {
                delivered.incrementAndGet()
                released.await(5, TimeUnit.SECONDS) // JS is busy until the provider is done
            },
            onEnd = { ends.add(it) },
        )
        awaitUntil { upstreamDone.get() }
        released.countDown()

        assertEquals(true, ends.poll(5, TimeUnit.SECONDS)?.get("ok"))
        val drops = router.counter("drops")
        assertTrue("expected drops, got $drops", drops > 0)
        assertEquals(emitted.toLong(), delivered.get() + drops)
    }
}
