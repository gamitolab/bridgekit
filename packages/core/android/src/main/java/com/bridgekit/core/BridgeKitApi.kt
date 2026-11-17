package com.bridgekit.core

import com.bridgekit.runtime.BridgeContractDefinition

/**
 * Minimal public API surface of BridgeKit used by [com.bridgekit.discovery.BridgeKitModule].
 * Allows the ServiceLoader discovery layer to inject a guarded wrapper without subclassing
 * the concrete [BridgeKit] class.
 */
interface BridgeKitApi {
    /**
     * Register a native provider for [definition] in [scope] and return its [Binding].
     *
     * [factory] runs exactly once, inside this call, on the caller's thread. If it throws,
     * nothing is registered and an existing provider for the same contract and scope stays
     * live. [dispatch] picks where JS calls into the provider run; see [BridgeDispatch].
     */
    fun <P : Any, C : Any> provide(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope = Scope.Global,
        dispatch: BridgeDispatch = BridgeDispatch.Engine,
        factory: () -> P,
    ): Binding

    /** Same as `provide` without [eager]; kept so existing calls compile. */
    @Deprecated(
        "The factory always runs inside provide(); eager has no effect. Remove the argument.",
        ReplaceWith("provide(definition, scope, dispatch, factory)"),
    )
    fun <P : Any, C : Any> provide(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope = Scope.Global,
        @Suppress("UNUSED_PARAMETER") eager: Boolean,
        dispatch: BridgeDispatch = BridgeDispatch.Engine,
        factory: () -> P,
    ): Binding = provide(definition, scope, dispatch, factory)

    suspend fun <P : Any, C : Any> consume(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope = Scope.Global,
    ): C

    fun <P : Any, C : Any> isProvided(
        definition: BridgeContractDefinition<P, C>,
        scope: Scope = Scope.Global,
    ): Boolean

    /**
     * Register [listener] to be told about every JS dispatcher connection: the first one and
     * every JS reload after it, with the new connection epoch.
     *
     * - Called once per connection, after the engine has finished its own connection work
     *   (prior-epoch streams, parked calls and JS-provided contracts are already reset) and
     *   outside the engine lock.
     * - Runs on a BridgeKit background thread (a single serial lane over
     *   `Dispatchers.Default`), never on the JS thread or the main thread, and never inside
     *   the connect call itself. Listeners of one connection run in registration order, and
     *   connections are delivered in epoch order. Hop to the main thread yourself if you
     *   touch UI. Delivery is asynchronous: it can run while JS is still starting, so JS
     *   providers of the new bundle may not be registered yet.
     * - Not retroactive: a listener added after a connection is not called for it.
     * - A listener that throws is isolated: the connection and the other listeners are not
     *   affected.
     *
     * Call [java.io.Closeable.close] on the returned handle to remove the listener. Closing is
     * idempotent, and a closed listener is not called for any connection whose delivery has
     * not started yet.
     */
    fun addJsConnectionListener(listener: (epoch: Long) -> Unit): java.io.Closeable
}
