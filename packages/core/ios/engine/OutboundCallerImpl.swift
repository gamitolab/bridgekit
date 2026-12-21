// OutboundCallerImpl.swift
// BridgeKit iOS engine — OutboundCaller implementation for native→JS calls.
//
// Per-call awaitDispatcher polls until jsCallbacks is non-nil (cooperative, no thread
// blocking). OnceContinuation guards completion/timeout races in invoke().

import Foundation

internal final class OutboundCallerImpl: OutboundCaller {

    private let contractId: String
    private let scope: Scope
    /// Strong: a consumer proxy may outlive a non-default runtime (B-08). No cycle,
    /// the Router does not reference its callers.
    private let router: Router
    private let readinessTimeoutMs: UInt64
    private let callTimeoutMs: UInt64

    private static var streamIdCounter: Int64 = 0
    private static let streamIdLock = NSLock()

    private static func nextStreamId() -> Int64 {
        streamIdLock.lock(); defer { streamIdLock.unlock() }
        streamIdCounter += 1
        return streamIdCounter
    }

    internal init(
        contractId: String,
        scope: Scope,
        router: Router,
        readinessTimeoutMs: UInt64 = 10_000,
        callTimeoutMs: UInt64 = 30_000
    ) {
        self.contractId = contractId
        self.scope = scope
        self.router = router
        self.readinessTimeoutMs = readinessTimeoutMs
        self.callTimeoutMs = callTimeoutMs
    }

    // MARK: - invoke (async)

    public func invoke(member: String, payload: [String: Any?]?) async throws -> Any? {
        let started = DispatchTime.now().uptimeNanoseconds
        do {
            let value = try await invokeUntraced(member: member, payload: payload)
            recordCall(member: member, code: "OK", started: started)
            return value
        } catch {
            recordCall(member: member, code: (error as? BridgeKitError)?.code ?? "PROVIDER_ERROR", started: started)
            throw error
        }
    }

