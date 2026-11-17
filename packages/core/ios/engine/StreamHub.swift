// StreamHub.swift
// BridgeKit iOS engine — multiplexes one provider AsyncStream across N consumers.

import Foundation

// MARK: - Hub sentinels

/// Sentinel: upstream completed normally.
internal final class HubTerminalOK {}
internal let HUB_TERMINAL_OK = HubTerminalOK()

/// Upstream completed with an error.
internal struct HubTerminalError {
    let message: String
}

/// Union type for a hub terminal signal.
internal enum HubTerminal {
    case ok
    /// Provider failure: PROVIDER_ERROR with this message.
    case error(String)
    /// Any other error code (e.g. METHOD_NOT_FOUND for an unknown stream member).
    case failure(code: String, message: String)
}

// MARK: - StreamHub

// Lifecycle invariants (mirrors Android StreamHub.kt):
//
//   1. A hub entry is closed exactly once, under the engine lock, by whoever gets
//      there first: the upstream terminating, the last consumer leaving, or
//      cancelAll. A closed entry is never revived; a later attach for the same key
//      gets a fresh entry and a fresh provider invocation.
//   2. Every upstream task and consumer task holds its own entry by identity and
//      never looks it up by key, so a stale task can never touch a newer entry
//      registered under the same key.
//   3. A cancelled `for try await` over an AsyncThrowingStream returns normally, so
//      the upstream task checks `closed` before delivering a terminal: an entry
//      closed by its consumers or by cancelAll emits nothing.

internal final class StreamHub {

    private struct HubKey: Hashable {
        /// The binding serving the stream: a replacement binding never joins the
        /// entry of the binding it replaced.
        let bindingUid: UInt64
        let contractId: String
        let member: String
        let scopeKey: String
        let paramsHash: Int64
    }

    /// Keeps one consumer task suspended until its consumer is detached or receives
    /// its terminal. Has its own lock: the consumer task must not touch the borrowed
    /// engine lock just to wait, since that lock dies with its Router (audit B-08).
    private final class ConsumerLife {
        private let lock = NSLock()
        private var released = false
        private var continuation: CheckedContinuation<Void, Never>?

        /// Suspend until `release`; resumes at once if already released.
        func park(_ continuation: CheckedContinuation<Void, Never>) {
            lock.lock()
            if released {
                lock.unlock()
                continuation.resume()
                return
            }
            self.continuation = continuation
            lock.unlock()
        }

        /// Let the consumer task finish. Idempotent.
        func release() {
            lock.lock()
            released = true
            let c = continuation
            continuation = nil
            lock.unlock()
            c?.resume()
        }
    }

    /// State for one upstream. All fields are guarded by the engine lock.
    private final class HubEntry {
        let key: HubKey

        /// Per-consumer callbacks keyed by UUID.
        /// onNext receives the raw value (Any?); terminal delivery is separate.
        var consumers: [UUID: (Any?) -> Void] = [:]
        var onEndCallbacks: [UUID: ([String: Any?]) -> Void] = [:]
        var lives: [UUID: ConsumerLife] = [:]

        var upstreamTask: Task<Void, Never>? = nil

        /// Set once, never cleared. A closed entry is no longer in `hubs`.
        var closed = false

        var replayLatest: Any?? = nil  // nil = no replay; .some(nil) = last was nil
        var hasReplay: Bool = false

        init(key: HubKey) { self.key = key }
    }

    // All hub state is guarded by the engine NSRecursiveLock passed at init.
    private var hubs: [HubKey: HubEntry] = [:]

    /// The engine lock for all mutations (lock hierarchy: engineLock → streamHub state).
    /// Held strongly: upstream and consumer tasks can outlive their Router (B-08).
    /// Upstream Tasks fan out OUTSIDE the lock.
    private let lock: NSRecursiveLock

    /// Called once per value a full stream buffer dropped (the Router's counters).
    private let onDrop: () -> Void

    internal init(lock: NSRecursiveLock, onDrop: @escaping () -> Void = {}) {
        self.lock = lock
        self.onDrop = onDrop
    }

    // MARK: - attach

