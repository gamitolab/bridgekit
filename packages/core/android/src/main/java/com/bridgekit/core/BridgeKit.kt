package com.bridgekit.core

import com.bridgekit.discovery.BridgeKitHost
import com.bridgekit.discovery.BridgeKitModule
import com.bridgekit.runtime.BridgeContractDefinition
import com.bridgekit.runtime.BridgeKitNative
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import java.util.ServiceLoader

/**
 * Public entry point for the BridgeKit Kotlin core.
 *
 * Usage:
 *   // DI-friendly:
 *   val bridgeKit = BridgeKit.default
 *
 *   // Provide a native contract:
 *   val binding = bridgeKit.provide(ConnectHostContract) { ConnectHostImpl(deps) }
 *   binding.close()
 *
 *   // Consume a JS-provided contract:
 *   val lia = bridgeKit.consume(LiaFeatureContract)
 *   val count = lia.getUnreadCount()
 */
class BridgeKit internal constructor(
    internal val router: Router = Router(StateStore(), ParkBuffer()),
    private val mainThreadChecker: MainThreadChecker = AndroidMainThreadChecker,
) : BridgeKitApi {

    companion object {
        /** Shared default instance. Use for production; inject custom instances for tests. */
        val default: BridgeKit by lazy {
            BridgeKit().also { it._installAsDelegate() }
        }

        /** Tracing flag — mirrors [com.bridgekit.diagnostics.BridgeKitDiagnostics.devTracing]. */
        var devTracing: Boolean
            get() = com.bridgekit.diagnostics.BridgeKitDiagnostics.devTracing
            set(value) { com.bridgekit.diagnostics.BridgeKitDiagnostics.devTracing = value }
    }

    init {
        // Non-default instances used in tests may also need the delegate installed
    }

    private fun _installAsDelegate() {
        BridgeKitNative.delegate = router
    }

    // ============================================================================
    // provide
    // ============================================================================

    /**
     * Register a native provider for [definition] in [scope].
     *
     * The [factory] runs exactly once, inside this call, on the caller's thread, for every
     * contract: registering the binding reads the provider's initial state, which needs the
     * instance. [eager] does not change that today (it only picks how the instance is
     * wrapped) and is kept for source compatibility. [dispatch] never moves the factory.
     * Returns a [Binding] handle; call [Binding.close] to de-register.
     *
     * [dispatch] picks where JS calls into the provider run: [BridgeDispatch.Engine] (default,
     * the BridgeKit engine) or [BridgeDispatch.Main] (async, fire and stream-factory members
     * on the Android main thread). `querySync` members are never hopped and state flows are
     * unaffected; see [BridgeDispatch].
     *
     * If a binding already exists for (contract, scope), it is closed with
     * [CloseReason.Replacing] and replaced by the new one.
     */
    override fun <P : Any, C : Any> provide(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope,
        eager: Boolean,
        dispatch: BridgeDispatch,
        factory: () -> P,
    ): Binding {
        val impl = if (eager) factory() else lazy(factory)
        val bindingScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val baseAdapter = if (eager) {
            @Suppress("UNCHECKED_CAST")
            definition.inbound(impl as P)
        } else {
            // Lazy wrapper, but registerBinding reads stateInitials, which resolves it inside provide().
            @Suppress("UNCHECKED_CAST")
            LazyInboundAdapter(definition as BridgeContractDefinition<Any, Any>, impl as Lazy<Any>)
        }
        val adapter = when (dispatch) {
            // No wrapper: today's behaviour, unchanged by construction.
            BridgeDispatch.Engine -> baseAdapter
            BridgeDispatch.Main -> MainDispatchAdapter(baseAdapter)
        }

        val entry = BindingEntry(definition, scope, adapter, bindingScope)
        router.registerBinding(entry)

        // Wire up close: when the binding entry is closed, remove from router
        val bindingHandle = object : Binding {
            override val contractId: String get() = entry.contractId
            override val scope: Scope get() = entry.scope
            override val isLive: Boolean get() = entry.isLive

            override fun close(reason: CloseReason) {
                if (!entry.isLive) return
                entry.close(reason)
                router.removeBinding(entry)
            }
        }
        return bindingHandle
    }

    // ============================================================================
    // consume
    // ============================================================================

    /**
     * Obtain a typed consumer proxy for [definition].
     * Suspends until the contract is provided (bounded by readiness timeout).
     * Throws [BridgeKitException] if unavailable after timeout.
     */
    override suspend fun <P : Any, C : Any> consume(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope,
    ): C {
        val caller = OutboundCallerImpl(
            contractId = definition.id,
            scope = scope,
            router = router,
            mainThreadChecker = mainThreadChecker,
            readinessTimeoutMs = router.readinessTimeoutMs,
            callTimeoutMs = router.callTimeoutMs,
        )
        // Return the proxy immediately. Readiness is handled per-call by the proxy
        // (OutboundCallerImpl.awaitDispatcher): it resolves instantly once the JS
        // dispatcher is connected. A JS-provided contract has NO native binding, so a
        // blocking awaitProvided() here would needlessly wait the full readiness timeout
        // (the native registry never sees JS providers) — that was the source of multi-second
        // loaders on every native→JS call.
        return definition.outbound(caller)
    }

    /**
     * Return a consumer proxy immediately (null if not currently provided).
     */
    fun <P : Any, C : Any> tryConsume(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope = Scope.Global,
    ): C? {
        if (!router.isProvided(definition.id, scope)) return null
        val caller = OutboundCallerImpl(
            contractId = definition.id,
            scope = scope,
            router = router,
            mainThreadChecker = mainThreadChecker,
        )
        return definition.outbound(caller)
    }

    /** Check if a contract is currently provided. */
    override fun <P : Any, C : Any> isProvided(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope,
    ): Boolean = router.isProvided(definition.id, scope)

    override fun addJsConnectionListener(listener: (epoch: Long) -> Unit): java.io.Closeable =
        router.addJsConnectionListener(listener)

    /** Await until a contract is provided, with explicit timeout. */
    suspend fun <P : Any, C : Any> awaitProvided(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope = Scope.Global,
        timeoutMs: Long = 30_000,
    ): Boolean = router.awaitProvided(definition.id, scope, timeoutMs)

    // ============================================================================
    // initialize (ServiceLoader discovery)
    // ============================================================================

    /**
     * Run ServiceLoader discovery for global-scope modules.
     * Must be called BEFORE reactHost.start() — modules register synchronously.
     *
     * Hard-errors (throws [IllegalStateException]) on duplicate global provide of the same
     * contract id by two different modules.
     */
    fun initialize(host: BridgeKitHost) {
        val modules = ServiceLoader.load(BridgeKitModule::class.java).toList()
        val registeredIds = mutableMapOf<String, String>() // contractId → module class name

        for (module in modules) {
            val moduleName = module.javaClass.name
            val guardedBridgeKit = GuardedBridgeKit(this, registeredIds, moduleName)
            module.register(guardedBridgeKit, host)
        }
    }

    // ============================================================================
    // dump
    // ============================================================================

    /**
     * Return a structured one-line-per-entry diagnostic dump.
     * Safe to call from any thread.
     */
    fun dump(): String = router.dump()
}

