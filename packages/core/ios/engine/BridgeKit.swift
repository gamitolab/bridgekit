// BridgeKit.swift
// BridgeKit iOS engine — public entry point.
//
// Usage:
//   let binding = BridgeKit.default.provide(ConnectHostContract) { ConnectHostImpl() }
//   binding.close()
//
//   // consume() returns the proxy immediately; readiness is deferred to per-call awaitDispatcher().
//   let lia = BridgeKit.default.consume(LiaFeatureContract)
//   let count = try await lia.getUnreadCount()

import Foundation

// MARK: - BridgeKitApi protocol

/// Minimal public API surface of BridgeKit.
public protocol BridgeKitApi: AnyObject {
    // P/C are unconstrained — generated contracts pass protocol existentials
    // (`any FooContract`) which do not satisfy an `AnyObject` generic constraint.
    func provide<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope,
        dispatch: BridgeDispatch,
        factory: () -> P
    ) -> Binding

    func consume<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope
    ) -> C

    func isProvided<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope
    ) -> Bool

    func addJsConnectionListener(_ listener: @escaping (_ epoch: Int64) -> Void) -> Binding
}

public extension BridgeKitApi {
    /// `provide` without `dispatch` (`.engine`), so calls written before the
    /// dispatch option keep compiling through `any BridgeKitApi`.
    func provide<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope,
        factory: () -> P
    ) -> Binding {
        provide(definition, scope: scope, dispatch: .engine, factory: factory)
    }
}

// MARK: - BridgeKitRuntime
//
// Named BridgeKitRuntime (not BridgeKit) to avoid a C++ namespace collision in
// the generated Swift/C++ bridge header: a Swift class named "BridgeKit" inside
// a module named "BridgeKit" produces `namespace BridgeKit { class BridgeKit }`,
// causing ambiguous `_impl` lookups in the Nitro C++ bridge.

/// One JS runtime per process. BridgeKit serves a single connected JS runtime at a
/// time: when a JS runtime connects (a new bundle, a reload, or a second React
/// Native runtime), it replaces the previous one. Everything that belonged to the
/// previous runtime is dropped at that moment and never calls into it again:
/// - native→JS streams it opened are cancelled without a terminal;
/// - its state observers are removed;
/// - its JS-provided contracts become unprovided until the new runtime provides them;
/// - native→JS calls in flight to it fail with BRIDGE_NOT_READY, and JS→native
///   streams it was feeding end with BRIDGE_NOT_READY;
/// - anything it still sends with its old epoch is rejected with BRIDGE_NOT_READY.
/// Running two JS runtimes against one process at the same time is not supported.
public final class BridgeKitRuntime: BridgeKitApi {

    /// Shared default instance. Use for production.
    public static let `default`: BridgeKitRuntime = {
        let bk = BridgeKitRuntime()
        bk._installAsDelegate()
        return bk
    }()

    internal let router: Router

    public init(
        readinessTimeoutMs: UInt64 = 5_000,
        callTimeoutMs: UInt64 = 30_000
    ) {
        self.router = Router(
            readinessTimeoutMs: readinessTimeoutMs,
            callTimeoutMs: callTimeoutMs
        )
    }

    private func _installAsDelegate() {
        BridgeKitNative.shared.delegate = router
        BKTransportInstallHooks(router)
    }

    // MARK: - provide

