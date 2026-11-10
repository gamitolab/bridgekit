package com.bridgekit

import com.bridgekit.core.BridgeDispatch
import com.bridgekit.core.BridgeKit
import com.bridgekit.core.BridgeKitApi
import com.bridgekit.core.GuardedBridgeKit
import com.bridgekit.core.MainThreadChecker
import com.bridgekit.core.ParkBuffer
import com.bridgekit.core.Router
import com.bridgekit.core.Scope
import com.bridgekit.core.StateStore
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.BridgeKitDecodeException
import com.bridgekit.runtime.InboundContractAdapter
import com.bridgekit.runtime.JsDispatcherCallbacks
import com.bridgekit.runtime.OutboundCaller
import com.bridgekit.contracts.connect.host.ConnectHost
import com.bridgekit.contracts.connect.host.ConnectHostContract
import com.bridgekit.contracts.connect.host.Connectivity
import com.bridgekit.contracts.connect.host.GetDeviceInfoResult
import com.bridgekit.contracts.connect.host.InstallEsimParams
import com.bridgekit.contracts.connect.host.InstallEsimResult
import com.bridgekit.contracts.connect.host.PickMediaParams
import com.bridgekit.contracts.connect.host.PickMediaResult
import com.bridgekit.contracts.connect.host.TrackEventParams
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * G-12: `provide(..., dispatch = BridgeDispatch.Main)` runs a provider's async, fire and
 * stream-factory members on the main thread; `querySync` is never hopped; `Engine` keeps
 * today's behaviour.
 */
class BridgeDispatchTest {

    private val contractId = "dispatch.probe"
    private val mainThreadName = "fake-main"

    private lateinit var fakeMain: ExecutorCoroutineDispatcher
    private lateinit var router: Router
    private lateinit var bridgeKit: BridgeKit

    /** Provider whose members record the thread they run on. */
    private class Probe(val label: String = "probe") {
        val threads = ConcurrentHashMap<String, String>()
        fun record(member: String) {
            // Coroutine debug mode (assertions on) appends " @coroutine#N" to the name.
            threads[member] = Thread.currentThread().name.substringBefore(" @coroutine")
        }
    }

    /**
     * Hand-written definition shaped like the generated one: `fire` returns null through
     * invoke, `sync` is reached only through invokeSync, `ticks` is a stream factory.
     */
    private inner class ProbeDefinition : BridgeContractDefinition<Probe, OutboundCaller>(
        id = contractId,
        contractHash = "00000000",
        memberHashes = emptyMap(),
    ) {
        override fun inbound(impl: Probe): InboundContractAdapter = object : InboundContractAdapter {
            override val stateInitials: Map<String, Any?> = emptyMap()

            override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = when (member) {
                "query" -> { impl.record("query"); impl.label }
                "fire" -> { impl.record("fire"); null }
                "boom" -> throw IllegalStateException("boom")
                "decode" -> throw BridgeKitDecodeException("field", "String")
                else -> throw IllegalArgumentException("Unknown member: $member")
            }

            override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = when (member) {
                "sync" -> { impl.record("sync"); impl.label }
                else -> throw IllegalArgumentException("Unknown sync member: $member")
            }

            override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = when (member) {
                "ticks" -> {
                    impl.record("ticks.factory")
                    flow {
                        impl.record("ticks.collect")
                        emit(1.0)
                    }
                }
                "broken" -> throw IllegalStateException("factory failed")
                else -> throw IllegalArgumentException("Unknown stream: $member")
            }

            override fun stateFlows(): Map<String, StateFlow<Any?>> = emptyMap()
        }

        override fun outbound(caller: OutboundCaller): OutboundCaller = caller
    }

    private val definition = ProbeDefinition()

    @Before
    fun setup() {
        fakeMain = Executors.newSingleThreadExecutor { Thread(it, mainThreadName) }.asCoroutineDispatcher()
        Dispatchers.setMain(fakeMain)
        router = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
        bridgeKit = BridgeKit(router)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        fakeMain.close()
    }

