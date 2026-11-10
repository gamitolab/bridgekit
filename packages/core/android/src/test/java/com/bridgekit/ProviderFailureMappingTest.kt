package com.bridgekit

import com.bridgekit.core.BindingEntry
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
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * B-11: provider failures reach JS as PROVIDER_ERROR exactly once; only the generated
 * adapter's unknown-member sentinel maps to METHOD_NOT_FOUND.
 */
class ProviderFailureMappingTest {

    private val contractId = "provider.failure"

    /** Mirrors the generated adapter: unknown members throw the generator's sentinel. */
    private class FailingAdapter(private val failure: () -> Throwable) : InboundContractAdapter {
        override val stateInitials: Map<String, Any?> = emptyMap()

        override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = when (member) {
            "fail" -> throw failure()
            else -> throw IllegalArgumentException("Unknown member: $member")
        }

        override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = when (member) {
            "fail" -> throw failure()
            else -> throw IllegalArgumentException("Unknown sync member: $member")
        }

        override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
        override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
    }

    private fun routerWith(adapter: InboundContractAdapter): Router {
        val router = Router(
            stateStore = StateStore(),
            parkBuffer = ParkBuffer(),
            readinessTimeoutMs = 200,
            callTimeoutMs = 2_000,
        )
        val definition = object : BridgeContractDefinition<Any, Any>(
            id = contractId, contractHash = "h", memberHashes = emptyMap(),
        ) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        router.registerBinding(
            BindingEntry(definition, Scope.Global, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default)),
        )
        return router
    }

    private fun env(member: String) = mapOf<String, Any?>(
        "contractId" to contractId,
        "member" to member,
        "scope" to mapOf("kind" to "global"),
        "correlationId" to "c-$member",
        "epoch" to 0,
    )

    /** Invokes asynchronously and returns every completion seen within the grace window. */
    private fun invokeAndCollect(router: Router, member: String): List<Map<String, Any?>> {
        val completions = CopyOnWriteArrayList<Map<String, Any?>>()
        val first = CountDownLatch(1)
        router.invoke(env(member)) { r ->
            completions.add(r)
            first.countDown()
        }
        assertTrue("invoke of '$member' never completed", first.await(1_500, TimeUnit.MILLISECONDS))
        Thread.sleep(100) // a duplicate completion would land here
        return completions
    }

    @Test
    fun `provider require failure is PROVIDER_ERROR not METHOD_NOT_FOUND`() {
        val router = routerWith(FailingAdapter { IllegalArgumentException("Failed requirement.") })
        val completions = invokeAndCollect(router, "fail")
        assertEquals(1, completions.size)
        assertEquals("PROVIDER_ERROR", completions[0]["code"])
        assertTrue((completions[0]["message"] as String).contains("Failed requirement."))
    }

    @Test
    fun `provider Error subclass completes once with PROVIDER_ERROR`() {
        val router = routerWith(FailingAdapter { NotImplementedError("An operation is not implemented.") })
        val completions = invokeAndCollect(router, "fail")
        assertEquals(1, completions.size)
        assertEquals("PROVIDER_ERROR", completions[0]["code"])
        assertTrue((completions[0]["message"] as String).contains("NotImplementedError"))
    }

    @Test
    fun `unknown member still yields METHOD_NOT_FOUND`() {
        val router = routerWith(FailingAdapter { IllegalStateException("unused") })
        val completions = invokeAndCollect(router, "nope")
        assertEquals(1, completions.size)
        assertEquals("METHOD_NOT_FOUND", completions[0]["code"])
    }

    @Test
    fun `provider RuntimeException is still PROVIDER_ERROR`() {
        val router = routerWith(FailingAdapter { IllegalStateException("boom") })
        val completions = invokeAndCollect(router, "fail")
        assertEquals(1, completions.size)
        assertEquals("PROVIDER_ERROR", completions[0]["code"])
        assertTrue((completions[0]["message"] as String).contains("boom"))
    }

    @Test
    fun `sync provider require failure is PROVIDER_ERROR`() {
        val router = routerWith(FailingAdapter { IllegalArgumentException("Failed requirement.") })
        val result = router.invokeSync(env("fail"))
        assertEquals("PROVIDER_ERROR", result["code"])
    }

    @Test
    fun `sync provider Error subclass is PROVIDER_ERROR instead of escaping`() {
        val router = routerWith(FailingAdapter { NotImplementedError("An operation is not implemented.") })
        val result = router.invokeSync(env("fail"))
        assertEquals("PROVIDER_ERROR", result["code"])
    }

    @Test
    fun `sync unknown member still yields METHOD_NOT_FOUND`() {
        val router = routerWith(FailingAdapter { IllegalStateException("unused") })
        val result = router.invokeSync(env("nope"))
        assertEquals("METHOD_NOT_FOUND", result["code"])
    }
}
