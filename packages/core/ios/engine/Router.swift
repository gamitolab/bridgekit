// Router.swift
// BridgeKit iOS engine — routing engine implementing BridgeKitNativeDelegate.
//
// CONCURRENCY MODEL: ONE shared NSRecursiveLock runs all sync-returning paths.
// Async Tasks only for: invoke, stream pumps, OutboundCaller calls, grace timer.
// Do NOT make Router an actor — it deadlocks sync specs on the JS thread.

import Foundation

// MARK: - JsDispatcherCallbacks

/// Callbacks that the dispatcher passes back to JS.
final class JsDispatcherCallbacks {
    let onInvoke: (
        _ env: [String: Any?],
        _ completion: @escaping (_ ok: [String: Any?]?, _ err: Error?) -> Void
    ) -> Void

    let onStreamOpen:  (_ env: [String: Any?]) -> Void
    let onStreamClose: (_ env: [String: Any?]) -> Void
    let onStateWrite:  (_ env: [String: Any?]) -> Void

    init(
        onInvoke: @escaping (
            _ env: [String: Any?],
            _ completion: @escaping (_ ok: [String: Any?]?, _ err: Error?) -> Void
        ) -> Void,
        onStreamOpen:  @escaping (_ env: [String: Any?]) -> Void,
        onStreamClose: @escaping (_ env: [String: Any?]) -> Void,
        onStateWrite:  @escaping (_ env: [String: Any?]) -> Void
    ) {
        self.onInvoke     = onInvoke
        self.onStreamOpen  = onStreamOpen
        self.onStreamClose = onStreamClose
        self.onStateWrite  = onStateWrite
    }
}

// MARK: - JS stream sink

/// Receiving end of one JS→native stream. Values and the end are written straight
/// into the native consumer's stream in the order JS sends them (B-14: there used
/// to be two independent pumps, so values emitted just before the end were lost).
internal final class JsStreamSink {
    let onValue: (Any?) -> Void
    let onEnd: ([String: Any?]) -> Void
    init(onValue: @escaping (Any?) -> Void, onEnd: @escaping ([String: Any?]) -> Void) {
        self.onValue = onValue
        self.onEnd = onEnd
    }
}

// MARK: - Router

internal final class Router {

    /// Values a stream buffers for a slow consumer before dropping the oldest,
    /// in each direction. Same as Android's Router.STREAM_BUFFER_CAPACITY.
    internal static let STREAM_BUFFER_CAPACITY = 64

    // MARK: Engine lock

    /// All sync paths run fully inside this lock. Never hold it across an `await`.
    internal let lock = NSRecursiveLock()

    // MARK: Configuration

    internal let readinessTimeoutMs: UInt64
    internal let callTimeoutMs: UInt64
    internal let strictHashCheck: Bool

    // MARK: Binding registry

    // (contractId, scopeKey) → BindingEntry — guarded by lock.
    private var bindings: [String: BindingEntry] = [:]

    private func bindingKey(contractId: String, scope: Scope) -> String {
        "\(contractId)|\(scope.serialized())"
    }

    // MARK: Epoch

    // Incremented only inside connectDispatcher (under lock).
    private var epochCounter: Int64 = 0
    private var readinessSeq: Int64 = 0
    internal func currentEpoch() -> Int64 {
        lock.lock(); defer { lock.unlock() }
        return epochCounter
    }

    // MARK: JS dispatcher

    // All reads under lock; written in connectDispatcher under lock.
    private var jsCallbacks: JsDispatcherCallbacks? = nil

    internal func getJsCallbacks() -> JsDispatcherCallbacks? {
        lock.lock(); defer { lock.unlock() }
        return jsCallbacks
    }

    // MARK: JS-consume stream tracking

    // streamId → sink of an open JS→native stream. Guarded by lock.
    internal var jsStreams: [String: JsStreamSink] = [:]

    // MARK: Native→JS stream pump tracking

    /// One open native→JS stream.
    private struct StreamPump {
        let epoch: Int64
        let task: Task<Void, Never>
        let gate: StreamEndGate
        /// The serving binding, to forget the stream there when it ends (B-20).
        weak var binding: BindingEntry?
    }

    // streamId → pump. Guarded by lock.
    private var streamPumpJobs: [String: StreamPump] = [:]

    // MARK: In-flight native→JS calls

    // id → (epoch the call was sent to, fail it). Guarded by lock. The epoch swap
    // fails every call sent to an older JS runtime (B-19).
    private var inFlightCalls: [UInt64: (epoch: Int64, fail: () -> Void)] = [:]
    private var nextInFlightId: UInt64 = 0

    // MARK: Counters

    /// This Router's counters, printed by dump() (Android EngineCounters parity).
    internal let counters: EngineCounters

    private static func dropRecorder(_ counters: EngineCounters) -> () -> Void {
        { counters.recordDrop(); BridgeKitDiagnostics.recordDrop() }
    }

    /// A stream buffer dropped one value (either direction).
    internal func recordDrop() {
        counters.recordDrop()
        BridgeKitDiagnostics.recordDrop()
    }

    /// A native->JS fire failed.
    internal func recordFireFailure() {
        counters.recordFireFailure()
        BridgeKitDiagnostics.recordFireFail()
    }

    // MARK: StreamHub

    private var streamHub: StreamHub

    // MARK: JS-provided contract set (guarded by lock)