    /// Register a native provider for [definition] in [scope].
    ///
    /// Returns a Binding handle; call binding.close() to de-register.
    /// If a binding already exists for (contract, scope), it is closed with
    /// .replacing and replaced.
    ///
    /// `dispatch` chooses where the provider's members run: `.engine` (default,
    /// unchanged behaviour) or `.main`. With `.main`, fire methods and stream
    /// factories run on the main thread; async methods are started from the main
    /// actor, and their body stays on main only if the method or provider type is
    /// `@MainActor` (or its module defaults to `nonisolated(nonsending)`). Kotlin
    /// keeps suspend bodies on Main; Swift cannot (SE-0338), a language limit.
    /// `Sync` members and state are never hopped. See `BridgeDispatch`.
    public func provide<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope = .global,
        dispatch: BridgeDispatch = .engine,
        factory: () -> P
    ) -> Binding {
        let impl = factory()
        let adapter = definition.inbound(impl)

        let anyDef = definition as AnyBridgeContractDefinition
        let entry = BindingEntry(definition: anyDef, scope: scope, adapter: adapter, dispatch: dispatch)
        router.registerBinding(entry)

        let handle = BindingHandle(entry: entry, router: router)
        return handle
    }

    // MARK: - consume

    /// Obtain a typed consumer proxy for [definition].
    ///
    /// Returns the proxy immediately — readiness deferred to per-call awaitDispatcher.
    public func consume<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope = .global
    ) -> C {
        let caller = OutboundCallerImpl(
            contractId: definition.id,
            scope: scope,
            router: router,
            readinessTimeoutMs: router.readinessTimeoutMs,
            callTimeoutMs: router.callTimeoutMs
        )
        return definition.outbound(caller)
    }

    // MARK: - isProvided

    public func isProvided<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope = .global
    ) -> Bool {
        router.isProvided(contractId: definition.id, scope: scope)
    }

    /// Await until a contract is provided, with explicit timeout.
    public func awaitProvided<P, C>(
        _ definition: BridgeContractDefinition<P, C>,
        scope: Scope = .global,
        timeoutMs: UInt64 = 30_000
    ) async -> Bool {
        await router.awaitProvided(contractId: definition.id, scope: scope, timeoutMs: timeoutMs)
    }

    // MARK: - JS connection listener

    /// Call `listener` once per JS dispatcher connection — the first one and every
    /// reload — with the new epoch. Use it to re-push native state or reset
    /// host-side caches after a JS reload.
    ///
    /// - Called after `connectDispatcher` has finished its own work (the new epoch
    ///   is current, state snapshot taken) and outside the engine lock.
    /// - Runs on a private serial background queue, not the JS thread and not the
    ///   main thread; hop yourself if you need one. Listeners are called in epoch
    ///   order; a listener that blocks delays the listeners after it, never the
    ///   connection itself.
    /// - Asynchronous: the listener may run before or after JS has received the
    ///   connection result, so do not assume JS-side state is ready inside it.
    /// - Not retroactive: a listener added after a connection is not called for it.
    /// - `close()` on the returned `Binding` removes the listener; it is not called
    ///   again, even for a connection already in flight.
    ///
    /// The returned `Binding` reports `contractId` "bridgekit.js-connection" and
    /// `.global` scope; it is not a contract binding.
    public func addJsConnectionListener(_ listener: @escaping (_ epoch: Int64) -> Void) -> Binding {
        let id = router.addConnectionListener(listener)
        return ConnectionListenerHandle(id: id, router: router)
    }

    // MARK: - dump

    public func dump() -> String { router.dump() }
}

// MARK: - BindingHandle

private final class BindingHandle: Binding {
    private let entry: BindingEntry
    /// Strong: a handle may outlive a non-default runtime (B-08). No cycle, the
    /// Router does not reference its handles.
    private let router: Router

    init(entry: BindingEntry, router: Router) {
        self.entry = entry
        self.router = router
    }

    var contractId: String { entry.contractId }
    var scope: Scope { entry.scope }
    var isLive: Bool { router.isLive(entry) }

    func close(reason: CloseReason) {
        router.closeBinding(entry, reason: reason)
    }
}

// MARK: - ConnectionListenerHandle

private final class ConnectionListenerHandle: Binding {
    private let id: Int
    private weak var router: Router?

    init(id: Int, router: Router) {
        self.id = id
        self.router = router
    }

    var contractId: String { "bridgekit.js-connection" }
    var scope: Scope { .global }
    var isLive: Bool { router?.hasConnectionListener(id) ?? false }

    func close(reason: CloseReason) {
        router?.removeConnectionListener(id)
    }
}

// MARK: - Router: BridgeKitNativeDelegate conformance

extension Router: BridgeKitNativeDelegate {}