    private func recordCall(member: String, code: String, started: UInt64) {
        router.counters.recordOutboundCall(failed: code != "OK")
        BridgeKitDiagnostics.recordCall(failed: code != "OK")
        BridgeKitDiagnostics.trace(
            op: "outboundInvoke", contractId: contractId, member: member, scope: scope.serialized(),
            code: code, durMs: Int64((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000),
            epoch: router.currentEpoch()
        )
    }

    private func invokeUntraced(member: String, payload: [String: Any?]?) async throws -> Any? {
        let callbacks = try await awaitDispatcher()
        let env = buildEnvelope(op: "invoke", member: member, payload: payload)
        let epoch = env["epoch"] as? Int64 ?? 0
        let reloaded = BridgeKitError(
            code: "BRIDGE_NOT_READY",
            message: "JS runtime reloaded while the call to '\(member)' on '\(contractId)' was in flight",
            contractId: contractId,
            member: member,
            scope: scope
        )
        let tracking = InFlightTracking()
        defer { if let id = tracking.id { router.untrackInFlight(id) } }

        let raw: [String: Any?]
        do {
            raw = try await sendInvoke(env: env, callbacks: callbacks, epoch: epoch, reloaded: reloaded, tracking: tracking)
        } catch let e as BridgeKitError where e.code == "TIMEOUT" {
            throw BridgeKitError(
                code: "TIMEOUT",
                message: "JS call to '\(member)' on '\(contractId)' timed out after \(callTimeoutMs)ms",
                contractId: contractId,
                member: member,
                scope: scope
            )
        }

        if raw["ok"] as? Bool == true { return raw["value"] }
        throw BridgeKitError.fromEnvelope(raw, contractId: contractId)
    }

    private func sendInvoke(
        env: [String: Any?],
        callbacks: JsDispatcherCallbacks,
        epoch: Int64,
        reloaded: BridgeKitError,
        tracking: InFlightTracking
    ) async throws -> [String: Any?] {
        let member = env["member"] as? String ?? ""
        return try await withBridgeTimeout(nanoseconds: callTimeoutMs * 1_000_000) {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<[String: Any?], Error>) in
                let once = OnceContinuation<[String: Any?]>(cont)
                // A JS reload fails the call now instead of at its timeout (B-19).
                guard let id = self.router.trackInFlight(epoch: epoch, fail: { once.resume(throwing: reloaded) }) else {
                    once.resume(throwing: reloaded)
                    return
                }
                tracking.id = id
                callbacks.onInvoke(env) { ok, err in
                    if let err = err {
                        once.resume(throwing: BridgeKitError(
                            code: "PROVIDER_ERROR",
                            message: bridgeKitErrorText(err),
                            contractId: self.contractId,
                            member: member,
                            scope: self.scope
                        ))
                    } else if let ok = ok {
                        once.resume(returning: ok)
                    } else {
                        once.resume(throwing: BridgeKitError(
                            code: "PROVIDER_ERROR",
                            message: "null result from JS",
                            contractId: self.contractId,
                            member: member,
                            scope: self.scope
                        ))
                    }
                }
            }
        }
    }

    // MARK: - invokeSync

    public func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? {
        throw BridgeKitError(
            code: "NOT_SUPPORTED",
            message: "invokeSync not supported for JS-provided contracts " +
                     "(contract: '\(contractId)', member: '\(member)').",
            contractId: contractId
        )
    }

    // MARK: - fire (fire-and-forget)

    public func fire(member: String, payload: [String: Any?]?) {
        Task {
            do {
                _ = try await invoke(member: member, payload: payload)
            } catch {
                // Nobody awaits a fire: count it so the failure is visible.
                self.router.recordFireFailure()
            }
        }
    }

    // MARK: - stream

    /// Open an AsyncThrowingStream for a JS-provided stream member.
    ///
    /// Router.jsStreamChannels holds the write-side continuation so emitFromJs/endFromJs
    /// can push values into it.
    public func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        // Bounded like Android's consumer channel: a slow native consumer drops the
        // oldest values (counted in BridgeKitDiagnostics), never an unbounded backlog.
        return AsyncThrowingStream<Any?, Error>(bufferingPolicy: .bufferingNewest(Router.STREAM_BUFFER_CAPACITY)) { continuation in
            Task {
                let callbacks: JsDispatcherCallbacks
                do {
                    callbacks = try await self.awaitDispatcher()
                } catch {
                    continuation.finish(throwing: error)
                    return
                }

                let streamId = "js_\(self.contractId)_\(member)_\(OutboundCallerImpl.nextStreamId())"
                let contractId = self.contractId

                // emitFromJs / endFromJs write straight into `continuation`, in the
                // order JS sends them: every value arrives before the terminal.
                let sink = JsStreamSink(
                    onValue: { value in
                        if case .dropped = continuation.yield(value) {
                            self.router.recordDrop()
                        }
                    },
                    onEnd: { end in
                        if end["ok"] as? Bool == true {
                            continuation.finish()
                        } else {
                            continuation.finish(throwing: BridgeKitError.fromEnvelope(end, contractId: contractId))
                        }
                    }
                )
                self.router.lock.lock()
                self.router.jsStreams[streamId] = sink
                self.router.lock.unlock()

                var openEnv = self.buildEnvelope(op: "streamOpen", member: member, payload: payload)
                openEnv["streamId"] = streamId
                callbacks.onStreamOpen(openEnv)

                continuation.onTermination = { _ in
                    self.router.lock.lock()
                    self.router.jsStreams.removeValue(forKey: streamId)
                    self.router.lock.unlock()
                    let closeEnv: [String: Any?] = ["streamId": streamId, "reason": "native-close"]
                    callbacks.onStreamClose(closeEnv)
                }
            }
        }
    }

    // MARK: - state

    public func state(member: String) -> AsyncStream<BridgeValue<Any?>> {
        return router.stateStore.stateStream(
            contractId: contractId, scope: scope, stateKey: member, initial: nil
        )
    }

    // MARK: - awaitDispatcher

    /// Poll for the JS dispatcher with readiness timeout.
    private func awaitDispatcher() async throws -> JsDispatcherCallbacks {
        if let immediate = router.getJsCallbacks() { return immediate }
        let deadline = DispatchTime.now().uptimeNanoseconds + readinessTimeoutMs * 1_000_000
        while true {
            if let cb = router.getJsCallbacks() { return cb }
            if DispatchTime.now().uptimeNanoseconds >= deadline {
                throw BridgeKitError(
                    code: "BRIDGE_NOT_READY",
                    message: "JS dispatcher not connected within \(readinessTimeoutMs)ms for contract '\(contractId)'",
                    contractId: contractId
                )
            }
            try? await Task.sleep(nanoseconds: 10_000_000)  // 10ms poll
        }
    }

    // MARK: - Envelope builder

    private func buildEnvelope(op: String, member: String, payload: [String: Any?]?) -> [String: Any?] {
        var env: [String: Any?] = [
            "op": op,
            "contractId": contractId,
            "member": member,
            "scope": Router.scopeToEnvMap(scope),
            "correlationId": "native_\(mach_absolute_time())",
            "epoch": router.currentEpoch()
        ]
        if let p = payload { env["payload"] = p }
        return env
    }
}

// MARK: - In-flight tracking