    private var jsProvidedContracts: Set<String> = []
    private var finalClosedBindings: Set<String> = []

    private func providedKey(contractId: String, scope: Scope) -> String {
        bindingKey(contractId: contractId, scope: scope)
    }

    // MARK: StateStore

    internal let stateStore: StateStore

    // MARK: ParkBuffer

    private let parkBuffer: ParkBuffer

    /// Test-only: called on the main actor right before a `.main` binding's
    /// `adapter.invoke`, to prove where async methods are started.
    @MainActor internal static var mainActorEntryHookForTesting: (() -> Void)?

    // MARK: JS connection listeners

    // Own lock, never the engine lock: listeners are added and removed from any
    // thread, and delivery must not depend on the engine being free.
    private let connectionListenerLock = NSLock()
    private var connectionListeners: [Int: (Int64) -> Void] = [:]
    private var nextConnectionListenerId = 0

    /// Serial queue every connection listener runs on, in epoch order. A slow or
    /// blocking listener delays later listeners, never connectDispatcher.
    internal let connectionListenerQueue = DispatchQueue(label: "bridgekit.js-connection-listeners")

    // MARK: - Init

    internal init(
        readinessTimeoutMs: UInt64 = 5_000,
        callTimeoutMs: UInt64 = 30_000,
        strictHashCheck: Bool = false
    ) {
        self.readinessTimeoutMs = readinessTimeoutMs
        self.callTimeoutMs = callTimeoutMs
        self.strictHashCheck = strictHashCheck
        self.stateStore = StateStore(lock: lock)
        self.parkBuffer = ParkBuffer()
        let counters = EngineCounters()
        self.counters = counters
        self.streamHub = StreamHub(lock: lock, onDrop: Router.dropRecorder(counters))
    }

    // MARK: - BridgeKitNativeDelegate

    // MARK: invoke (async)

