package com.bridgekit

import com.bridgekit.core.BindingEntry
import com.bridgekit.core.CloseReason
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
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/**
 * B-16 (Android): closing a provider binding must end every open stream of that binding
 * with exactly one terminal envelope, so JS `onEnd` fires instead of hanging.
 */
class BindingCloseStreamTerminalTest {

    private val contractId = "stream.close"

    /** `ticks` emits one value and never completes; `finite` emits one value and completes. */
    private class StreamAdapter : InboundContractAdapter {
        override val stateInitials: Map<String, Any?> = emptyMap()
        override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = null
        override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
        override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = when (member) {
            "ticks" -> flow {
                emit(1.0)
                awaitCancellation()
            }
            "finite" -> flowOf(1.0)
            else -> throw IllegalArgumentException("Unknown stream: $member")
        }
        override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
    }

    private class Consumer {
        val values = CopyOnWriteArrayList<Map<String, Any?>>()
        val ends = CopyOnWriteArrayList<Map<String, Any?>>()
    }

    private val router = Router(
        stateStore = StateStore(),
        parkBuffer = ParkBuffer(),
        readinessTimeoutMs = 200,
        callTimeoutMs = 1_000,
    )

    private fun provide(): BindingEntry {
        val adapter = StreamAdapter()
        val definition = object : BridgeContractDefinition<Any, Any>(
            id = contractId, contractHash = "h", memberHashes = emptyMap(),
        ) {
            override fun inbound(impl: Any) = adapter
            override fun outbound(caller: OutboundCaller): Any = Any()
        }
        val entry = BindingEntry(definition, Scope.Global, adapter, CoroutineScope(SupervisorJob() + Dispatchers.Default))
        router.registerBinding(entry)
        return entry
    }

    /** Same sequence as the `Binding` handle returned by `BridgeKit.provide`. */
    private fun closeLikeFacade(entry: BindingEntry, reason: CloseReason = CloseReason.Final) {
        entry.close(reason)
        router.removeBinding(entry)
    }

    private fun open(member: String): Pair<String, Consumer> {
        val consumer = Consumer()
        val streamId = router.openStream(
            mapOf("contractId" to contractId, "member" to member, "scope" to mapOf("kind" to "global")),
            onNext = { consumer.values.add(it) },
            onEnd = { consumer.ends.add(it) },
        )
        return streamId to consumer
    }

    private fun awaitUntil(timeoutMs: Long = 2_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < deadline) Thread.sleep(10)
    }

    @Test
    fun `closing the binding ends every open stream once with CONTRACT_NOT_PROVIDED`() {
        val entry = provide()
        val (_, a) = open("ticks")
        val (_, b) = open("ticks")
        awaitUntil { a.values.isNotEmpty() && b.values.isNotEmpty() }

        closeLikeFacade(entry)
        awaitUntil { a.ends.isNotEmpty() && b.ends.isNotEmpty() }
        Thread.sleep(100) // a duplicate terminal would land here

        for (consumer in listOf(a, b)) {
            assertEquals("expected exactly one terminal, got ${consumer.ends}", 1, consumer.ends.size)
            val end = consumer.ends[0]
            assertEquals(false, end["ok"])
            assertEquals("CONTRACT_NOT_PROVIDED", end["code"])
            assertEquals(contractId, end["contractId"])
            assertEquals("ticks", end["member"])
            assertEquals(mapOf("kind" to "global"), end["scope"])
        }
    }

    @Test
    fun `replacing the binding ends the old provider's streams once`() {
        provide()
        val (_, consumer) = open("ticks")
        awaitUntil { consumer.values.isNotEmpty() }

        provide() // registerBinding closes the previous entry with Replacing
        awaitUntil { consumer.ends.isNotEmpty() }
        Thread.sleep(100)
        assertEquals(1, consumer.ends.size)
        assertEquals("CONTRACT_NOT_PROVIDED", consumer.ends[0]["code"])
        assertEquals("Contract '$contractId' not provided: binding closed", consumer.ends[0]["message"])
    }

    @Test
    fun `JS closeStream then binding close sends no terminal`() {
        val entry = provide()
        val (streamId, consumer) = open("ticks")
        awaitUntil { consumer.values.isNotEmpty() }

        router.closeStream(streamId)
        closeLikeFacade(entry)
        Thread.sleep(150)
        assertTrue("JS-initiated close must not echo a terminal: ${consumer.ends}", consumer.ends.isEmpty())
    }

    @Test
    fun `JS closeStream still sends no terminal`() {
        provide()
        val (streamId, consumer) = open("ticks")
        awaitUntil { consumer.values.isNotEmpty() }

        router.closeStream(streamId)
        Thread.sleep(150)
        assertTrue("JS-initiated close must not echo a terminal: ${consumer.ends}", consumer.ends.isEmpty())
    }

    @Test
    fun `natural completion still ends once with ok and a later close adds nothing`() {
        val entry = provide()
        val (_, consumer) = open("finite")
        awaitUntil { consumer.ends.isNotEmpty() }

        closeLikeFacade(entry)
        Thread.sleep(150)
        assertEquals(1, consumer.ends.size)
        assertEquals(true, consumer.ends[0]["ok"])
    }
}
