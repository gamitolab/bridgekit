package com.bridgekit

import com.bridgekit.core.Binding
import com.bridgekit.core.BridgeDispatch
import com.bridgekit.core.BridgeKit
import com.bridgekit.core.BridgeKitApi
import com.bridgekit.core.CloseReason
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.Closeable
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Item 8: `eager` is deprecated and has no effect; a factory that throws leaves the
 * previous provider in place. Item 9: hosts test against [BridgeKitApi] with their own fake.
 */
class ProvideApiShapeTest {

    private object Echo : BridgeContractDefinition<String, Any>("api.echo", "h", emptyMap()) {
        override fun inbound(impl: String): InboundContractAdapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = emptyMap()
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = impl
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = impl
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
            override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
        }
        override fun outbound(caller: OutboundCaller): Any = Any()
    }

    private val router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
    private val bridgeKit = BridgeKit(router)

    private fun call(): Any? {
        val done = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(mapOf("contractId" to "api.echo", "member" to "m", "scope" to mapOf("kind" to "global"))) { done.add(it) }
        return done.poll(3, TimeUnit.SECONDS)!!["value"]
    }

    // ---- item 8: provide without eager ------------------------------------------

    @Test
    fun `a throwing factory leaves the previous provider live and registered`() {
        val previous = bridgeKit.provide(Echo) { "previous" }

        val thrown = runCatching { bridgeKit.provide(Echo) { error("factory failed") } }.exceptionOrNull()

        assertEquals("factory failed", thrown?.message)
        assertTrue(previous.isLive)
        assertEquals("previous", call())
    }

    @Suppress("DEPRECATION")
    @Test
    fun `eager is accepted for source compatibility and changes nothing`() {
        for (eager in listOf(true, false)) {
            var calls = 0
            bridgeKit.provide(Echo, Scope.Global, eager) { calls++; "v$eager" }
            assertEquals(1, calls)
            assertEquals("v$eager", call())
        }
        bridgeKit.provide(definition = Echo, scope = Scope.Global, eager = true, dispatch = BridgeDispatch.Engine, factory = { "named" })
        assertEquals("named", call())
    }

    @Test
    fun `every call shape without eager resolves to the primary overload`() {
        val api: BridgeKitApi = bridgeKit
        api.provide(Echo) { "a" }
        api.provide(Echo, Scope.Global) { "b" }
        api.provide(Echo, Scope.Global, BridgeDispatch.Engine) { "c" }
        api.provide(Echo, dispatch = BridgeDispatch.Main) { "d" }
        api.provide(Echo, factory = { "e" })
        api.provide(definition = Echo, scope = Scope.Global, dispatch = BridgeDispatch.Engine, factory = { "f" })
        assertEquals("f", call())
    }

    // ---- item 9: hosts fake BridgeKitApi -----------------------------------------

    /** The supported test pattern for hosts: depend on BridgeKitApi and fake it. */
    private class FakeBridgeKit : BridgeKitApi {
        val provided = mutableListOf<String>()
        override fun <P : Any, C : Any> provide(
            definition: BridgeContractDefinition<P, C>,
            scope: Scope,
            dispatch: BridgeDispatch,
            factory: () -> P,
        ): Binding {
            provided += definition.id
            factory()
            return object : Binding {
                override val contractId = definition.id
                override val scope = scope
                override val isLive = true
                override fun close(reason: CloseReason) {}
            }
        }
        override suspend fun <P : Any, C : Any> consume(definition: BridgeContractDefinition<P, C>, scope: Scope): C =
            error("not used")
        override fun <P : Any, C : Any> isProvided(definition: BridgeContractDefinition<P, C>, scope: Scope) =
            definition.id in provided
        override fun addJsConnectionListener(listener: (epoch: Long) -> Unit): Closeable = Closeable {}
    }

    @Suppress("DEPRECATION")
    @Test
    fun `a host fake implements BridgeKitApi`() {
        val fake: BridgeKitApi = FakeBridgeKit()
        fake.provide(Echo) { "x" }
        fake.provide(Echo, Scope.Global, true) { "y" } // the deprecated overload forwards to the fake
        assertTrue(fake.isProvided(Echo))
        assertEquals(listOf("api.echo", "api.echo"), (fake as FakeBridgeKit).provided)
    }
}