    /// Async invoke. Calls `complete` exactly once.
    ///
    /// Epoch guard: reject stale ops before side-effects. epochEnv == 0 is the
    /// pre-connection sentinel and is never rejected.
    func invoke(env: [String: Any?], complete: @escaping ([String: Any?]) -> Void) {
        guard let contractId = env["contractId"] as? String else {
            return complete(Self.errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId"))
        }
        guard let member = env["member"] as? String else {
            return complete(Self.errEnv("METHOD_NOT_FOUND", "Missing member"))
        }
        let scope = parseScopeEnv(env)
        let epochEnv = (env["epoch"] as? NSNumber)?.int64Value ?? 0
        let payload = extractPayload(env)

        let currentEpoch: Int64
        lock.lock()
        currentEpoch = epochCounter
        lock.unlock()

        let started = DispatchTime.now().uptimeNanoseconds
        let complete: ([String: Any?]) -> Void = { result in
            self.recordCall(op: "invoke", result: result, contractId: contractId, member: member,
                            scope: scope, started: started, epoch: currentEpoch)
            complete(result)
        }

        Task {
            // Epoch guard.
            if epochEnv != 0 && epochEnv < currentEpoch {
                complete(Self.errEnv(
                    "BRIDGE_NOT_READY",
                    "Stale epoch: request epoch=\(epochEnv) current=\(currentEpoch)",
                    contractId, member, scope
                ))
                return
            }
            let result = await self.invokeWithReadiness(
                contractId: contractId, scope: scope, member: member,
                payload: payload, epochEnv: epochEnv, currentEpoch: currentEpoch, env: env
            )
            complete(result)
        }
    }

    // MARK: invokeSync

    func invokeSync(env: [String: Any?]) -> [String: Any?] {
        let started = DispatchTime.now().uptimeNanoseconds
        let result = invokeSyncUntraced(env: env)
        recordCall(
            op: "invokeSync", result: result,
            contractId: env["contractId"] as? String ?? "", member: env["member"] as? String ?? "",
            scope: parseScopeEnv(env), started: started, epoch: currentEpoch()
        )
        return result
    }

    /// Count one handled call (this Router and BridgeKitDiagnostics) and trace it.
    private func recordCall(
        op: String, result: [String: Any?], contractId: String, member: String,
        scope: Scope, started: UInt64, epoch: Int64
    ) {
        let failed = result["ok"] as? Bool != true
        counters.recordCall(result: result)
        BridgeKitDiagnostics.recordCall(failed: failed)
        let durMs = Int64((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
        BridgeKitDiagnostics.trace(
            op: op, contractId: contractId, member: member, scope: scope.serialized(),
            code: failed ? (result["code"] as? String ?? "PROVIDER_ERROR") : "OK",
            durMs: durMs, epoch: epoch
        )
    }

    private func invokeSyncUntraced(env: [String: Any?]) -> [String: Any?] {
        guard let contractId = env["contractId"] as? String else {
            return Self.errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId")
        }
        guard let member = env["member"] as? String else {
            return Self.errEnv("METHOD_NOT_FOUND", "Missing member")
        }
        let scope = parseScopeEnv(env)
        let payload = extractPayload(env)

        // Resolve under the lock, then release it before the provider runs.
        //
        // This used to be `lock.lock(); defer { lock.unlock() }` around the whole
        // function, so the global engine lock was still held while the adapter
        // executed arbitrary provider code. A slow or blocking sync provider
        // froze the entire Router — no other invoke, stream open, state
        // operation or binding change could proceed on any thread. Android takes
        // no lock here at all, and invokeWithReadiness already follows exactly
        // this resolve-then-release discipline; invokeSync was the outlier.
        lock.lock()
        let resolved = resolveBinding(contractId: contractId, scope: scope)
        lock.unlock()

        guard let binding = resolved else {
            return Self.errEnv(
                "CONTRACT_NOT_PROVIDED",
                "Contract '\(contractId)' not provided in scope \(scope.serialized())",
                contractId, member, scope
            )
        }

        if let hashErr = checkContractHash(contractId: contractId, member: member, scope: scope, binding: binding, env: env) {
            return hashErr
        }

        do {
            let result = try binding.adapter.invokeSync(member: member, payload: payload)
            return Self.okEnv(result)
        } catch let e as BridgeKitDecodeError {
            return Self.errEnv("VALIDATION_FAILED", "Decode failed for '\(member)' on '\(contractId)': \(e.description)", contractId, member, scope)
        } catch let e as BridgeKitError where e.code == "METHOD_NOT_FOUND" {
            return Self.errEnv("METHOD_NOT_FOUND", "No sync method '\(member)' in contract '\(contractId)': \(e.message)", contractId, member, scope)
        } catch let e as BridgeUnknownMemberError {
            // Same tail as Android's generated sync sentinel: "Unknown sync member: <m>".
            return Self.errEnv("METHOD_NOT_FOUND", "No sync method '\(member)' in contract '\(contractId)': Unknown sync member: \(e.member)", contractId, member, scope)
        } catch {
            return Self.errEnv("PROVIDER_ERROR", "Sync call failed: \(type(of: error)): \(bridgeKitErrorText(error))", contractId, member, scope)
        }
    }

    // MARK: connectDispatcher

    /// Register the JS dispatcher for a new runtime epoch.
    /// Returns { epoch: Number, snapshot: [...] }.
    ///
    /// Epoch increment and stream channel teardown are atomic (both under lock).
    func connectDispatcher(
        epochInfo: [String: Any?],
        callbacks: JsDispatcherCallbacks
    ) -> [String: Any?] {
        let snapshot: [[String: Any?]]
        let nativeProvided: [[String: Any?]]

        lock.lock()

        epochCounter += 1
        let newEpoch = epochCounter

        // Collect stale IDs first, then cancel (avoid mutating while iterating).
        let staleStreamIds = streamPumpJobs.compactMap { sid, pump -> String? in
            pump.epoch < newEpoch ? sid : nil
        }
        for sid in staleStreamIds {
            if let pump = streamPumpJobs.removeValue(forKey: sid) {
                // The JS runtime that opened it is gone: end silently.
                _ = pump.gate.claim()
                pump.binding?.removeStreamJob(sid)
                pump.task.cancel()
            }
        }

        // Cancel and recreate StreamHub.
        streamHub.cancelAll()
        streamHub = StreamHub(lock: lock, onDrop: Router.dropRecorder(counters))

        // Take all JS→native streams (atomic with the epoch increment); they are
        // ended outside the lock below.
        let staleJsStreams = Array(jsStreams.values)
        jsStreams.removeAll()

        // Native→JS calls sent to the old runtime will never be answered.
        let staleCalls = inFlightCalls.filter { $0.value.epoch < newEpoch }
        for id in staleCalls.keys { inFlightCalls.removeValue(forKey: id) }

        // JS invokes parked by the old runtime fail now; a native awaitProvided
        // stays parked until JS provides or its own timeout (B-15).
        parkBuffer.failEpochBoundWaiters()

        let goneSnapshots = stateStore.markJsContractsUnprovided(Set(jsProvidedContracts.map { contractId(fromProvidedKey: $0) }))
        jsProvidedContracts.removeAll()
        stateStore.clearObserversForEpoch(newEpoch - 1)
        jsCallbacks = callbacks

        snapshot = buildNativeStateSnapshotLocked()
        nativeProvided = buildNativeProvidedLocked()

        lock.unlock()

        // Notify observers OUTSIDE lock.
        stateStore.notifyGoneSnapshots(goneSnapshots)
        for sink in staleJsStreams {
            sink.onEnd(["ok": false, "code": "BRIDGE_NOT_READY", "message": "Epoch swap: prior stream invalidated"])
        }
        for call in staleCalls.values { call.fail() }

        notifyConnectionListeners(epoch: newEpoch)

        return [
            "epoch": newEpoch,
            "snapshot": snapshot,
            "nativeProvided": nativeProvided
        ]
    }

    // MARK: In-flight native→JS calls

    /// Track a native→JS call sent to the JS runtime of `epoch`. Returns nil if that
    /// runtime is already gone (the caller fails the call itself); otherwise `fail`
    /// runs once if the runtime reloads before `untrackInFlight`.
    internal func trackInFlight(epoch: Int64, fail: @escaping () -> Void) -> UInt64? {
        lock.lock(); defer { lock.unlock() }
        if epoch < epochCounter { return nil }
        nextInFlightId += 1
        inFlightCalls[nextInFlightId] = (epoch, fail)
        return nextInFlightId
    }

    internal func untrackInFlight(_ id: UInt64) {
        lock.lock()
        inFlightCalls.removeValue(forKey: id)
        lock.unlock()
    }

    // MARK: JS connection listeners

    /// Register a listener; returns its id for `removeConnectionListener`.
    internal func addConnectionListener(_ listener: @escaping (Int64) -> Void) -> Int {
        connectionListenerLock.lock(); defer { connectionListenerLock.unlock() }
        let id = nextConnectionListenerId
        nextConnectionListenerId += 1
        connectionListeners[id] = listener
        return id
    }

    internal func removeConnectionListener(_ id: Int) {
        connectionListenerLock.lock()
        connectionListeners.removeValue(forKey: id)
        connectionListenerLock.unlock()
    }

    internal func hasConnectionListener(_ id: Int) -> Bool {
        connectionListenerLock.lock(); defer { connectionListenerLock.unlock() }
        return connectionListeners[id] != nil
    }

    /// Called at the end of connectDispatcher, outside the engine lock. The set of
    /// listeners is taken now (not retroactive: one added later is not called for
    /// this epoch); each is re-checked at delivery so a closed one is skipped.
    private func notifyConnectionListeners(epoch: Int64) {
        connectionListenerLock.lock()
        let ids = connectionListeners.keys.sorted()
        connectionListenerLock.unlock()
        guard !ids.isEmpty else { return }
        connectionListenerQueue.async { [weak self] in
            for id in ids {
                guard let self else { return }
                self.connectionListenerLock.lock()
                let listener = self.connectionListeners[id]
                self.connectionListenerLock.unlock()
                listener?(epoch)
            }
        }
    }

    // MARK: openStream

    /// Open a native→JS stream. Returns the stream id.
    func openStream(
        env: [String: Any?],
        onNext: @escaping ([String: Any?]) -> Void,
        onEnd: @escaping ([String: Any?]) -> Void
    ) -> String {
        guard let contractId = env["contractId"] as? String else {
            onEnd(Self.errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId"))
            return ""
        }
        guard let member = env["member"] as? String else {
            onEnd(Self.errEnv("METHOD_NOT_FOUND", "Missing member"))
            return ""
        }
        let scope = parseScopeEnv(env)
        let payload = extractPayload(env)

        lock.lock()
        let currentEpochAtOpen = epochCounter
        let streamEpoch = (env["epoch"] as? NSNumber)?.int64Value ?? currentEpochAtOpen

        // Epoch guard.
        if streamEpoch != 0 && streamEpoch < currentEpochAtOpen {
            lock.unlock()
            onEnd(Self.errEnv(
                "BRIDGE_NOT_READY",
                "Stale epoch: request epoch=\(streamEpoch) current=\(currentEpochAtOpen)",
                contractId, member, scope
            ))
            return ""
        }

        guard let binding = resolveBinding(contractId: contractId, scope: scope) else {
            lock.unlock()
            onEnd(Self.errEnv("CONTRACT_NOT_PROVIDED", "Contract '\(contractId)' not provided", contractId, member, scope))
            return ""
        }

        if let hashErr = checkContractHash(contractId: contractId, member: member, scope: scope, binding: binding, env: env) {
            lock.unlock()
            onEnd(hashErr)
            return ""
        }

        let pHash = paramsHash(payload)
        let streamId = "\(contractId)_\(member)_\(pHash)_\(mach_absolute_time())"

        let adapter = binding.adapter

        // The JS side already puts these on the open envelope for `latestOnly` /
        // `sticky` stream descriptors, and StreamHub already implements the
        // replay they ask for. The Router simply never read them, so the flag
        // was declarable in a contract and silently inert end to end.
        let latestOnly = env["latestOnly"] as? Bool ?? false
        let sticky = env["sticky"] as? Bool ?? false

        // Exactly one terminal per stream, whichever comes first: the upstream
        // terminal, the binding closing, or a silent end (closeStream, epoch swap).
        let gate = StreamEndGate()
        let deliverEnd: ([String: Any?]) -> Void = { [weak self, weak binding] endEnv in
            guard gate.claim() else { return }
            self?.lock.lock()
            self?.streamPumpJobs.removeValue(forKey: streamId)
            binding?.removeStreamJob(streamId)
            self?.lock.unlock()
            onEnd(endEnv)
        }

        let consumerTask = streamHub.attach(
            bindingUid: binding.uid,
            contractId: contractId,
            member: member,
            scope: scope,
            paramsHash: pHash,
            openStream: { adapter.openStream(member: member, payload: payload) },
            openOnMain: binding.dispatch == .main,
            latestOnly: latestOnly,
            sticky: sticky,
            onNext: onNext,
            onEnd: deliverEnd
        )

        streamPumpJobs[streamId] = StreamPump(epoch: streamEpoch, task: consumerTask, gate: gate, binding: binding)

        // Closing the binding ends the stream with CONTRACT_NOT_PROVIDED, so JS
        // onEnd fires instead of the stream hanging.
        let notProvided = Self.errEnv(
            "CONTRACT_NOT_PROVIDED",
            "Contract '\(contractId)' not provided: binding closed",
            contractId, member, scope
        )
        let streamJob = BindingEntry.StreamJob {
            deliverEnd(notProvided)
            consumerTask.cancel()
        }

        // registerStreamJob rechecks isLive after insert; if the binding died in the
        // window between the check above and here, the stream is ended right away.
        let bindingAlive = binding.registerStreamJob(streamId, job: streamJob)

        lock.unlock()
        if !bindingAlive { streamJob.terminate() }
        return streamId
    }

    // MARK: closeStream

    func closeStream(streamId: String) {
        lock.lock()
        let pump = streamPumpJobs.removeValue(forKey: streamId)
        pump?.binding?.removeStreamJob(streamId)
        lock.unlock()
        // Consumer-initiated: no terminal, and a later binding close must not send one.
        _ = pump?.gate.claim()
        pump?.task.cancel()
    }

    // MARK: emitFromJs

    func emitFromJs(streamId: String, value: [String: Any?]) {
        lock.lock()
        let sink = jsStreams[streamId]
        lock.unlock()
        // Non-blocking yield into the consumer's stream; no-op once it ended.
        sink?.onValue(value["v"] ?? nil)
    }

    // MARK: endFromJs

    func endFromJs(streamId: String, end: [String: Any?]) {
        lock.lock()
        let sink = jsStreams.removeValue(forKey: streamId)
        lock.unlock()
        sink?.onEnd(end)
    }

    // MARK: stateRead

    func stateRead(env: [String: Any?]) -> [String: Any?] {
        lock.lock()
        defer { lock.unlock() }
        guard let contractId = env["contractId"] as? String else {
            return Self.errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId")
        }
        guard let stateKey = env["member"] as? String else {
            return Self.errEnv("VALIDATION_FAILED", "Missing member/stateKey")
        }
        let scope = parseScopeEnv(env)
        let value = stateStore.read(contractId: contractId, scope: scope, stateKey: stateKey, initial: nil)
        return Self.okEnv(["v": value.valueOrNil()])
    }

    // MARK: stateObserve

    func stateObserve(env: [String: Any?], onChange: @escaping ([String: Any?]) -> Void) -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let contractId = env["contractId"] as? String else { return "" }
        guard let stateKey = env["member"] as? String else { return "" }
        let scope = parseScopeEnv(env)
        return stateStore.observe(
            contractId: contractId, scope: scope, stateKey: stateKey,
            epoch: epochCounter, onChange: onChange
        )
    }

    // MARK: stateUnobserve

    func stateUnobserve(obsId: String) {
        lock.lock()
        defer { lock.unlock() }
        stateStore.unobserve(obsId)
    }

    // MARK: stateWrite

    /// Provider-side state write from JS.
    func stateWrite(env: [String: Any?]) -> [String: Any?] {
        lock.lock()

        guard let contractId = env["contractId"] as? String else {
            lock.unlock()
            return Self.errEnv("CONTRACT_NOT_PROVIDED", "Missing contractId")
        }
        let scope = parseScopeEnv(env)
        let op = env["op"] as? String

        let epochEnv = (env["epoch"] as? NSNumber)?.int64Value ?? 0
        if epochEnv != 0 && epochEnv < epochCounter {
            lock.unlock()
            return Self.errEnv("BRIDGE_NOT_READY",
                "Stale epoch: request epoch=\(epochEnv) current=\(epochCounter)", contractId)
        }

        if op == "provide" {
            let nativeOwns = resolveBinding(contractId: contractId, scope: scope) != nil
            if !nativeOwns {
                markJsProvided(contractId, scope: scope)
                parkBuffer.unparkProvided(contractId: contractId, providedScope: scope)
            }
            lock.unlock()
            return Self.okEnv(nil)
        }

        if op == "unprovide" {
            jsProvidedContracts.remove(providedKey(contractId: contractId, scope: scope))
            let goneSnapshots = stateStore.markJsContractUnprovided(contractId: contractId, scope: scope)
            lock.unlock()
            // Notify outside lock.
            stateStore.notifyGoneSnapshots(goneSnapshots)
            return Self.okEnv(nil)
        }

        // Regular stateWrite path.
        guard let stateKey = env["member"] as? String else {
            lock.unlock()
            return Self.errEnv("VALIDATION_FAILED", "Missing member/stateKey")
        }
        let valueWrapped = env["payload"] as? [String: Any?]
        let value: Any? = valueWrapped?["v"] ?? Optional<Any>.none as Any?

        let nativeOwns = resolveBinding(contractId: contractId, scope: scope) != nil
        if !nativeOwns {
            markJsProvided(contractId, scope: scope)
            parkBuffer.unparkProvided(contractId: contractId, providedScope: scope)
        }
        let result = stateStore.writeFromJs(
            contractId: contractId, scope: scope, stateKey: stateKey,
            value: value, nativeOwnsBinding: nativeOwns
        )
        lock.unlock()
        return result
    }

    // MARK: - Internal API

    /// Register a native provider binding.
    /// If a binding already exists, it is closed with .replacing and replaced.
    internal func registerBinding(_ entry: BindingEntry) {
        lock.lock()
        let key = bindingKey(contractId: entry.contractId, scope: entry.scope)
        finalClosedBindings.remove(key)
        let previous = bindings[key]
        bindings[key] = entry

        var replacedStreams: [BindingEntry.StreamJob] = []
        if let prev = previous, prev.isLive {
            prev.close(reason: .replacing)
            replacedStreams = prev.takeStreamJobs()
        }

        // Seed state store with the declared initial values. A BridgeState source
        // overwrites its key just below with the value the host holds right now.
        for (stateKey, initial) in entry.adapter.stateInitials {
            stateStore.seedNativeState(contractId: entry.contractId, scope: entry.scope, stateKey: stateKey, initial: initial)
        }
        lock.unlock()

        // Attach BridgeState sources OUTSIDE the engine lock (lock order is
        // state → engine). attach() delivers the current value synchronously and
        // atomically with registration, so an assignment made before or during
        // provide() is never lost, and every later assignment is written here,
        // inside the setter, in order. Done before the readiness delta goes out,
        // so JS never sees the binding with the declared initial instead.
        for (stateKey, source) in entry.adapter.stateSources() {
            let token = source.attach { [weak self, weak entry] value in
                guard let self, let entry else { return }
                self.publishNativeState(entry: entry, stateKey: stateKey, value: value)
            }
            lock.lock()
            _ = entry.addStateSinkToken(token)
            lock.unlock()
        }

        lock.lock()
        parkBuffer.unparkProvided(contractId: entry.contractId, providedScope: entry.scope)
        let callbacks = jsCallbacks
        var delta = readinessDelta(op: "provide", contractId: entry.contractId, scope: entry.scope, epoch: epochCounter)
        // Additive capability info: older peers ignore the key.
        delta["memberHashes"] = entry.definition.memberHashes
        lock.unlock()

        callbacks?.onStateWrite(delta)
        for job in replacedStreams { job.terminate() }
    }

    /// Write one BridgeState publish into the store and notify observers. Runs on
    /// the assigning thread with the state's lock held (so publishes are totally
    /// ordered); takes the engine lock only for the write and the snapshot.
    /// A binding that closed or was replaced no longer writes.
    private func publishNativeState(entry: BindingEntry, stateKey: String, value: Any?) {
        lock.lock()
        let key = bindingKey(contractId: entry.contractId, scope: entry.scope)
        guard entry.isLive, bindings[key] === entry else {
            lock.unlock()
            return
        }
        stateStore.setNativeValueUnderLock(contractId: entry.contractId, scope: entry.scope, stateKey: stateKey, value: value)
        let snapshot = stateStore.snapshotObserversInternal(contractId: entry.contractId, stateKey: stateKey, scope: entry.scope)
        lock.unlock()
        for cb in snapshot { cb(["v": value]) }
    }

    /// Resolve binding with instance→feature→global fallback. Called under lock.
    internal func resolveBinding(contractId: String, scope: Scope) -> BindingEntry? {
        if case .instance(let feature, _) = scope {
            if let b = bindings[bindingKey(contractId: contractId, scope: scope)] { return b }
            if let b = bindings[bindingKey(contractId: contractId, scope: .feature(feature))] { return b }
        } else if case .feature(_) = scope {
            if let b = bindings[bindingKey(contractId: contractId, scope: scope)] { return b }
        }
        return bindings[bindingKey(contractId: contractId, scope: .global)]
    }

    /// Close a binding from its public handle. The binding's state changes under the
    /// engine lock, so it never races a Router path reading it. No-op if already closed.
    internal func closeBinding(_ entry: BindingEntry, reason: CloseReason) {
        lock.lock()
        guard entry.isLive else {
            lock.unlock()
            return
        }
        entry.close(reason: reason)
        // Same critical section as the close: no provide can slip in between.
        let finish = removeBindingLocked(entry)
        lock.unlock()
        finish()
    }

    /// `isLive` read under the engine lock, for the public handle.
    internal func isLive(_ entry: BindingEntry) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return entry.isLive
    }

    /// Remove a closed binding (takes the engine lock).
    internal func removeBinding(_ entry: BindingEntry) {
        lock.lock()
        let finish = removeBindingLocked(entry)
        lock.unlock()
        finish()
    }

    /// Removal under the engine lock. Returns the work to run after unlocking
    /// (observer notifications, readiness delta, stream terminals: they call into JS).
    ///
    /// Shared state (store, readiness, final-closed set) changes only if this entry
    /// is still the registered binding: a stale removal must not mark a live
    /// replacement Unprovided (B-18). Its own streams always end.
    private func removeBindingLocked(_ entry: BindingEntry) -> () -> Void {
        let key = bindingKey(contractId: entry.contractId, scope: entry.scope)
        let removed = bindings[key] === entry
        var goneSnapshots: [StateStore.ObserverSnapshot] = []
        var delta: [String: Any?]? = nil
        if removed {
            bindings.removeValue(forKey: key)
            goneSnapshots = stateStore.markUnprovided(contractId: entry.contractId, scope: entry.scope)
            if entry.closeReason == .final_ {
                finalClosedBindings.insert(key)
            }
            delta = readinessDelta(op: "unprovide", contractId: entry.contractId, scope: entry.scope, epoch: epochCounter)
        }
        let closedStreams = entry.takeStreamJobs()
        let callbacks = jsCallbacks
        return { [stateStore] in
            stateStore.notifyGoneSnapshots(goneSnapshots)
            if let delta { callbacks?.onStateWrite(delta) }
            for job in closedStreams { job.terminate() }
        }
    }

    /// Await until (contractId, scope) is provided, with timeout.
    ///
    /// `failsOnEpochSwap` is true only for a JS→native invoke waiting for a native
    /// provider: a new JS runtime connecting fails it. A native caller (the default)
    /// is not affected by the JS runtime connecting or reloading.
    internal func awaitProvided(contractId: String, scope: Scope, timeoutMs: UInt64, failsOnEpochSwap: Bool = false) async -> Bool {
        lock.lock()
        if resolveBinding(contractId: contractId, scope: scope) != nil { lock.unlock(); return true }
        if isJsProvided(contractId: contractId, scope: scope) { lock.unlock(); return true }
        if isFinalClosed(contractId: contractId, scope: scope) { lock.unlock(); return false }

        return await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
            let once = OnceContinuationResult<Bool>(cont)
            let registered = self.parkBuffer.registerWaiter(
                contractId: contractId, scope: scope, cont: once, failsOnEpochSwap: failsOnEpochSwap
            )
            self.lock.unlock()

            if !registered {
                // Buffer full — fail immediately.
                once.resume(returning: false)
                return
            }

            // Timeout task: resolve false, then leave the park buffer (dropping the
            // key if this was its last waiter).
            Task {
                try? await Task.sleep(nanoseconds: timeoutMs * 1_000_000)
                once.resume(returning: false)
                self.lock.lock()
                self.parkBuffer.removeWaiter(contractId: contractId, scope: scope, cont: once)
                self.lock.unlock()
            }
        }
    }

    /// Park keys currently holding waiters (tests).
    internal var parkedKeyCount: Int {
        lock.lock(); defer { lock.unlock() }
        return parkBuffer.keyCount
    }

    internal func isProvided(contractId: String, scope: Scope) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return resolveBinding(contractId: contractId, scope: scope) != nil
            || isJsProvided(contractId: contractId, scope: scope)
    }

