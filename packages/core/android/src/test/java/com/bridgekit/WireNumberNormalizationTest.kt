package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import com.bridgekit.runtime.WireNumberRangeException
import com.bridgekit.runtime.WireNumbers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * B-01 / B-03 (emit side): Nitro maps a Kotlin `Long` to int64, which reaches JS as a BigInt
 * that the JS runtime rejects. Every map leaving Android must carry integral numbers as
 * `Double` (what Nitro maps to a JS number), and a value outside the JS safe-integer range
 * must fail loudly instead of losing precision.
 *
 * `AnyMapCodec.toAnyMap` is a JNI call and cannot run on the JVM, so the conversion lives in
 * the pure [WireNumbers] and `AnyMapCodec.toAnyMap` applies it in one line.
 */
class WireNumberNormalizationTest {

    // ---- the pure conversion ------------------------------------------------------

    @Test
    fun `Long Short and Byte become Double at every depth`() {
        val input = mapOf<String, Any?>(
            "epoch" to 3L,
            "short" to 7.toShort(),
            "byte" to 1.toByte(),
            "nested" to mapOf("seq" to 42L, "deeper" to mapOf("n" to -5L)),
            "list" to listOf(1L, mapOf("x" to 2L), listOf(3L)),
        )
        val out = WireNumbers.normalize(input)
        assertEquals(3.0, out["epoch"])
        assertEquals(7.0, out["short"])
        assertEquals(1.0, out["byte"])
        assertEquals(mapOf("seq" to 42.0, "deeper" to mapOf("n" to -5.0)), out["nested"])
        assertEquals(listOf(1.0, mapOf("x" to 2.0), listOf(3.0)), out["list"])
        // Strict type check: Kotlin `==` on boxed numbers never mixes Long and Double.
        assertTrue(out["epoch"] is Double)
        @Suppress("UNCHECKED_CAST")
        assertTrue((out["nested"] as Map<String, Any?>)["seq"] is Double)
    }

    @Test
    fun `Double Int Float String Boolean and null convert unchanged`() {
        val input = mapOf<String, Any?>(
            "d" to 1.5,
            "i" to 7,
            "f" to 2.5f,
            "s" to "12",
            "b" to true,
            "n" to null,
            "nested" to mapOf("d" to 0.1, "list" to listOf("a", 1, null)),
        )
        assertEquals(input, WireNumbers.normalize(input))
        assertTrue(WireNumbers.normalize(input)["i"] is Int)
    }

    @Test
    fun `safe-integer bounds convert exactly`() {
        val out = WireNumbers.normalize(
            mapOf("max" to WireNumbers.MAX_SAFE_INTEGER, "min" to -WireNumbers.MAX_SAFE_INTEGER),
        )
        assertEquals(9_007_199_254_740_991.0, out["max"])
        assertEquals(-9_007_199_254_740_991.0, out["min"])
    }

    @Test
    fun `Long outside the safe-integer range throws with its path`() {
        for (bad in listOf(WireNumbers.MAX_SAFE_INTEGER + 1, Long.MIN_VALUE)) {
            try {
                WireNumbers.normalize(mapOf("value" to mapOf("items" to listOf(0L, bad))))
                fail("expected WireNumberRangeException for $bad")
            } catch (e: WireNumberRangeException) {
                assertEquals("value.items[1]", e.path)
                assertEquals(bad, e.value)
                assertTrue(e.message!!.contains("t.int64"))
            }
        }
    }

    // ---- engine output that crosses the bridge ------------------------------------

    private val contractId = "wire.numbers"

    private class NumberAdapter : InboundContractAdapter {
        val counter = MutableStateFlow<Any?>(mapOf("n" to 1L))
        override val stateInitials: Map<String, Any?> = mapOf("counter" to mapOf("n" to 1L))
        override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = when (member) {
            "count" -> mapOf("count" to 5L, "items" to listOf(1L, 2L))
            "huge" -> mapOf("count" to Long.MAX_VALUE)
            else -> throw IllegalArgumentException("Unknown member: $member")
        }
        override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = when (member) {
            "count" -> 9L
            "huge" -> Long.MAX_VALUE
            else -> throw IllegalArgumentException("Unknown sync member: $member")
        }
        override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = when (member) {
            "longs" -> flowOf(mapOf("n" to 4L))
            "huge" -> flowOf(Long.MAX_VALUE)
            else -> throw IllegalArgumentException("Unknown stream: $member")
        }
        override fun stateFlows(): Map<String, StateFlow<Any?>> = mapOf("counter" to counter)
    }

    private fun router() = Router(
        stateStore = StateStore(),
        parkBuffer = ParkBuffer(),
        readinessTimeoutMs = 200,
        callTimeoutMs = 1_000,
    )

