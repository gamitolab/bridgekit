package com.bridgekit

import com.bridgekit.core.BridgeKit
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * A provider value that is null at the top level reaches JS as an explicit null: `value: null`
 * in the ok envelope of invoke and invokeSync, and `v: null` in stream values, stateRead and
 * state observers. The key must be present, not omitted (iOS had a production bug here).
 */
class NullValueEnvelopeTest {

    private val state = MutableStateFlow<Any?>("set")

    private object Nulls : BridgeContractDefinition<MutableStateFlow<Any?>, Any>("nulls.probe", "h", emptyMap()) {
        override fun inbound(impl: MutableStateFlow<Any?>): InboundContractAdapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = mapOf("maybe" to "set")
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = null
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = flowOf(null, "after")
            override fun stateFlows(): Map<String, StateFlow<Any?>> = mapOf("maybe" to impl)
        }
        override fun outbound(caller: OutboundCaller): Any = Any()
    }

    private val router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
    private val global = mapOf("kind" to "global")
    private fun env(member: String) = mapOf("contractId" to "nulls.probe", "member" to member, "scope" to global)

    private fun assertExplicitNull(map: Map<String, Any?>?, key: String) {
        assertTrue("'$key' missing in $map", map != null && map.containsKey(key))
        assertEquals(null, map!![key])
    }

    @Test
    fun `null results and values are explicit in every envelope`() {
        router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())
        BridgeKit(router).provide(Nulls) { state }

        val done = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(env("get")) { done.add(it) }
        val invoked = done.poll(3, TimeUnit.SECONDS)!!
        assertEquals(true, invoked["ok"])
        assertExplicitNull(invoked, "value")

        val synced = router.invokeSync(env("getSync"))
        assertEquals(true, synced["ok"])
        assertExplicitNull(synced, "value")

        val values = CopyOnWriteArrayList<Map<String, Any?>>()
        val ends = LinkedBlockingQueue<Map<String, Any?>>()
        router.openStream(env("items"), onNext = { values.add(it) }, onEnd = { ends.add(it) })
        assertEquals(true, ends.poll(3, TimeUnit.SECONDS)?.get("ok"))
        assertExplicitNull(values.first(), "v")
        assertEquals("after", values[1]["v"])

        val observed = CopyOnWriteArrayList<Map<String, Any?>>()
        router.stateObserve(env("maybe")) { observed.add(it) }
        state.value = null
        val deadline = System.currentTimeMillis() + 3_000
        while (observed.none { it.containsKey("v") && it["v"] == null } && System.currentTimeMillis() < deadline) {
            Thread.sleep(5)
        }
        assertExplicitNull(observed.last(), "v")
        @Suppress("UNCHECKED_CAST")
        val read = router.stateRead(env("maybe"))["value"] as Map<String, Any?>
        assertExplicitNull(read, "v")
    }
}
