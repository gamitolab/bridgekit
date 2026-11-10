// BridgeState.swift
// BridgeKit iOS engine — native-provided state holder.
//
// The Swift counterpart of the `MutableStateFlow<T>` a Kotlin provider exposes.
// A provider declares `var session: BridgeState<Session> { get }`, assigns
// `session.value`, and the engine sees every assignment in order.
//
// LOCK ORDER: state lock → engine lock. Publishing runs with the state's own
// (recursive) lock held, and the engine sink takes the engine lock inside it.
// The engine therefore never touches a state's lock while holding its own:
// sinks are detached through `BridgeStateSinkToken`, which has its own lock.

import Foundation

// MARK: - BridgeState

/// Thread-safe state holder for a native-provided contract state member.
///
/// - `value`: read or assign from any thread. Assigning publishes.
/// - `update(_:)`: atomic read-modify-write, one publish.
/// - `values`: an `AsyncStream` that yields the current value first, then every
///   change. Several consumers may iterate at once; cancelling one does not
///   affect the others.
///
/// Delivery to the bridge is synchronous: the engine state store holds the new
/// value before the setter returns, and concurrent assignments reach it in the
/// order they took effect. The value held when `provide()` runs is the state's
/// initial value on the bridge; an assignment made before `provide()` is kept.
///
/// Equal consecutive values: when `Value` is `Equatable`, assigning a value equal
/// to the current one publishes nothing (as Kotlin `MutableStateFlow` does).
/// When `Value` is not `Equatable`, every assignment publishes.
///
/// Publishing happens on the assigning thread, inside the setter. Do not assign
/// the same state from inside a `values` consumer expecting a re-entrant
/// publish to be ordered before the outer one; it is ordered after it.
public final class BridgeState<Value> {

    private let core: BridgeStateCore<Value>

    public init(_ initial: Value) {
        core = BridgeStateCore(initial)
    }

    /// The current value. Assigning publishes to the bridge and to `values`
    /// consumers before returning (unless equal to the current `Equatable` value).
    public var value: Value {
        get { core.get() }
        set { core.set(newValue) }
    }

    /// Atomic read-modify-write: no other assignment can interleave between the
    /// read and the write. Publishes once (or not at all if the result is equal
    /// to the current `Equatable` value).
    public func update(_ change: (inout Value) -> Void) {
        core.update(change)
    }

    /// The current value, then every published change.
    public var values: AsyncStream<Value> {
        core.makeValues()
    }

    // MARK: - Engine attachment

    /// Register an engine sink and deliver the current value to it, atomically:
    /// no assignment can fall between the initial delivery and the first change.
    internal func attach(_ sink: @escaping (Value) -> Void) -> BridgeStateSinkToken {
        core.attach(sink)
    }

    internal var sinkCountForTesting: Int { core.sinkCount }
    internal var consumerCountForTesting: Int { core.consumerCount }
}

/// Lock-guarded storage. `@unchecked Sendable` because every field is guarded by
/// `lock`; it is captured by `AsyncStream` termination handlers (which are
/// `@Sendable`) without requiring the host's `Value` to be Sendable.
private final class BridgeStateCore<Value>: @unchecked Sendable {

    // Recursive: a sink or observer reached from a publish may read the value.
    private let lock = NSRecursiveLock()
    private var value: Value
    private let isEqual: ((Value, Value) -> Bool)?

    private var sinks: [Int: (token: BridgeStateSinkToken, sink: (Value) -> Void)] = [:]
    private var consumers: [Int: AsyncStream<Value>.Continuation] = [:]
    private var nextId = 0

    init(_ initial: Value) {
        value = initial
        isEqual = Self.makeEquality()
    }

    func get() -> Value {
        lock.lock(); defer { lock.unlock() }
        return value
    }

    func set(_ newValue: Value) {
        lock.lock(); defer { lock.unlock() }
        setLocked(newValue)
    }

    func update(_ change: (inout Value) -> Void) {
        lock.lock(); defer { lock.unlock() }
        var next = value
        change(&next)
        setLocked(next)
    }

    func makeValues() -> AsyncStream<Value> {
        AsyncStream<Value>(bufferingPolicy: .unbounded) { continuation in
            lock.lock()
            let id = nextId
            nextId += 1
            consumers[id] = continuation
            continuation.yield(value)
            lock.unlock()
            continuation.onTermination = { [weak self] _ in
                self?.removeConsumer(id)
            }
        }
    }

    func attach(_ sink: @escaping (Value) -> Void) -> BridgeStateSinkToken {
        lock.lock(); defer { lock.unlock() }
        let token = BridgeStateSinkToken()
        let id = nextId
        nextId += 1
        sinks[id] = (token, sink)
        sink(value)
        return token
    }

    var sinkCount: Int {
        lock.lock(); defer { lock.unlock() }
        return sinks.values.filter { $0.token.isLive }.count
    }

    var consumerCount: Int {
        lock.lock(); defer { lock.unlock() }
        return consumers.count
    }

    private func removeConsumer(_ id: Int) {
        lock.lock()
        consumers.removeValue(forKey: id)
        lock.unlock()
    }

    private func setLocked(_ newValue: Value) {
        if let isEqual, isEqual(value, newValue) { return }
        value = newValue
        for (id, entry) in sinks {
            if entry.token.isLive {
                entry.sink(newValue)
            } else {
                sinks.removeValue(forKey: id)
            }
        }
        for continuation in consumers.values {
            #if swift(>=6.0)
            // Swift 6 `yield` takes a `sending` element; the value is also kept in
            // `value`, so it cannot be transferred. Same laundering the generated
            // pumps use: every consumer receives the value the setter received.
            nonisolated(unsafe) let shared = newValue
            continuation.yield(shared)
            #else
            continuation.yield(newValue)
            #endif
        }
    }

    private static func makeEquality() -> ((Value, Value) -> Bool)? {
        guard let equatable = Value.self as? any Equatable.Type else { return nil }
        func open<E: Equatable>(_: E.Type) -> (Value, Value) -> Bool {
            { lhs, rhs in
                guard let l = lhs as? E, let r = rhs as? E else { return false }
                return l == r
            }
        }
        return open(equatable)
    }
}

// Thread-safe by construction; the value itself still has to be Sendable to
// cross isolation domains, so the conformance is conditional on it.
extension BridgeState: @unchecked Sendable where Value: Sendable {}

// MARK: - BridgeStateSinkToken

/// Detaches an engine sink without taking the state's lock (the engine may hold
/// its own lock when a binding closes). The state drops dead sinks on its next
/// publish and never calls them again.
internal final class BridgeStateSinkToken: @unchecked Sendable {
    private let lock = NSLock()
    private var live = true

    var isLive: Bool {
        lock.lock(); defer { lock.unlock() }
        return live
    }

    func cancel() {
        lock.lock(); live = false; lock.unlock()
    }
}

// MARK: - BridgeStateSource

/// Type-erased, wire-encoding view of a `BridgeState`, built by generated
/// inbound adapters: `BridgeStateSource(impl.session) { encode($0) }`.
public final class BridgeStateSource {
    private let _attach: (@escaping (Any?) -> Void) -> BridgeStateSinkToken

    public init<Value>(_ state: BridgeState<Value>, encode: @escaping (Value) -> Any?) {
        _attach = { sink in state.attach { sink(encode($0)) } }
    }

    /// Attach a wire sink; it receives the current value synchronously, then
    /// every published change, until the token is cancelled.
    internal func attach(_ sink: @escaping (Any?) -> Void) -> BridgeStateSinkToken {
        _attach(sink)
    }
}
