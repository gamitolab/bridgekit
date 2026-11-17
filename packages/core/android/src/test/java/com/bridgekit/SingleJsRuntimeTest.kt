package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.BridgeKitException
import com.bridgekit.core.OutboundCallerImpl
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.JsDispatcherCallbacks
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/**
 * B-22: one JS runtime per process. When a second runtime connects, everything of the
 * first one is dropped and nothing calls into it again (same list as iOS).
 */
class SingleJsRuntimeTest {

    /** Everything that reaches one fake JS runtime. */
    private class FakeRuntime {
        val invokes = CopyOnWriteArrayList<Map<String, Any?>>()
        val streamOpens = CopyOnWriteArrayList<Map<String, Any?>>()
        val stateWrites = CopyOnWriteArrayList<Map<String, Any?>>()
        val callbacks = JsDispatcherCallbacks(
            onInvoke = { env, _ -> invokes.add(env) }, // never answers
            onStreamOpen = { streamOpens.add(it) },
            onStreamClose = {},
            onStateWrite = { stateWrites.add(it) },
        )
    }

    private val level = MutableStateFlow<Any?>(1.0)

    private val adapter = object : InboundContractAdapter {
        override val stateInitials: Map<String, Any?> = mapOf("level" to 1.0)
        override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = "ok"
        override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
        override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = flow {
            emit(1.0)
            awaitCancellation()
        }
        override fun stateFlows(): Map<String, StateFlow<Any?>> = mapOf("level" to level)
    }

    private fun awaitUntil(timeoutMs: Long = 3_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < deadline) Thread.sleep(5)
    }

    @Test
    fun `a second runtime connecting drops everything of the first one`() = runBlocking {
        val router = Router(StateStore(replacingGraceMs = 60_000), ParkBuffer(), readinessTimeoutMs = 1_000, callTimeoutMs = 10_000)
        val definition = object : BridgeContractDefinition<Any, Any>("native.host", "h", emptyMap()) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        router.registerBinding(BindingEntry(definition, Scope.Global, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default)))
        val global = mapOf("kind" to "global")
        val first = FakeRuntime()
        router.connectDispatcher(emptyMap(), first.callbacks)
        val oldEpoch = router.currentEpoch()

        // The first runtime: opens a native stream, observes state, provides a JS contract,
        // has a native->JS call in flight and feeds a JS->native stream.
        val streamValues = CopyOnWriteArrayList<Map<String, Any?>>()
        val streamEnds = CopyOnWriteArrayList<Map<String, Any?>>()
        router.openStream(
            mapOf("contractId" to "native.host", "member" to "ticks", "scope" to global, "epoch" to oldEpoch),
            onNext = { streamValues.add(it) }, onEnd = { streamEnds.add(it) },
        )
        val observed = CopyOnWriteArrayList<Map<String, Any?>>()
        router.stateObserve(mapOf("contractId" to "native.host", "member" to "level", "scope" to global)) { observed.add(it) }
        router.stateWrite(mapOf("op" to "provide", "contractId" to "js.feature", "scope" to global, "epoch" to oldEpoch))
        val caller = OutboundCallerImpl("js.feature", Scope.Global, router, readinessTimeoutMs = 1_000, callTimeoutMs = 10_000)
        val inFlight = async(Dispatchers.Default) { runCatching { caller.invoke("compute", null) }.exceptionOrNull() }
        val fed = async(Dispatchers.Default) { runCatching { caller.stream("numbers", null).toList() }.exceptionOrNull() }
        awaitUntil { streamValues.isNotEmpty() && first.invokes.isNotEmpty() && first.streamOpens.isNotEmpty() }
        val fedStreamId = first.streamOpens.single()["streamId"] as String
        val observedBefore = observed.size

        val second = FakeRuntime()
        router.connectDispatcher(emptyMap(), second.callbacks)

        // In-flight call and fed stream fail with BRIDGE_NOT_READY.
        assertEquals("BRIDGE_NOT_READY", (withTimeout(2_000) { inFlight.await() } as BridgeKitException).code)
        assertEquals("BRIDGE_NOT_READY", (withTimeout(2_000) { fed.await() } as BridgeKitException).code)
        // Its JS-provided contract is unprovided until the new runtime provides it.
        assertFalse(router.isProvided("js.feature", Scope.Global))
        // Late traffic from the old runtime is ignored or rejected.
        router.emitFromJs(fedStreamId, mapOf("v" to 9.0))
        router.endFromJs(fedStreamId, mapOf("ok" to true))
        var oldInvoke: Map<String, Any?>? = null
        router.invoke(mapOf("contractId" to "native.host", "member" to "m", "scope" to global, "epoch" to oldEpoch)) { oldInvoke = it }
        awaitUntil { oldInvoke != null }
        assertEquals("BRIDGE_NOT_READY", oldInvoke!!["code"])
        assertEquals(
            "BRIDGE_NOT_READY",
            router.stateWrite(mapOf("contractId" to "js.feature", "member" to "k", "scope" to global, "epoch" to oldEpoch, "payload" to mapOf("v" to 1.0)))["code"],
        )
        // Nothing calls into the old runtime: no terminal for its stream, no observer update.
        level.value = 2.0
        Thread.sleep(200)
        assertTrue("old stream got a terminal: $streamEnds", streamEnds.isEmpty())
        assertEquals(observedBefore, observed.size)
        assertEquals(1, first.invokes.size)
        assertTrue(first.stateWrites.none { it["op"] == "unprovide" || it["op"] == "provide" })
    }
}
