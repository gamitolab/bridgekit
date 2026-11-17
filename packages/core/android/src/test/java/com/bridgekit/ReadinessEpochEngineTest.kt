package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.BridgeKitException
import com.bridgekit.core.CloseReason
import com.bridgekit.core.OutboundCallerImpl
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.BridgeValue
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.JsDispatcherCallbacks
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Readiness across reloads and closes: B-15 (parked waiters on connect), B-17 (scoped
 * unprovide), B-18 (stale close) and B-19 (in-flight native->JS calls on reload).
 */
class ReadinessEpochEngineTest {

    private fun newRouter(readinessTimeoutMs: Long = 2_000) =
        Router(StateStore(replacingGraceMs = 60_000), ParkBuffer(), readinessTimeoutMs = readinessTimeoutMs, callTimeoutMs = 10_000)

    private fun scopeEnv(scope: Scope) = Router.scopeToEnvMap(scope)

    private class CountingAdapter(override val stateInitials: Map<String, Any?> = emptyMap()) : InboundContractAdapter {
        val invokes = AtomicInteger(0)
        override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? { invokes.incrementAndGet(); return "ran" }
        override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
        override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
        override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
    }

    private fun entry(contractId: String, adapter: InboundContractAdapter, scope: Scope = Scope.Global): BindingEntry {
        val definition = object : BridgeContractDefinition<Any, Any>(contractId, "h", emptyMap()) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        return BindingEntry(definition, scope, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default))
    }

    // ---- B-15 -------------------------------------------------------------------------

    @Test
    fun `B-15 a native wait for a JS contract survives the JS connect and resolves on provide`() = runBlocking {
        val router = newRouter()
        val waiting = async(Dispatchers.Default) { router.awaitProvided("js.feature", Scope.Global, 3_000) }
        Thread.sleep(50) // parked

        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())
        assertTrue("still waiting after connect", !waiting.isCompleted)
        router.stateWrite(
            mapOf("op" to "provide", "contractId" to "js.feature", "scope" to scopeEnv(Scope.Global), "epoch" to router.currentEpoch()),
        )

        assertEquals(true, withTimeout(3_000) { waiting.await() })
    }

    @Test
    fun `B-15 a JS call parked by the previous bundle is failed on reload and never reaches the provider`() {
        val router = newRouter()
        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())
        val result = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(
            mapOf("contractId" to "late.native", "member" to "m", "scope" to scopeEnv(Scope.Global), "epoch" to router.currentEpoch()),
        ) { result.add(it) }
        Thread.sleep(50) // parked

        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())
        val adapter = CountingAdapter()
        router.registerBinding(entry("late.native", adapter))

        assertEquals("CONTRACT_NOT_PROVIDED", result.poll(3, TimeUnit.SECONDS)?.get("code"))
        Thread.sleep(100)
        assertEquals(0, adapter.invokes.get())
    }

    // ---- B-17 -------------------------------------------------------------------------

    @Test
    fun `B-17 unprovide of a JS contract affects only that scope`() {
        val router = newRouter()
        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())
        val a = Scope.Instance("list", "a")
        val b = Scope.Instance("list", "b")
        for (scope in listOf(a, b)) {
            router.stateWrite(
                mapOf(
                    "contractId" to "js.list", "member" to "count", "scope" to scopeEnv(scope),
                    "epoch" to router.currentEpoch(), "payload" to mapOf("v" to 1.0),
                ),
            )
        }

        router.stateWrite(mapOf("op" to "unprovide", "contractId" to "js.list", "scope" to scopeEnv(a), "epoch" to router.currentEpoch()))

        assertTrue(router.stateStore.read("js.list", a, "count", null) is BridgeValue.Replacing)
        assertEquals(BridgeValue.Available(1.0), router.stateStore.read("js.list", b, "count", null))
        assertEquals(true, router.isProvided("js.list", b))
    }

    // ---- B-18 -------------------------------------------------------------------------

    @Test
    fun `B-18 a stale close does not mark the live replacement's state Unprovided`() {
        val router = newRouter()
        val old = entry("native.state", CountingAdapter(mapOf("level" to 1.0)))
        val live = entry("native.state", CountingAdapter(mapOf("level" to 2.0)))
        router.registerBinding(old)
        router.registerBinding(live) // replaces old

        // The old handle's close arrives late (it raced the replace).
        old.close(CloseReason.Final)
        router.removeBinding(old)

        assertEquals(BridgeValue.Available(2.0), router.stateStore.read("native.state", Scope.Global, "level", null))
        assertEquals(true, router.isProvided("native.state", Scope.Global))
    }

    // ---- B-19 -------------------------------------------------------------------------

    private fun neverAnswering(onInvoke: () -> Unit = {}) = JsDispatcherCallbacks(
        onInvoke = { _, _ -> onInvoke() }, // never completes
        onStreamOpen = {},
        onStreamClose = {},
        onStateWrite = {},
    )

    private suspend fun expectReloadFailure(call: suspend () -> Any?): BridgeKitException {
        val error = runCatching { withTimeout(2_000) { call() } }.exceptionOrNull()
        assertTrue("expected BridgeKitException, got $error", error is BridgeKitException)
        return error as BridgeKitException
    }

    @Test
    fun `B-19 an in-flight native-to-JS call fails fast with BRIDGE_NOT_READY on reload`() = runBlocking {
        val router = newRouter()
        router.connectDispatcher(emptyMap(), neverAnswering())
        val caller = OutboundCallerImpl("js.slow", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 10_000)

        val call = async(Dispatchers.Default) { expectReloadFailure { caller.invoke("compute", null) } }
        Thread.sleep(50) // in flight
        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())

        val error = call.await()
        assertEquals("BRIDGE_NOT_READY", error.code)
    }

    @Test
    fun `B-19 a reload during the JS dispatch itself still fails the call fast`() = runBlocking {
        val router = newRouter()
        router.connectDispatcher(
            emptyMap(),
            neverAnswering { router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks()) },
        )
        val caller = OutboundCallerImpl("js.slow", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 10_000)

        val error = expectReloadFailure { caller.invoke("compute", null) }

        assertEquals("BRIDGE_NOT_READY", error.code)
    }
}