// ============================================================================
// LazyInboundAdapter — wraps a lazy factory with an InboundContractAdapter
// ============================================================================

private class LazyInboundAdapter(
    private val definition: BridgeContractDefinition<Any, Any>,
    private val lazyImpl: Lazy<Any>,
) : com.bridgekit.runtime.InboundContractAdapter {

    private val adapter: com.bridgekit.runtime.InboundContractAdapter by lazy {
        definition.inbound(lazyImpl.value)
    }

    override val stateInitials: Map<String, Any?> get() = adapter.stateInitials
    override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? = adapter.invoke(member, payload)
    override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? = adapter.invokeSync(member, payload)
    override fun openStream(member: String, payload: Map<String, Any?>?): kotlinx.coroutines.flow.Flow<Any?> = adapter.openStream(member, payload)
    override fun stateFlows(): Map<String, kotlinx.coroutines.flow.StateFlow<Any?>> = adapter.stateFlows()
}

// ============================================================================
// MainDispatchAdapter — BridgeDispatch.Main
// ============================================================================

/**
 * Runs a provider's async and fire members and its stream factories on the main thread.
 *
 * `Dispatchers.Main.immediate` is resolved per call, never at construction, so an
 * [BridgeDispatch.Engine] provider (and the JVM unit tests) never touch the main dispatcher.
 * The hop suspends: the engine thread is never blocked waiting on the main thread.
 *
 * Not hopped: [invokeSync] (JS is blocked on it; waiting on a busy main thread could
 * deadlock or ANR), the stream's collection (only the factory call moves) and state.
 */
private class MainDispatchAdapter(
    private val delegate: com.bridgekit.runtime.InboundContractAdapter,
) : com.bridgekit.runtime.InboundContractAdapter {

    override val stateInitials: Map<String, Any?> get() = delegate.stateInitials

    override suspend fun invoke(member: String, payload: Map<String, Any?>?): Any? =
        withContext(Dispatchers.Main.immediate) { delegate.invoke(member, payload) }

    override fun invokeSync(member: String, payload: Map<String, Any?>?): Any? =
        delegate.invokeSync(member, payload)

    // Cold wrapper: the factory runs on main when StreamHub starts the upstream, and a
    // factory throw surfaces inside StreamHub's collect, giving the same terminal as Engine.
    override fun openStream(member: String, payload: Map<String, Any?>?): Flow<Any?> = flow {
        val upstream = withContext(Dispatchers.Main.immediate) { delegate.openStream(member, payload) }
        emitAll(upstream)
    }

    override fun stateFlows(): Map<String, StateFlow<Any?>> = delegate.stateFlows()
}

// ============================================================================
// GuardedBridgeKit — wraps BridgeKit for duplicate-global-provide detection
// ============================================================================

/**
 * Passed to each [BridgeKitModule] during ServiceLoader discovery.
 * Delegates to the real [BridgeKit] but rejects duplicate global provides.
 */
internal class GuardedBridgeKit(
    private val delegate: BridgeKit,
    private val registeredIds: MutableMap<String, String>,
    private val moduleName: String,
) : BridgeKitApi {

    override fun <P : Any, C : Any> provide(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope,
        eager: Boolean,
        dispatch: BridgeDispatch,
        factory: () -> P,
    ): Binding {
        if (scope is Scope.Global) {
            val existing = registeredIds[definition.id]
            if (existing != null) {
                throw IllegalStateException(
                    "BridgeKit ServiceLoader: duplicate global provide for contract '${definition.id}'. " +
                        "Already registered by '$existing', attempted again by '$moduleName'.",
                )
            }
            registeredIds[definition.id] = moduleName
        }
        return delegate.provide(definition, scope, eager, dispatch, factory)
    }

    override suspend fun <P : Any, C : Any> consume(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope,
    ): C = delegate.consume(definition, scope)

    override fun <P : Any, C : Any> isProvided(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope,
    ): Boolean = delegate.isProvided(definition, scope)

    override fun addJsConnectionListener(listener: (epoch: Long) -> Unit): java.io.Closeable =
        delegate.addJsConnectionListener(listener)
}
