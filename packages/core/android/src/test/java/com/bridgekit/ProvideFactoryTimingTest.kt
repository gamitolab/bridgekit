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
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.OutboundCaller
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pins when `provide`'s factory runs: once, inside `provide()`, on the caller's thread, for
 * every contract, whatever `eager` says. `registerBinding` reads the adapter's
 * `stateInitials`, which needs the provider instance, so `eager = false` does not defer it.
 */
class ProvideFactoryTimingTest {

    private val router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
    private val bridgeKit = BridgeKit(router)

    /** A contract with one async member and no state. */
    private object Stateless : BridgeContractDefinition<Any, OutboundCaller>("timing.stateless", "00000000", emptyMap()) {
        override fun inbound(impl: Any): InboundContractAdapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = emptyMap()
            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = "ok"
            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = null
            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = emptyFlow()
            override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
        }
        override fun outbound(caller: OutboundCaller): OutboundCaller = caller
    }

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

    private fun callAsync(contractId: String, member: String) {
        val done = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(mapOf("contractId" to contractId, "member" to member, "scope" to mapOf("kind" to "global"))) {
            done.add(it)
        }
        assertEquals(true, done.poll(5, TimeUnit.SECONDS)?.get("ok"))
    }

    @Test
    fun `factory runs once inside provide for a contract without state, eager or not`() {
        for (eager in listOf(false, true)) {
            val calls = AtomicInteger(0)
            val threads = LinkedBlockingQueue<Thread>()
            bridgeKit.provide(Stateless, eager = eager) {
                calls.incrementAndGet(); threads.add(Thread.currentThread()); Any()
            }
            assertEquals("eager=$eager: after provide", 1, calls.get())
            assertEquals("eager=$eager", Thread.currentThread(), threads.poll())

            callAsync(Stateless.id, "anything")
            assertEquals("eager=$eager: after first call", 1, calls.get())
        }
    }

    @Test
    fun `factory runs once inside provide for a contract with state, eager or not`() {
        for (eager in listOf(false, true)) {
            val calls = AtomicInteger(0)
            bridgeKit.provide(ConnectHostContract, eager = eager) { calls.incrementAndGet(); Host() }
            assertEquals("eager=$eager: after provide", 1, calls.get())

            callAsync(ConnectHostContract.id, "isLoggedIn")
            assertEquals("eager=$eager: after first call", 1, calls.get())
        }
    }
}