    internal func markJsProvided(_ contractId: String) {
        // Called under lock.
        markJsProvided(contractId, scope: .global)
    }

    internal func markJsProvided(_ contractId: String, scope: Scope) {
        // Called under lock.
        jsProvidedContracts.insert(providedKey(contractId: contractId, scope: scope))
    }

    // MARK: - Private helpers

    private func invokeWithReadiness(
        contractId: String,
        scope: Scope,
        member: String,
        payload: [String: Any?]?,
        epochEnv: Int64,
        currentEpoch: Int64,
        env: [String: Any?]
    ) async -> [String: Any?] {
        lock.lock()
        var binding = resolveBinding(contractId: contractId, scope: scope)
        lock.unlock()

        if binding == nil {
            if isFinalClosed(contractId: contractId, scope: scope) {
                return Self.errEnv("CONTRACT_NOT_PROVIDED", "Contract '\(contractId)' not provided", contractId, member, scope)
            }
            let provided = await awaitProvided(contractId: contractId, scope: scope, timeoutMs: readinessTimeoutMs, failsOnEpochSwap: true)
            if !provided {
                return Self.errEnv(
                    "CONTRACT_NOT_PROVIDED",
                    "Contract '\(contractId)' not provided in scope \(scope.serialized()) after \(readinessTimeoutMs)ms",
                    contractId, member, scope
                )
            }
            lock.lock()
            binding = resolveBinding(contractId: contractId, scope: scope)
            lock.unlock()
            guard let b = binding else {
                return Self.errEnv("CONTRACT_NOT_PROVIDED",
                    "Contract '\(contractId)' vanished after park", contractId, member, scope)
            }
            binding = b
        }

        guard let b = binding else {
            return Self.errEnv("CONTRACT_NOT_PROVIDED", "No binding", contractId, member, scope)
        }

        if let hashErr = checkContractHash(contractId: contractId, member: member, scope: scope, binding: b, env: env) {
            return hashErr
        }

        do {
            let adapter = b.adapter
            let dispatch = b.dispatch
            let result = try await withBridgeTimeout(nanoseconds: callTimeoutMs * 1_000_000) {
                try await BridgeDispatchContext.$current.withValue(dispatch) {
                    switch dispatch {
                    case .engine:
                        return try await adapter.invoke(member: member, payload: payload)
                    case .main:
                        // Entered from the main actor. This keeps async methods on
                        // main only for hosts compiled with nonisolated(nonsending) by
                        // default (or @MainActor witnesses); a plain nonisolated async
                        // body leaves main (SE-0338). Fire calls hop via bridgeKitDispatch.
                        return try await bridgeKitOnMainActor { @MainActor in
                            Router.mainActorEntryHookForTesting?()
                            return try await adapter.invoke(member: member, payload: payload)
                        }
                    }
                }
            }
            return Self.okEnv(result)
        } catch let e as BridgeKitDecodeError {
            return Self.errEnv("VALIDATION_FAILED", "Decode failed for '\(member)' on '\(contractId)': \(e.description)", contractId, member, scope)
        } catch let e as BridgeKitError where e.code == "TIMEOUT" {
            return Self.errEnv("TIMEOUT", "Call to '\(member)' on '\(contractId)' timed out after \(callTimeoutMs)ms", contractId, member, scope)
        } catch let e as BridgeKitError where e.code == "METHOD_NOT_FOUND" {
            return Self.errEnv("METHOD_NOT_FOUND", "Unknown member '\(member)' on '\(contractId)': \(e.message)", contractId, member, scope)
        } catch let e as BridgeUnknownMemberError {
            return Self.errEnv("METHOD_NOT_FOUND", "Unknown member '\(member)' on '\(contractId)': \(e.description)", contractId, member, scope)
        } catch {
            return Self.errEnv("PROVIDER_ERROR", "\(type(of: error)): \(bridgeKitErrorText(error))", contractId, member, scope)
        }
    }

