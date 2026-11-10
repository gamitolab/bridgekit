// BridgeDispatch.swift
// BridgeKit iOS engine — where a native provider's members are invoked.

import Foundation

// MARK: - BridgeDispatch

/// Where the engine invokes a native provider's members, chosen per `provide()`.
///
/// - `engine` (default): today's behaviour. Members run on the engine's own
///   threads (Swift concurrency's global executor, or the calling JS thread for
///   sync members).
/// - `main`: fire methods and stream factories run on the main thread
///   (guaranteed). Async methods are started from the main actor; their body runs
///   on the main thread only when the provider method or type is `@MainActor`, or
///   when its module defaults to `nonisolated(nonsending)` (Swift 6.2). A plain
///   `nonisolated` async body runs on Swift's global executor whoever calls it
///   (SE-0338). Kotlin keeps a suspend body on Main; Swift cannot, so this
///   difference is a language limit, not an oversight. Mark your provider
///   `@MainActor` if its async methods touch UI.
///
/// In both modes:
/// - `Sync` members are never hopped: they run on the thread that called them (the
///   JS thread). A synchronous JS call waiting on the main thread could deadlock.
/// - State is unaffected: `BridgeState` publishes on the assigning thread.
public enum BridgeDispatch: Sendable {
    case engine
    case main
}

// MARK: - Task-local context

/// The dispatch of the binding the current provider call belongs to. Set by the
/// engine around `InboundContractAdapter.invoke`; generated adapters read it
/// through `bridgeKitDispatch(_:)`.
internal enum BridgeDispatchContext {
    @TaskLocal static var current: BridgeDispatch = .engine
}

// MARK: - Generated-code helper

/// Run a synchronous provider call (a fire method) where the binding's dispatch
/// says: on the main thread for `.main`, inline for `.engine`. Generated inbound
/// adapters wrap fire calls in it. Outside an engine call it runs inline.
public func bridgeKitDispatch<T>(_ body: () throws -> T) async throws -> T {
    guard BridgeDispatchContext.current == .main, !bridgeKitIsMainThread() else {
        return try body()
    }
    return try await bridgeKitRunOnMain(body)
}

/// Run a synchronous call on the main thread and wait for it (no blocking: the
/// caller suspends). Used for fire calls and stream factories.
internal func bridgeKitRunOnMain<T>(_ body: () throws -> T) async throws -> T {
    try await withoutActuallyEscaping(body) { escapable in
        #if swift(>=6.0)
        nonisolated(unsafe) let call = escapable
        let result = try await MainActor.run { () throws -> BridgeDispatchBox<T> in
            BridgeDispatchBox(try call())
        }
        return result.value
        #else
        let result = try await MainActor.run { () throws -> BridgeDispatchBox<T> in
            BridgeDispatchBox(try escapable())
        }
        return result.value
        #endif
    }
}

/// `Thread.isMainThread` is unavailable from async contexts in Swift 6; reading it
/// from a synchronous function is fine and is exactly what is meant here.
internal func bridgeKitIsMainThread() -> Bool { Thread.isMainThread }

/// Carries a provider result back from the main actor. The value is produced on
/// the main thread and handed to the waiting engine task, which does nothing
/// else with it concurrently.
internal struct BridgeDispatchBox<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}

// MARK: - Engine hops

/// Call `body` from the main actor and wait for it. Used by the engine to enter
/// `InboundContractAdapter.invoke` for `.main` bindings. `body` must itself be
/// `@MainActor`: a plain async closure would leave the main actor immediately.
@MainActor
internal func bridgeKitOnMainActor<T>(_ body: @MainActor () async throws -> T) async throws -> T {
    try await body()
}
