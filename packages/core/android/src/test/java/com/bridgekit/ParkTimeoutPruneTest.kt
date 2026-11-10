package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * B-10: a readiness timeout must release its park slot.
 *
 * Every test goes through the real `Router.invoke` → `awaitProvided` → `withTimeout` path;
 * no deferred is completed by hand.
 */
class ParkTimeoutPruneTest {

    private val readinessTimeoutMs = 1_500L
    private val contractId = "park.prune"

    private fun newRouter() = Router(
        stateStore = StateStore(),
        parkBuffer = ParkBuffer(),
        readinessTimeoutMs = readinessTimeoutMs,
        callTimeoutMs = 2_000,
    )

    private fun env(correlationId: String) = mapOf<String, Any?>(
        "contractId" to contractId,
        "member" to "ping",
        "scope" to mapOf("kind" to "global"),
        "correlationId" to correlationId,
        "epoch" to 0,
    )

    private fun definition() = object : BridgeContractDefinition<Any, Any>(
        id = contractId, contractHash = "h", memberHashes = emptyMap(),
    ) {
        override fun inbound(impl: Any) = CapturingAdapter(suspendResult = "pong")
        override fun outbound(caller: OutboundCaller): Any = Any()
    }

    private fun entry() = BindingEntry(
        definition(),
        Scope.Global,
        CapturingAdapter(suspendResult = "pong"),
        CoroutineScope(SupervisorJob() + Dispatchers.Default),
    )

    /** Fires [count] invokes at once and waits until every one has timed out. */
    private fun timeOutConcurrently(router: Router, count: Int) {
        val latch = CountDownLatch(count)
        val codes = ConcurrentLinkedQueue<Any?>()
        repeat(count) { i ->
            router.invoke(env("timeout-$i")) { r ->
                codes.add(r["code"])
                latch.countDown()
            }
        }
        assertTrue("all $count invokes should time out", latch.await(20, TimeUnit.SECONDS))
        assertTrue(codes.all { it == "CONTRACT_NOT_PROVIDED" })
    }

    @Test
    fun `invoke still parks after MAX_PARKED readiness timeouts on one key`() {
        val router = newRouter()
        timeOutConcurrently(router, ParkBuffer.MAX_PARKED)

        // The 65th invoke must park again (not fail instantly) and be woken by a provide.
        val result = AtomicReference<Map<String, Any?>?>(null)
        val done = CountDownLatch(1)
        router.invoke(env("after-timeouts")) { r ->
            result.set(r)
            done.countDown()
        }
        Thread.sleep(50)
        assertNull(
            "invoke after 64 timeouts failed instantly instead of parking: ${result.get()}",
            result.get(),
        )

        router.registerBinding(entry())
        assertTrue(done.await(5, TimeUnit.SECONDS))
        assertEquals(true, result.get()!!["ok"])
        assertEquals("pong", result.get()!!["value"])
    }

    @Test
    fun `provide still wakes every parked waiter`() {
        val router = newRouter()
        val count = 5
        val latch = CountDownLatch(count)
        val results = ConcurrentLinkedQueue<Map<String, Any?>>()
        repeat(count) { i ->
            router.invoke(env("parked-$i")) { r ->
                results.add(r)
                latch.countDown()
            }
        }
        Thread.sleep(50)
        router.registerBinding(entry())
        assertTrue(latch.await(5, TimeUnit.SECONDS))
        assertEquals(count, results.size)
        assertTrue(results.all { it["ok"] == true && it["value"] == "pong" })
    }
}