    private fun provide(router: Router, adapter: NumberAdapter = NumberAdapter()) {
        val definition = object : BridgeContractDefinition<Any, Any>(
            id = contractId, contractHash = "h", memberHashes = emptyMap(),
        ) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        router.registerBinding(
            BindingEntry(definition, Scope.Global, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default)),
        )
    }

    private fun env(member: String) = mapOf<String, Any?>(
        "contractId" to contractId,
        "member" to member,
        "scope" to mapOf("kind" to "global"),
        "correlationId" to "c",
        "epoch" to 0,
    )

    @Test
    fun `connectDispatcher epoch and readiness delta epoch and seq cross as Double`() {
        val router = router()
        val stub = StubJsDispatcher()
        val connected = WireNumbers.normalize(router.connectDispatcher(emptyMap(), stub.asCallbacks()))
        assertTrue("epoch=${connected["epoch"]?.javaClass}", connected["epoch"] is Double)
        assertEquals(1.0, connected["epoch"])

        provide(router)
        val delta = WireNumbers.normalize(stub.stateWrites.single())
        assertTrue("epoch=${delta["epoch"]?.javaClass}", delta["epoch"] is Double)
        assertTrue("seq=${delta["seq"]?.javaClass}", delta["seq"] is Double)
    }

    @Test
    fun `invoke result Longs cross as Double`() {
        val router = router()
        provide(router)
        val latch = CountDownLatch(1)
        var result: Map<String, Any?>? = null
        router.invoke(env("count")) { result = it; latch.countDown() }
        assertTrue(latch.await(2, TimeUnit.SECONDS))
        assertEquals(true, result!!["ok"])
        assertEquals(mapOf("count" to 5.0, "items" to listOf(1.0, 2.0)), result!!["value"])
    }

    @Test
    fun `out-of-range invoke result is PROVIDER_ERROR instead of a hung promise`() {
        val router = router()
        provide(router)
        val latch = CountDownLatch(1)
        var result: Map<String, Any?>? = null
        router.invoke(env("huge")) { result = it; latch.countDown() }
        assertTrue(latch.await(2, TimeUnit.SECONDS))
        assertEquals("PROVIDER_ERROR", result!!["code"])
        assertTrue((result!!["message"] as String).contains("t.int64"))
    }

    @Test
    fun `invokeSync result Long crosses as Double and out-of-range is PROVIDER_ERROR`() {
        val router = router()
        provide(router)
        assertEquals(9.0, router.invokeSync(env("count"))["value"])
        assertEquals("PROVIDER_ERROR", router.invokeSync(env("huge"))["code"])
    }

    @Test
    fun `stream values cross as Double and out-of-range ends the stream with PROVIDER_ERROR`() {
        val router = router()
        provide(router)
        val values = CopyOnWriteArrayList<Map<String, Any?>>()
        val ends = CopyOnWriteArrayList<Map<String, Any?>>()
        router.openStream(env("longs"), onNext = { values.add(it) }, onEnd = { ends.add(it) })
        val hugeEnds = CopyOnWriteArrayList<Map<String, Any?>>()
        router.openStream(env("huge"), onNext = { values.add(it) }, onEnd = { hugeEnds.add(it) })

        val deadline = System.currentTimeMillis() + 2_000
        while ((ends.isEmpty() || hugeEnds.isEmpty()) && System.currentTimeMillis() < deadline) Thread.sleep(10)

        assertEquals(listOf(mapOf("v" to mapOf("n" to 4.0))), values)
        assertEquals(true, ends.single()["ok"])
        assertEquals("PROVIDER_ERROR", hugeEnds.single()["code"])
    }

    @Test
    fun `native state Longs are stored as Double and an out-of-range value keeps the last good one`() {
        val router = router()
        val adapter = NumberAdapter()
        provide(router, adapter)
        val read = { router.stateRead(env("counter"))["value"] }
        val deadline = { System.currentTimeMillis() + 2_000 }

        assertEquals(mapOf("v" to mapOf("n" to 1.0)), read())

        adapter.counter.value = mapOf("n" to 2L)
        val d1 = deadline()
        while (read() != mapOf("v" to mapOf("n" to 2.0)) && System.currentTimeMillis() < d1) Thread.sleep(10)
        assertEquals(mapOf("v" to mapOf("n" to 2.0)), read())

        adapter.counter.value = mapOf("n" to Long.MAX_VALUE)
        Thread.sleep(150)
        assertEquals(mapOf("v" to mapOf("n" to 2.0)), read())

        val snapshot = router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())["snapshot"] as List<*>
        assertEquals(mapOf("n" to 2.0), (snapshot.single() as Map<*, *>)["v"])
    }
}