    /// Attach a consumer to the shared stream for (contractId, member, scope, paramsHash).
    ///
    /// Returns a `Task<Void, Never>` that the caller stores in streamPumpJobs. Cancelling
    /// it detaches this consumer from the hub and releases the upstream when the last
    /// consumer leaves.
    ///
    /// Called UNDER the engine lock (Router holds the lock during openStream).
    @discardableResult
    internal func attach(
        bindingUid: UInt64 = 0,
        contractId: String,
        member: String,
        scope: Scope,
        paramsHash: Int64,
        openStream: @escaping () -> AsyncThrowingStream<Any?, Error>,
        openOnMain: Bool = false,
        latestOnly: Bool = false,
        sticky: Bool = false,
        onNext: @escaping ([String: Any?]) -> Void,
        onEnd: @escaping ([String: Any?]) -> Void
    ) -> Task<Void, Never> {
        let key = HubKey(
            bindingUid: bindingUid,
            contractId: contractId,
            member: member,
            scopeKey: scope.serialized(),
            paramsHash: paramsHash
        )
        let consumerID = UUID()

        // A closed entry is replaced, never joined.
        let entry: HubEntry
        if let existing = hubs[key], !existing.closed {
            entry = existing
        } else {
            let newEntry = HubEntry(key: key)
            hubs[key] = newEntry
            entry = newEntry
        }

        // Register consumer before starting upstream to avoid missing early emissions.
        // Called OUTSIDE the engine lock by the upstream Task. The replay value is
        // stored under the lock by consumersForValue before fan-out, never here.
        entry.consumers[consumerID] = { value in
            onNext(["v": value])
        }
        entry.onEndCallbacks[consumerID] = onEnd
        let life = ConsumerLife()
        entry.lives[consumerID] = life

        // replay=1: deliver last known value to late subscriber.
        if (latestOnly || sticky) && entry.hasReplay {
            if let replayVal = entry.replayLatest {
                onNext(["v": replayVal])
            } else {
                onNext(["v": Optional<Any>.none as Any?])
            }
        }

        // Start the upstream exactly once per entry (for the first attaching consumer).
        if entry.upstreamTask == nil {
            let replay = latestOnly || sticky
            entry.upstreamTask = Task {
                await self.runUpstream(
                    entry,
                    openStream: openStream,
                    openOnMain: openOnMain,
                    replay: replay,
                    contractId: contractId,
                    member: member,
                    scope: scope
                )
            }
        }

        // Return a Task that represents this consumer's lifetime. Cancelling it
        // detaches the consumer; it also finishes on its own once the consumer has
        // received its terminal.
        let consumerTask = Task<Void, Never> {
            await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    life.park(continuation)
                }
            } onCancel: {
                self.removeConsumer(consumerID, from: entry)
                life.release()
            }
        }

        return consumerTask
    }

    // MARK: - cancelAll

    /// Cancel all active hub entries — called on epoch swap.
    internal func cancelAll() {
        lock.lock()
        let entries = Array(hubs.values)
        for entry in entries {
            entry.closed = true
        }
        hubs.removeAll()
        lock.unlock()
        for entry in entries {
            entry.upstreamTask?.cancel()
        }
    }

    // MARK: - Entry lifecycle

    /// Runs one provider stream for `entry`. Never looks the entry up by key.
    private func runUpstream(
        _ entry: HubEntry,
        openStream: () -> AsyncThrowingStream<Any?, Error>,
        openOnMain: Bool,
        replay: Bool,
        contractId: String,
        member: String,
        scope: Scope
    ) async {
        do {
            // `.main` bindings: the provider's stream factory runs on the main thread.
            let provider = openOnMain
                ? try await bridgeKitRunOnMain(openStream)
                : openStream()
            for try await value in Self.bounded(provider, onDrop: onDrop) {
                // Snapshot under the lock, fan out OUTSIDE it.
                guard let snapshot = consumersForValue(value, of: entry, replay: replay) else {
                    return  // closed by its consumers or cancelAll: nothing to deliver
                }
                for cb in snapshot {
                    cb(value)
                }
            }
            finish(entry, .ok, contractId: contractId, member: member, scope: scope)
        } catch is CancellationError {
            // Cooperative cancel — no terminal emitted. Whoever cancelled closed the entry.
        } catch let e as BridgeKitDecodeError {
            // Same code and text as invoke/invokeSync, and as Android's stream terminal.
            finish(
                entry,
                .failure(code: "VALIDATION_FAILED", message: "Decode failed for '\(member)' on '\(contractId)': \(e.description)"),
                contractId: contractId, member: member, scope: scope
            )
        } catch let e as BridgeUnknownMemberError {
            finish(
                entry,
                .failure(code: "METHOD_NOT_FOUND", message: "Unknown member '\(member)' on '\(contractId)': \(e.description)"),
                contractId: contractId, member: member, scope: scope
            )
        } catch {
            finish(entry, .error(bridgeKitErrorText(error)), contractId: contractId, member: member, scope: scope)
        }
    }

    /// The provider stream behind a buffer of `Router.STREAM_BUFFER_CAPACITY` values:
    /// a slow fan-out drops the oldest values (counted in BridgeKitDiagnostics)
    /// instead of the provider's stream growing without bound. Same policy as
    /// Android's hub (buffer 64, DROP_OLDEST). Errors and the end pass through;
    /// cancelling the consumer of the buffer cancels the provider stream.
    private static func bounded(
        _ provider: AsyncThrowingStream<Any?, Error>,
        onDrop: @escaping () -> Void
    ) -> AsyncThrowingStream<Any?, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(Router.STREAM_BUFFER_CAPACITY)) { continuation in
            let pump = Task {
                do {
                    for try await value in provider {
                        if case .dropped = continuation.yield(value) {
                            onDrop()
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in pump.cancel() }
        }
    }

    /// Consumers to fan `value` out to, or nil if the entry is already closed.
    private func consumersForValue(_ value: Any?, of entry: HubEntry, replay: Bool) -> [(Any?) -> Void]? {
        lock.lock()
        defer { lock.unlock() }
        guard !entry.closed else { return nil }
        if replay {
            entry.replayLatest = .some(value)
            entry.hasReplay = true
        }
        return Array(entry.consumers.values)
    }

    /// Close `entry` because its upstream terminated and deliver the terminal to every
    /// consumer still attached. No-op if the entry was already closed.
    private func finish(_ entry: HubEntry, _ terminal: HubTerminal, contractId: String, member: String, scope: Scope) {
        lock.lock()
        guard !entry.closed else {
            lock.unlock()
            return
        }
        entry.closed = true
        if hubs[entry.key] === entry {
            hubs.removeValue(forKey: entry.key)
        }
        let endCallbacks = Array(entry.onEndCallbacks.values)
        let lives = Array(entry.lives.values)
        entry.consumers.removeAll()
        entry.onEndCallbacks.removeAll()
        entry.lives.removeAll()
        lock.unlock()

        let env = Self.terminalEnv(terminal, contractId: contractId, member: member, scope: scope)
        for cb in endCallbacks {
            cb(env)
        }
        for life in lives {
            life.release()
        }
    }

    /// Detach one consumer. The last consumer leaving closes the entry and cancels
    /// the upstream.
    private func removeConsumer(_ consumerID: UUID, from entry: HubEntry) {
        lock.lock()
        entry.consumers.removeValue(forKey: consumerID)
        entry.onEndCallbacks.removeValue(forKey: consumerID)
        entry.lives.removeValue(forKey: consumerID)
        var upstream: Task<Void, Never>? = nil
        if !entry.closed && entry.consumers.isEmpty {
            entry.closed = true
            if hubs[entry.key] === entry {
                hubs.removeValue(forKey: entry.key)
            }
            upstream = entry.upstreamTask
        }
        lock.unlock()
        upstream?.cancel()
    }

    // MARK: - Helpers

    private static func terminalEnv(
        _ terminal: HubTerminal,
        contractId: String,
        member: String,
        scope: Scope
    ) -> [String: Any?] {
        switch terminal {
        case .ok:
            return ["ok": true, "value": nil]
        case .error(let msg):
            return terminalEnv(.failure(code: "PROVIDER_ERROR", message: msg), contractId: contractId, member: member, scope: scope)
        case .failure(let code, let msg):
            return [
                "ok": false,
                "code": code,
                "message": msg,
                "contractId": contractId,
                "member": member,
                "scope": Router.scopeToEnvMap(scope)
            ]
        }
    }
}

// MARK: - AsyncStream.map extension

// `AsyncStream.map` is not in the Swift stdlib. Placed here so the engine and
// generated code can use it without importing NitroModules.
extension AsyncStream {
    /// Returns a new AsyncStream whose elements are the results of applying the
    /// given transform to each element of this stream.
    public func map<T>(_ transform: @escaping (Element) async -> T) -> AsyncStream<T> {
        var iterator = makeAsyncIterator()
        return AsyncStream<T> { continuation in
            Task {
                while let element = await iterator.next() {
                    let transformed = await transform(element)
                    continuation.yield(transformed)
                }
                continuation.finish()
            }
        }
    }
}

extension AsyncThrowingStream {
    /// Returns a new AsyncThrowingStream whose elements are the results of applying
    /// the given transform to each element of this stream.
    public func map<T>(_ transform: @escaping (Element) async throws -> T) -> AsyncThrowingStream<T, Error> {
        var iterator = makeAsyncIterator()
        return AsyncThrowingStream<T, Error> { continuation in
            Task {
                do {
                    while let element = try await iterator.next() {
                        let transformed = try await transform(element)
                        continuation.yield(transformed)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
        }
    }
}
