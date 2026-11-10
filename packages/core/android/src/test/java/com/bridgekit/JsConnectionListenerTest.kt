package com.bridgekit

import com.bridgekit.core.BridgeKit
import com.bridgekit.core.GuardedBridgeKit
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * G-07: `BridgeKit.addJsConnectionListener` tells the host about every JS dispatcher
 * connection (first one and every reload) with the new epoch.
 */
class JsConnectionListenerTest {

    private lateinit var router: Router
    private lateinit var bridgeKit: BridgeKit

    @Before
    fun setup() {
        router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 100, callTimeoutMs = 500)
        bridgeKit = BridgeKit(router)
    }

    private fun connect(): Long =
        (router.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())["epoch"] as Number).toLong()

    private fun <T> LinkedBlockingQueue<T>.next(): T? = poll(5, TimeUnit.SECONDS)

    /** Nothing more arrives within a short window (the delivery is asynchronous). */
    private fun <T> LinkedBlockingQueue<T>.assertQuiet() = assertNull(poll(300, TimeUnit.MILLISECONDS))

    @Test
    fun `listener is called on the first connect and on every reconnect with increasing epochs`() {
        val epochs = LinkedBlockingQueue<Long>()
        bridgeKit.addJsConnectionListener { epochs.add(it) }

        val first = connect()
        val second = connect()

        assertEquals(first, epochs.next())
        assertEquals(second, epochs.next())
        assertEquals(listOf(1L, 2L), listOf(first, second))
        epochs.assertQuiet()
    }

    @Test
    fun `listener is not retroactive`() {
        connect()
        val epochs = LinkedBlockingQueue<Long>()
        bridgeKit.addJsConnectionListener { epochs.add(it) }

        val second = connect()

        assertEquals(second, epochs.next())
        epochs.assertQuiet()
    }

    @Test
    fun `closed listener is not called and close is idempotent`() {
        val closedCalls = LinkedBlockingQueue<Long>()
        val liveCalls = LinkedBlockingQueue<Long>()
        val handle = bridgeKit.addJsConnectionListener { closedCalls.add(it) }
        bridgeKit.addJsConnectionListener { liveCalls.add(it) }

        handle.close()
        handle.close()
        val epoch = connect()

        assertEquals(epoch, liveCalls.next())
        closedCalls.assertQuiet()
    }

    @Test
    fun `listener closed after it was called is not called on the next connect`() {
        val epochs = LinkedBlockingQueue<Long>()
        val handle = bridgeKit.addJsConnectionListener { epochs.add(it) }

        val first = connect()
        assertEquals(first, epochs.next())
        handle.close()
        connect()

        epochs.assertQuiet()
    }

    @Test
    fun `a throwing listener does not break the connection or the next listener`() {
        val epochs = LinkedBlockingQueue<Long>()
        bridgeKit.addJsConnectionListener { throw IllegalStateException("host bug") }
        bridgeKit.addJsConnectionListener { throw AssertionError("host error") }
        bridgeKit.addJsConnectionListener { epochs.add(it) }

        val first = connect()
        val second = connect()

        assertEquals(first, epochs.next())
        assertEquals(second, epochs.next())
    }

    @Test
    fun `listener runs after the connection work, off the connecting thread`() {
        // A JS-provided contract from the first connection must already be cleared by the
        // epoch swap when the listener of the second connection runs.
        connect()
        router.stateWrite(
            mapOf(
                "op" to "provide",
                "contractId" to "js.contract",
                "scope" to mapOf("kind" to "global"),
                "epoch" to router.currentEpoch(),
            ),
        )
        val observed = LinkedBlockingQueue<Triple<Long, Long, Boolean>>()
        val threads = LinkedBlockingQueue<Thread>()
        bridgeKit.addJsConnectionListener { epoch ->
            threads.add(Thread.currentThread())
            observed.add(Triple(epoch, router.currentEpoch(), router.isProvided("js.contract", Scope.Global)))
        }

        val second = connect()

        val (epoch, currentEpoch, jsStillProvided) = observed.next()!!
        assertEquals(second, epoch)
        assertEquals(second, currentEpoch)
        assertFalse(jsStillProvided)
        assertNotEquals(Thread.currentThread(), threads.next())
    }

    @Test
    fun `module registration forwards the listener to the real instance`() {
        val guarded = GuardedBridgeKit(bridgeKit, mutableMapOf(), "Module1")
        val epochs = LinkedBlockingQueue<Long>()
        guarded.addJsConnectionListener { epochs.add(it) }

        val epoch = connect()

        assertEquals(epoch, epochs.next())
    }
}