    private func buildNativeStateSnapshot() -> [[String: Any?]] {
        lock.lock()
        let snapshot = buildNativeStateSnapshotLocked()
        lock.unlock()
        return snapshot
    }

    private func buildNativeStateSnapshotLocked() -> [[String: Any?]] {
        let liveBindings = bindings.values.filter { $0.isLive }
        var snapshot: [[String: Any?]] = []
        for entry in liveBindings {
            for (stateKey, _) in entry.adapter.stateInitials {
                let bv = stateStore.read(contractId: entry.contractId, scope: entry.scope, stateKey: stateKey, initial: nil)
                snapshot.append([
                    "contractId": entry.contractId,
                    "key": stateKey,
                    "scope": Self.scopeToEnvMap(entry.scope),
                    "v": bv.valueOrNil()
                ])
            }
        }
        return snapshot
    }

    private func buildNativeProvidedLocked() -> [[String: Any?]] {
        bindings.values.filter { $0.isLive }.map { entry in
            [
                "contractId": entry.contractId,
                "scope": Self.scopeToEnvMap(entry.scope),
                // Additive capability info: older peers ignore the key.
                "memberHashes": entry.definition.memberHashes
            ]
        }
    }

    private func isJsProvided(contractId: String, scope: Scope) -> Bool {
        candidateScopes(scope).contains { candidate in
            jsProvidedContracts.contains(providedKey(contractId: contractId, scope: candidate))
        }
    }