/// Holds the Router's in-flight id of one call so it is untracked however the call ends.
private final class InFlightTracking {
    private let lock = NSLock()
    private var _id: UInt64?
    var id: UInt64? {
        get { lock.lock(); defer { lock.unlock() }; return _id }
        set { lock.lock(); _id = newValue; lock.unlock() }
    }
}

// MARK: - withBridgeTimeout

/// Holds the two racing tasks so each can cancel the other once the race is
/// settled. Separate from the continuation so neither task has to capture the
/// other before it exists.
private final class BridgeTimeoutRace {
    private let lock = NSLock()
    private var work: Task<Void, Never>?
    private var timeout: Task<Void, Never>?

    func setWork(_ task: Task<Void, Never>) { lock.lock(); work = task; lock.unlock() }
    func setTimeout(_ task: Task<Void, Never>) { lock.lock(); timeout = task; lock.unlock() }

    func cancelWork() { lock.lock(); let t = work; lock.unlock(); t?.cancel() }
    func cancelTimeout() { lock.lock(); let t = timeout; lock.unlock(); t?.cancel() }
}

/// Run an async closure with a timeout.
///
/// Deliberately unstructured. The previous implementation raced the operation
/// against a sleeping child inside `withThrowingTaskGroup`, which could never
/// actually time out: `try await group.next()!` propagates the timeout child's
/// error, so the following `group.cancelAll()` never ran — and, more
/// fundamentally, a task group awaits its remaining children as it unwinds. A
/// bridge call parked on a continuation waiting for a JS reply that never comes
/// does not observe cancellation, so the group waited on it forever and the
/// caller hung instead of receiving TIMEOUT.
///
/// Racing two detached tasks through a single-resume continuation lets the
/// timeout resume the caller immediately. The abandoned operation is cancelled
/// best-effort: cancellation-aware work stops, and work that ignores
/// cancellation is simply no longer awaited.
internal func withBridgeTimeout<T>(
    nanoseconds: UInt64,
    operation: @escaping () async throws -> T
) async throws -> T {
    let race = BridgeTimeoutRace()

    return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
        let once = OnceContinuation(continuation)

        race.setWork(
            Task {
                do {
                    if once.resume(returning: try await operation()) { race.cancelTimeout() }
                } catch {
                    if once.resume(throwing: error) { race.cancelTimeout() }
                }
            }
        )

        race.setTimeout(
            Task {
                do {
                    try await Task.sleep(nanoseconds: nanoseconds)
                } catch {
                    return  // the operation won and cancelled this sleep
                }
                let timedOut = once.resume(
                    throwing: BridgeKitError(code: "TIMEOUT", message: "Call timed out", contractId: nil)
                )
                if timedOut { race.cancelWork() }
            }
        )
    }
}

// MARK: - BridgeKitError

/// Swift engine error type.
public struct BridgeKitError: Error, CustomStringConvertible {
    public let code: String
    public let message: String
    public let contractId: String?
    public let member: String?
    public let scope: Scope?

    public init(code: String, message: String, contractId: String? = nil, member: String? = nil, scope: Scope? = nil) {
        self.code = code
        self.message = message
        self.contractId = contractId
        self.member = member
        self.scope = scope
    }

    /// Same text as Android's BridgeKitException message:
    /// "<code>: <message> [contract=<id>, member=<m>, scope=<s>]".
    public var description: String {
        var text = "\(code): \(message)"
        if let contractId { text += " [contract=\(contractId)" }
        if let member { text += ", member=\(member)" }
        if let scope { text += ", scope=\(scope.serialized())" }
        if contractId != nil { text += "]" }
        return text
    }

    /// An error envelope as an error. A missing code is PROVIDER_ERROR, as on Android.
    static func fromEnvelope(_ env: [String: Any?], contractId: String? = nil) -> BridgeKitError {
        BridgeKitError(
            code: env["code"] as? String ?? "PROVIDER_ERROR",
            message: env["message"] as? String ?? "Unknown bridgekit error",
            contractId: env["contractId"] as? String ?? contractId,
            member: env["member"] as? String,
            scope: (env["scope"] as? [String: Any?]).map(Scope.from(envelopeMap:))
        )
    }
}

/// The text of an error for an envelope message: its errorDescription if it is a
/// LocalizedError, otherwise its description. Never Foundation's generic
/// "The operation couldn't be completed" (what localizedDescription returns for a
/// plain Swift error). Matches Android using the exception's message.
internal func bridgeKitErrorText(_ error: Error) -> String {
    if let localized = error as? LocalizedError, let text = localized.errorDescription {
        return text
    }
    // A genuine Foundation/Objective-C error carries its text in localizedDescription.
    if type(of: error) is NSError.Type {
        return (error as NSError).localizedDescription
    }
    // A Swift error: its description (CustomStringConvertible) or its value.
    return String(describing: error)
}
