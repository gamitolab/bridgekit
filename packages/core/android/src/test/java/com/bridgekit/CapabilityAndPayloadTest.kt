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
import kotlinx.coroutines.flow.emptyFlow
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.util.Base64
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Item 11: native-provided contracts announce their `memberHashes`.
 * Item 14 (DSL-01): a `t.binary()` value crosses the engine as a Base64 string through
 * invoke and state. The generated codec turns it into a ByteArray with
 * `android.util.Base64`, which JVM unit tests cannot run, so the adapter here decodes
 * with `java.util.Base64` in its place.
 */
class CapabilityAndPayloadTest {

    private val hashes = mapOf("methods.reverse" to "a1b2c3d4", "state.blob" to "0f0f0f0f")

    /** `reverse({ data })` returns the bytes reversed; state `blob` holds Base64 text. */
    private inner class BinaryDefinition : BridgeContractDefinition<MutableStateFlow<String>, Any>("bin.probe", "h", hashes) {
        override fun inbound(impl: MutableStateFlow<String>): InboundContractAdapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = mapOf("blob" to impl.value)
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? {
                val bytes = Base64.getDecoder().decode(payload!!["data"] as String)
                return Base64.getEncoder().encodeToString(bytes.reversedArray())
            }
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
            @Suppress("UNCHECKED_CAST")
            override fun stateFlows(): Map<String, StateFlow<Any?>> = mapOf("blob" to impl as StateFlow<Any?>)
        }
        override fun outbound(caller: OutboundCaller): Any = Any()
    }

    private val router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)

    // ---- item 11: memberHashes --------------------------------------------------

    @Test
    fun `nativeProvided entries and provide deltas carry memberHashes, unprovide deltas do not`() {
        val stub = StubJsDispatcher()
        router.connectDispatcher(emptyMap(), stub.asCallbacks())
        val binding = BridgeKit(router).provide(BinaryDefinition()) { MutableStateFlow("AA==") }

        @Suppress("UNCHECKED_CAST")
        val nativeProvided = router.connectDispatcher(emptyMap(), stub.asCallbacks())["nativeProvided"] as List<Map<String, Any?>>
        assertEquals(hashes, nativeProvided.single()["memberHashes"])

        assertEquals(hashes, stub.stateWrites.single { it["op"] == "provide" }["memberHashes"])
        binding.close()
        assertFalse(stub.stateWrites.single { it["op"] == "unprovide" }.containsKey("memberHashes"))
    }

    // ---- item 14: binary payloads -----------------------------------------------

    @Test
    fun `a binary value round-trips as Base64 text through invoke and state`() {
        val bytes = byteArrayOf(0, 1, 2, 127, -128, -1)
        val state = MutableStateFlow(Base64.getEncoder().encodeToString(bytes))
        BridgeKit(router).provide(BinaryDefinition()) { state }

        val done = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(
            mapOf(
                "contractId" to "bin.probe", "member" to "reverse", "scope" to mapOf("kind" to "global"),
                "payload" to mapOf("data" to Base64.getEncoder().encodeToString(bytes)),
            ),
        ) { done.add(it) }
        val result = done.poll(3, TimeUnit.SECONDS)!!
        assertEquals(true, result["ok"])
        assertArrayEquals(bytes.reversedArray(), Base64.getDecoder().decode(result["value"] as String))

        val readEnv = mapOf("contractId" to "bin.probe", "member" to "blob", "scope" to mapOf("kind" to "global"))
        @Suppress("UNCHECKED_CAST")
        fun readBlob() = (router.stateRead(readEnv)["value"] as Map<String, Any?>)["v"]
        assertArrayEquals(bytes, Base64.getDecoder().decode(readBlob() as String))

        val next = byteArrayOf(9, 8, 7)
        state.value = Base64.getEncoder().encodeToString(next)
        val deadline = System.currentTimeMillis() + 3_000
        while (readBlob() != state.value && System.currentTimeMillis() < deadline) Thread.sleep(5)
        assertArrayEquals(next, Base64.getDecoder().decode(readBlob() as String))
    }
}
