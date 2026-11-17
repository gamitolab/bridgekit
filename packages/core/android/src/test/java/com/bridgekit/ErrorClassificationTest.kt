package com.bridgekit

import com.bridgekit.core.BridgeDispatch
import com.bridgekit.core.BridgeKit
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Item 10: a member the provider does not have is METHOD_NOT_FOUND for methods, sync
 * methods and streams; an unknown union discriminant thrown by generated decode code is
 * VALIDATION_FAILED; any other provider throw stays PROVIDER_ERROR.
 */
class ErrorClassificationTest {

    private val contractId = "errors.probe"
    private lateinit var fakeMain: ExecutorCoroutineDispatcher
    private lateinit var router: Router

    /** Shaped like a generated adapter: same `else ->` sentinels and union decode throw. */
    private object Definition : BridgeContractDefinition<Any, Any>("errors.probe", "h", emptyMap()) {
        override fun inbound(impl: Any): InboundContractAdapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = emptyMap()
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = when (member) {
                "pickShape" -> throw IllegalArgumentException("Unknown Shape discriminant: hexagon")
                "requires" -> throw IllegalArgumentException("count must be positive")
                else -> throw IllegalArgumentException("Unknown member: $member")
            }
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = when (member) {
                "pickShapeSync" -> throw IllegalArgumentException("Unknown Shape discriminant: hexagon")
                else -> throw IllegalArgumentException("Unknown sync member: $member")
            }
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = when (member) {
                "shapes" -> flow { throw IllegalArgumentException("Unknown Shape discriminant: hexagon") }
                else -> throw IllegalArgumentException("Unknown stream: $member")
            }
            override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
        }
        override fun outbound(caller: OutboundCaller): Any = Any()
    }

    @Before
    fun setup() {
        fakeMain = Executors.newSingleThreadExecutor { Thread(it, "fake-main") }.asCoroutineDispatcher()
        Dispatchers.setMain(fakeMain)
        router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        fakeMain.close()
    }

    private fun env(member: String) = mapOf("contractId" to contractId, "member" to member, "scope" to mapOf("kind" to "global"))

    private fun invoke(member: String): Map<String, Any?> {
        val done = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(env(member)) { done.add(it) }
        return done.poll(3, TimeUnit.SECONDS)!!
    }

    private fun streamEnd(member: String): Map<String, Any?> {
        val done = LinkedBlockingQueue<Map<String, Any?>>()
        router.openStream(env(member), onNext = {}, onEnd = { done.add(it) })
        return done.poll(3, TimeUnit.SECONDS)!!
    }

    private fun checkAll() {
        assertEquals(
            "Unknown member 'nope' on 'errors.probe': Unknown member: nope",
            invoke("nope").also { assertEquals("METHOD_NOT_FOUND", it["code"]) }["message"],
        )
        assertEquals(
            "No sync method 'nope' in contract 'errors.probe': Unknown sync member: nope",
            router.invokeSync(env("nope")).also { assertEquals("METHOD_NOT_FOUND", it["code"]) }["message"],
        )
        val unknownStream = streamEnd("nope")
        assertEquals("METHOD_NOT_FOUND", unknownStream["code"])
        assertEquals("Unknown member 'nope' on 'errors.probe': Unknown member: nope", unknownStream["message"])

        assertEquals("VALIDATION_FAILED", invoke("pickShape")["code"])
        assertEquals("VALIDATION_FAILED", router.invokeSync(env("pickShapeSync"))["code"])
        assertEquals("VALIDATION_FAILED", streamEnd("shapes")["code"])

        val require = invoke("requires")
        assertEquals("PROVIDER_ERROR", require["code"])
        assertEquals("IllegalArgumentException: count must be positive", require["message"])
    }

    @Test
    fun `classification under Engine dispatch`() {
        BridgeKit(router).provide(Definition) { Any() }
        checkAll()
    }

    @Test
    fun `classification under Main dispatch`() {
        BridgeKit(router).provide(Definition, dispatch = BridgeDispatch.Main) { Any() }
        checkAll()
    }
}
