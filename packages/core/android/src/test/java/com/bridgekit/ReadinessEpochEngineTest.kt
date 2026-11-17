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
}