    // ---- helpers ------------------------------------------------------------------

    private fun env(member: String) = mapOf(
        "contractId" to contractId,
        "member" to member,
        "scope" to mapOf("kind" to "global"),
    )

    private fun invoke(member: String): Map<String, Any?> {
        val result = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(env(member)) { result.add(it) }
        return result.poll(5, TimeUnit.SECONDS) ?: error("invoke '$member' never completed")
    }

    /** Opens a stream and returns its terminal envelope; values are collected into [values]. */
    private fun openStream(member: String, values: MutableList<Any?> = mutableListOf()): Map<String, Any?> {
        val end = LinkedBlockingQueue<Map<String, Any?>>()
        router.openStream(env(member), onNext = { values.add(it) }, onEnd = { end.add(it) })
        return end.poll(5, TimeUnit.SECONDS) ?: error("stream '$member' never ended")
    }

    // ---- Main ---------------------------------------------------------------------

    @Test
    fun `Main runs async query, fire and stream factory on the main thread`() {
        val probe = Probe()
        bridgeKit.provide(definition, dispatch = BridgeDispatch.Main) { probe }

        assertEquals(mapOf("ok" to true, "value" to "probe"), invoke("query"))
        assertEquals(mapOf("ok" to true, "value" to null), invoke("fire"))
        val values = mutableListOf<Any?>()
        val end = openStream("ticks", values)

        assertEquals(true, end["ok"])
        assertEquals(listOf<Any?>(mapOf("v" to 1.0)), values)
        assertEquals(mainThreadName, probe.threads["query"])
        assertEquals(mainThreadName, probe.threads["fire"])
        assertEquals(mainThreadName, probe.threads["ticks.factory"])
        // Only the factory hops; the returned flow is collected by the engine as today.
        assertNotEquals(mainThreadName, probe.threads["ticks.collect"])
    }

    @Test
    fun `Main never hops a sync member`() {
        val probe = Probe()
        bridgeKit.provide(definition, dispatch = BridgeDispatch.Main) { probe }

        val result = router.invokeSync(env("sync"))

        assertEquals(mapOf("ok" to true, "value" to "probe"), result)
        assertEquals(Thread.currentThread().name, probe.threads["sync"])
    }

    @Test
    fun `Main keeps the error mapping of Engine`() {
        bridgeKit.provide(definition, dispatch = BridgeDispatch.Main) { Probe() }

        val boom = invoke("boom")
        assertEquals("PROVIDER_ERROR", boom["code"])
        assertEquals("IllegalStateException: boom", boom["message"])
        assertEquals("METHOD_NOT_FOUND", invoke("missing")["code"])
        assertEquals("VALIDATION_FAILED", invoke("decode")["code"])
        assertEquals("METHOD_NOT_FOUND", router.invokeSync(env("missingSync"))["code"])
    }

    @Test
    fun `Main ends a throwing stream factory with the same terminal as Engine`() {
        bridgeKit.provide(definition, dispatch = BridgeDispatch.Main) { Probe() }
        val mainEnd = openStream("broken")

        bridgeKit.provide(definition, dispatch = BridgeDispatch.Engine) { Probe() }
        val engineEnd = openStream("broken")

        assertEquals(false, mainEnd["ok"])
        assertEquals(engineEnd, mainEnd)
    }

    // ---- Engine (today's behaviour) ------------------------------------------------

    @Test
    fun `Engine is the default and runs every member off the main thread as today`() {
        val probe = Probe()
        bridgeKit.provide(definition) { probe }

        invoke("query")
        invoke("fire")
        openStream("ticks")
        router.invokeSync(env("sync"))

        assertNotEquals(mainThreadName, probe.threads["query"])
        assertNotEquals(mainThreadName, probe.threads["fire"])
        assertNotEquals(mainThreadName, probe.threads["ticks.factory"])
        assertTrue(probe.threads["query"]!!.startsWith("DefaultDispatcher-worker"))
        assertEquals(Thread.currentThread().name, probe.threads["sync"])
    }

