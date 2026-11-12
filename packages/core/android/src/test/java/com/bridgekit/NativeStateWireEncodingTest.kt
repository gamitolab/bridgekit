package com.bridgekit

import com.bridgekit.contracts.connect.host.ConnectHost
import com.bridgekit.contracts.connect.host.ConnectHostContract
import com.bridgekit.contracts.connect.host.Connectivity
import com.bridgekit.contracts.connect.host.GetDeviceInfoResult
import com.bridgekit.contracts.connect.host.InstallEsimParams
import com.bridgekit.contracts.connect.host.InstallEsimResult
import com.bridgekit.contracts.connect.host.PickMediaParams
import com.bridgekit.contracts.connect.host.PickMediaResult
import com.bridgekit.contracts.connect.host.TrackEventParams
import com.bridgekit.core.BridgeKit
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.StateStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/**
 * A native provider's object-valued State reaches every engine read path as the ENCODED
 * wire value (maps, lists, primitives), never as the provider's data class: before the
 * provider's first change (seeded initial and the collector's first value) and after it.
 *
 * Uses the generated adapter shape of the current CLI (`stateFlows()` wraps the provider's
 * flow and encodes every value; see packages/cli/src/emit/kotlin-state-codec.ts).
 */
class NativeStateWireEncodingTest {

    private lateinit var router: Router
    private lateinit var host: Host

    private class Host : ConnectHost {
        override fun showLogin() {}
        override suspend fun isLoggedIn(): Boolean = true
        override suspend fun installEsim(params: InstallEsimParams) = InstallEsimResult.SUCCESS
        override fun getDeviceInfo() = GetDeviceInfoResult("TestPhone", "15.0")
        override suspend fun pickMedia(params: PickMediaParams): PickMediaResult? = null
        override fun trackEvent(params: TrackEventParams) {}
        override fun otpCodes(): Flow<String> = flowOf("123456")
        override val connectivity = MutableStateFlow(Connectivity(online = false))
    }

    private val env = mapOf(
        "contractId" to ConnectHostContract.id,
        "member" to "connectivity",
        "scope" to mapOf("kind" to "global"),
    )

    @Before
    fun setup() {
        router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
        host = Host()
        BridgeKit(router).provide(ConnectHostContract) { host }
    }

    /** True for null, primitives, strings, string-keyed maps and lists of wire values. */
    private fun isWire(value: Any?): Boolean = when (value) {
        null, is String, is Boolean, is Number -> true
        is Map<*, *> -> value.keys.all { it is String } && value.values.all(::isWire)
        is List<*> -> value.all(::isWire)
        else -> false
    }

    private fun readV(): Any? {
        @Suppress("UNCHECKED_CAST")
        return (router.stateRead(env)["value"] as Map<String, Any?>)["v"]
    }

    private fun snapshotV(): Any? {
        @Suppress("UNCHECKED_CAST")
        val snapshot = router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())["snapshot"]
            as List<Map<String, Any?>>
        return snapshot.single { it["key"] == "connectivity" }["v"]
    }

    /** Waits until the engine's collector has subscribed to the provider's flow. */
    private fun awaitCollector() {
        val deadline = System.currentTimeMillis() + 5_000
        while (host.connectivity.subscriptionCount.value == 0 && System.currentTimeMillis() < deadline) {
            Thread.sleep(5)
        }
        assertTrue("engine never collected the provider's state", host.connectivity.subscriptionCount.value > 0)
    }

    /** Polls [read] for [windowMs] and asserts every observed value equals [expected]. */
    private fun assertStaysEqual(expected: Any?, windowMs: Long = 200, read: () -> Any?) {
        val deadline = System.currentTimeMillis() + windowMs
        do {
            val v = read()
            assertTrue("not a wire value: $v (${v?.javaClass?.name})", isWire(v))
            assertEquals(expected, v)
            Thread.sleep(5)
        } while (System.currentTimeMillis() < deadline)
    }

    private fun awaitEqual(expected: Any?, read: () -> Any?): Any? {
        val deadline = System.currentTimeMillis() + 5_000
        var v = read()
        while (v != expected && System.currentTimeMillis() < deadline) {
            Thread.sleep(5)
            v = read()
        }
        return v
    }

    @Test
    fun `stateRead and the connect snapshot hold the encoded initial before the first change`() {
        // Right after provide (seeded initial) and after the collector's first value.
        assertEquals(mapOf("online" to false), readV())
        awaitCollector()
        assertStaysEqual(mapOf("online" to false)) { readV() }
        assertEquals(mapOf("online" to false), snapshotV())
    }

    @Test
    fun `stateRead, the connect snapshot and an observer hold the encoded value after a change`() {
        awaitCollector()
        snapshotV() // connect, so the observer belongs to the current epoch
        val observed = CopyOnWriteArrayList<Any?>()
        router.stateObserve(env) { observed.add(it["v"]) }

        host.connectivity.value = Connectivity(online = true)

        val encoded = mapOf("online" to true)
        assertEquals(encoded, awaitEqual(encoded) { readV() })
        assertStaysEqual(encoded) { readV() }
        // Observer checked before the next connect: a new epoch drops this epoch's observers.
        assertEquals(encoded, awaitEqual(encoded) { observed.lastOrNull() })
        assertTrue("observer saw a non-wire value: $observed", observed.all(::isWire))
        assertEquals(encoded, snapshotV())
    }
}