    private func isFinalClosed(contractId: String, scope: Scope) -> Bool {
        lock.lock(); defer { lock.unlock() }
        // Explicit return: the lock/defer statements make this a multi-statement
        // body, so Swift's single-expression implicit return does not apply.
        return candidateScopes(scope).contains { candidate in
            finalClosedBindings.contains(bindingKey(contractId: contractId, scope: candidate))
        }
    }

    private func candidateScopes(_ scope: Scope) -> [Scope] {
        switch scope {
        case .instance(let feature, _):
            return [scope, .feature(feature), .global]
        case .feature:
            return [scope, .global]
        case .global:
            return [.global]
        }
    }

    private func readinessDelta(op: String, contractId: String, scope: Scope, epoch: Int64) -> [String: Any?] {
        readinessSeq += 1
        // Explicit annotation: the literal is heterogeneous (String, map, Int64),
        // and Swift will not infer [String: Any?] from the return type alone.
        let delta: [String: Any?] = [
            "op": op,
            "contractId": contractId,
            "scope": Self.scopeToEnvMap(scope),
            "epoch": epoch,
            "seq": readinessSeq,
            "member": "",
            "correlationId": ""
        ]
        return delta
    }

    private func contractId(fromProvidedKey key: String) -> String {
        String(key.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
    }

    /// Wire hash skew check (observe/strict modes).
    private func checkContractHash(
        contractId: String,
        member: String,
        scope: Scope,
        binding: BindingEntry,
        env: [String: Any?]
    ) -> [String: Any?]? {
        guard let callerHash = env["contractHash"] as? String else { return nil }
        let receiverHash = binding.definition.contractHash
        if callerHash == receiverHash { return nil }
        // Skew detected.
        if !strictHashCheck { return nil }
        return [
            "ok": false,
            "code": "INCOMPATIBLE_CONTRACT",
            "message": "Contract '\(contractId)' hash mismatch: caller=\(callerHash) receiver=\(receiverHash)",
            "contractId": contractId,
            "member": member,
            "scope": Self.scopeToEnvMap(scope),
            "details": ["callerHash": callerHash, "receiverHash": receiverHash]
        ]
    }

    // MARK: - Envelope helpers

    private func parseScopeEnv(_ env: [String: Any?]) -> Scope {
        guard let scopeObj = env["scope"] as? [String: Any?] else { return .global }
        return Scope.from(envelopeMap: scopeObj)
    }

    private func extractPayload(_ env: [String: Any?]) -> [String: Any?]? {
        env["payload"] as? [String: Any?]
    }

    internal static func okEnv(_ value: Any?) -> [String: Any?] {
        ["ok": true, "value": value]
    }

    internal static func errEnv(
        _ code: String,
        _ message: String,
        _ contractId: String? = nil,
        _ member: String? = nil,
        _ scope: Scope? = nil
    ) -> [String: Any?] {
        var dict: [String: Any?] = ["ok": false, "code": code, "message": message]
        if let c = contractId { dict["contractId"] = c }
        if let m = member { dict["member"] = m }
        if let s = scope { dict["scope"] = scopeToEnvMap(s) }
        return dict
    }

    internal static func scopeToEnvMap(_ scope: Scope) -> [String: Any?] {
        switch scope {
        case .global:
            return ["kind": "global"]
        case .feature(let name):
            return ["kind": "feature", "feature": name]
        case .instance(let feature, let tag):
            return ["kind": "instance", "feature": feature, "instance": tag]
        }
    }

    // MARK: - Dump

    internal func dump() -> String {
        lock.lock()
        defer { lock.unlock() }
        var lines: [String] = []
        lines.append("epoch=\(epochCounter) bindings=\(bindings.count) streamPumps=\(streamPumpJobs.count)")
        for (key, entry) in bindings {
            lines.append("binding|\(key)|live=\(entry.isLive)")
        }
        lines.append(parkBuffer.dump())
        lines.append(stateStore.dump())
        lines.append(counters.line())
        return lines.joined(separator: "\n")
    }
}
