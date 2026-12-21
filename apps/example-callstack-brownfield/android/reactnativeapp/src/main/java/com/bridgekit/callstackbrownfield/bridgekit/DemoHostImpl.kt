package com.bridgekit.callstackbrownfield.bridgekit

import android.util.Log
import com.bridgekit.callstackbrownfield.generated.BridgekitDemoHost
import com.bridgekit.callstackbrownfield.generated.EchoNullsParams
import com.bridgekit.callstackbrownfield.generated.EchoNullsResult
import com.bridgekit.callstackbrownfield.generated.EchoNullsResultEchoed
import com.bridgekit.callstackbrownfield.generated.EchoNullsResultEchoedInner
import com.bridgekit.callstackbrownfield.generated.FlagsResult
import com.bridgekit.callstackbrownfield.generated.PingParams
import com.bridgekit.callstackbrownfield.generated.PingResult
import com.bridgekit.callstackbrownfield.generated.SayParams
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive

private const val TAG = "BridgeKitDemo"

/**
 * Native implementation of the bridgekit.demo-host contract.
 *
 * Validates:
 *   - Scenario 1: ping (Async)
 *   - Scenario 2: ticker (Stream, native→JS)
 *   - Scenario 3: counter (State) + increment (Async)
 *   - Scenario 4: say (Void, JS→native) + echoes (Stream, round-trip)
 *
 * say() receives text from JS and pushes it into the internal shared flow.
 * echoes() maps each incoming text to its UPPERCASE equivalent, so callers
 * on the JS side can subscribe and receive the echo of every say() call.
 */
class DemoHostImpl : BridgekitDemoHost {

    override val counter: MutableStateFlow<Double> = MutableStateFlow(0.0)

    // Backing channel for the say→echoes round-trip.
    // replay=1 so late subscribers see the most-recent value immediately.
    private val _sayChannel = MutableSharedFlow<String>(replay = 1, extraBufferCapacity = 64)

    override suspend fun ping(params: PingParams): PingResult {
        Log.i(TAG, "ping received: ${params.message}")
        return PingResult(
            reply = "pong: ${params.message}",
            epoch = System.currentTimeMillis().toDouble(),
        )
    }

    /**
     * Nested-null round trip: echoes the payload with one more null in `items`
     * and reports how many nulls arrived (one in `inner.note`, the rest in `items`).
     */
    override suspend fun echoNulls(params: EchoNullsParams): EchoNullsResult {
        val received = (if (params.inner.note == null) 1 else 0) + params.items.count { it == null }
        Log.i(TAG, "echoNulls received note=${params.inner.note} items=${params.items} nulls=$received")
        return EchoNullsResult(
            echoed = EchoNullsResultEchoed(
                inner = EchoNullsResultEchoedInner(label = params.inner.label, note = params.inner.note),
                items = params.items + listOf(null),
            ),
            nullsReceived = received.toDouble(),
        )
    }

    /** Top-level nullable Sync result: always null, so JS must receive `null`. */
    override fun lastNote(): String? {
        Log.i(TAG, "lastNote -> null")
        return null
    }

    /** Sync result carrying booleans. */
    override fun flags(): FlagsResult = FlagsResult(on = true, off = false)

    override suspend fun increment(): Double {
        val next = counter.value + 1.0
        counter.value = next
        Log.i(TAG, "counter incremented to $next")
        return next
    }

    /**
     * Void marker — JS fires text at native; no return value expected.
     * Pushes the text into [_sayChannel] so [echoes] can re-emit it.
     */
    override fun say(params: SayParams) {
        Log.i(TAG, "say received: ${params.text}")
        _sayChannel.tryEmit(params.text)
    }

    override fun ticker(): Flow<Double> = flow {
        var tick = 0.0
        while (currentCoroutineContext().isActive) {
            emit(tick)
            Log.i(TAG, "ticker emit: $tick")
            tick += 1.0
            delay(1_000)
        }
    }

    /**
     * Stream marker — emits UPPERCASED echo of each text received via [say].
     * The bidirectional round-trip: JS says → native echoes back via stream.
     */
    override fun echoes(): Flow<String> = _sayChannel.map { text ->
        val echo = text.uppercase()
        Log.i(TAG, "echoes emit: $echo")
        echo
    }
}