    // ---- behaviour that shares the changed provide() code ---------------------------

    @Test
    fun `replacing a Main provider routes calls to the new provider on the main thread`() {
        val first = Probe("first")
        val second = Probe("second")
        val firstBinding = bridgeKit.provide(definition, dispatch = BridgeDispatch.Main) { first }
        bridgeKit.provide(definition, dispatch = BridgeDispatch.Main) { second }

        val result = invoke("query")

        assertEquals("second", result["value"])
        assertEquals(false, firstBinding.isLive)
        assertEquals(mainThreadName, second.threads["query"])
    }

    @Test
    fun `factory runs once on the provide caller thread, eager or not, and is never hopped`() {
        // Pins today's behaviour: provide() reads stateInitials, which resolves even a
        // non-eager factory at provide time (see report: "lazy" provide is not lazy).
        for (eager in listOf(true, false)) {
            val calls = AtomicInteger(0)
            val factoryThreads = LinkedBlockingQueue<String>()
            bridgeKit.provide(definition, eager = eager, dispatch = BridgeDispatch.Main) {
                calls.incrementAndGet()
                factoryThreads.add(Thread.currentThread().name)
                Probe()
            }
            invoke("query")
            invoke("fire")

            assertEquals("eager=$eager", 1, calls.get())
            assertEquals("eager=$eager", Thread.currentThread().name, factoryThreads.poll())
        }
    }

    @Test
    fun `module registration forwards dispatch to the real instance`() {
        val guarded = GuardedBridgeKit(bridgeKit, mutableMapOf(), "Module1")
        val probe = Probe()
        guarded.provide(definition, dispatch = BridgeDispatch.Main) { probe }

        invoke("query")

        assertEquals(mainThreadName, probe.threads["query"])
    }

    @Test
    fun `consume from the main thread is still allowed`() = runBlocking {
        router.connectDispatcher(
            emptyMap(),
            JsDispatcherCallbacks(
                onInvoke = { _, complete -> complete(mapOf("ok" to true, "value" to "pong"), null) },
                onStreamOpen = {},
                onStreamClose = {},
                onStateWrite = {},
            ),
        )
        val onMain = BridgeKit(router, MainThreadChecker { true })

        val caller = onMain.consume(definition)

        assertEquals("pong", withTimeout(2_000) { caller.invoke("ping", null) })
    }

    @Test
    fun `existing provide call shapes still compile`() {
        val api: BridgeKitApi = bridgeKit
        api.provide(definition) { Probe() }
        api.provide(definition, Scope.Global) { Probe() }
        api.provide(definition, Scope.Global, true) { Probe() }
        api.provide(definition, Scope.Feature("f"), eager = false) { Probe() }
        api.provide(definition = definition, scope = Scope.Global, eager = true, factory = { Probe() })
        api.provide(definition, factory = { Probe() })
        bridgeKit.provide(definition, Scope.Global, false, BridgeDispatch.Main) { Probe() }
        bridgeKit.provide(definition, dispatch = BridgeDispatch.Engine, factory = { Probe() })

        assertTrue(bridgeKit.isProvided(definition, Scope.Global))
    }

    // ---- generated contract (ConnectHostContract) ----------------------------------

    /** Generated provider that records the thread of getDeviceInfo, a querySync member. */
    private class RecordingConnectHost : ConnectHost {
        val deviceInfoThreads = LinkedBlockingQueue<String>()
        override fun showLogin() {}
        override suspend fun isLoggedIn(): Boolean = true
        override suspend fun installEsim(params: InstallEsimParams) = InstallEsimResult.SUCCESS
        override fun getDeviceInfo(): GetDeviceInfoResult {
            deviceInfoThreads.add(Thread.currentThread().name.substringBefore(" @coroutine"))
            return GetDeviceInfoResult("TestPhone", "15.0")
        }
        override suspend fun pickMedia(params: PickMediaParams): PickMediaResult? = null
        override fun trackEvent(params: TrackEventParams) {}
        override fun otpCodes(): Flow<String> = flowOf("123456")
        override val connectivity = MutableStateFlow(Connectivity(online = false))
    }

    private fun connectHostEnv(member: String) = mapOf(
        "contractId" to ConnectHostContract.id,
        "member" to member,
        "scope" to mapOf("kind" to "global"),
    )

    @Test
    fun `Main never hops a generated querySync member on the sync path`() {
        val host = RecordingConnectHost()
        bridgeKit.provide(ConnectHostContract, dispatch = BridgeDispatch.Main) { host }

        val result = router.invokeSync(connectHostEnv("getDeviceInfo"))

        assertEquals(true, result["ok"])
        assertEquals(Thread.currentThread().name, host.deviceInfoThreads.poll(5, TimeUnit.SECONDS))
    }

    @Test
    fun `Main hops a generated sync member only when it arrives as an async invoke`() {
        // The generated adapter also lists querySync members in its async `invoke`. The typed
        // JS client never sends them that way (it calls invokeSync), so this path is reached
        // only by an untyped async envelope: JS awaits a promise there and is not blocked,
        // so the hop cannot deadlock. Pinned so the behaviour is explicit.
        val host = RecordingConnectHost()
        bridgeKit.provide(ConnectHostContract, dispatch = BridgeDispatch.Main) { host }

        val result = LinkedBlockingQueue<Map<String, Any?>>()
        router.invoke(connectHostEnv("getDeviceInfo")) { result.add(it) }

        assertEquals(true, result.poll(5, TimeUnit.SECONDS)?.get("ok"))
        assertEquals(mainThreadName, host.deviceInfoThreads.poll(5, TimeUnit.SECONDS))
    }

    /** stateRead and connect snapshot after a provider change has settled, for one dispatch mode. */
    private fun stateUnder(dispatch: BridgeDispatch): Pair<Any?, Any?> {
        val localRouter = Router(StateStore(), ParkBuffer(), readinessTimeoutMs = 200, callTimeoutMs = 2_000)
        val host = RecordingConnectHost()
        BridgeKit(localRouter).provide(ConnectHostContract, dispatch = dispatch) { host }

        // Wait for the provider change to reach the engine, so the result does not depend on
        // when the engine's state collector first runs (it races provide() today).
        // The fixture's collector stores the provider's raw value (see report), so the
        // settled value is the raw Connectivity.
        val readEnv = connectHostEnv("connectivity")
        host.connectivity.value = Connectivity(online = true)
        val settled = mapOf("ok" to true, "value" to mapOf("v" to Connectivity(online = true)))
        val deadline = System.currentTimeMillis() + 5_000
        var after = localRouter.stateRead(readEnv)
        while (after != settled && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
            after = localRouter.stateRead(readEnv)
        }
        assertEquals("state change never reached the engine ($dispatch)", settled, after)

        @Suppress("UNCHECKED_CAST")
        val snapshot = (localRouter.connectDispatcher(emptyMap(), StubJsDispatcher().asCallbacks())["snapshot"]
            as List<Map<String, Any?>>).single { it["key"] == "connectivity" }["v"]
        return after to snapshot
    }

    @Test
    fun `Main leaves state unaffected`() {
        val main = stateUnder(BridgeDispatch.Main)
        val engine = stateUnder(BridgeDispatch.Engine)

        // Compared with Engine, not with a literal: the fixture's state collector stores the
        // provider's raw value today (see report), and dispatch must not change any of it.
        assertNotNull(main.second)
        assertEquals(engine, main)
    }
}
