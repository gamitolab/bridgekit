// BridgeStateTests.swift
// BridgeState<Value>: the native-provided state holder.
//
// Generated Swift used to expose provider state as `AsyncStream<T>`, which the
// Router consumed with one unstructured Task per state (and the generated
// adapter added another hop). Values could reach the StateStore out of order,
// a value assigned before `provide()` could be lost, and every host re-wrote a
// state holder by hand. BridgeState publishes synchronously inside the setter.

import XCTest

@testable import BridgeKit

final class BridgeStateTests: XCTestCase {

    // MARK: - Doubles

    private final class TestDefinition: AnyBridgeContractDefinition {
        let id: String
        let contractHash = "test-hash"
        let memberHashes: [String: String] = [:]
        init(id: String) { self.id = id }
    }

    private final class StateAdapter: InboundContractAdapter {
        let sources: [String: BridgeStateSource]
        let initials: [String: Any?]
        init(sources: [String: BridgeStateSource], initials: [String: Any?]) {
            self.sources = sources
            self.initials = initials
        }
        var stateInitials: [String: Any?] { initials }
        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            AsyncThrowingStream { $0.finish() }
        }
        func stateSources() -> [String: BridgeStateSource] { sources }
    }

    private struct Opaque { let n: Int }  // deliberately not Equatable

    private final class TestProvider {}
    private final class TestContract: BridgeContractDefinition<TestProvider, Void> {
        init() { super.init(id: "bridgekit.test-api-provide", contractHash: "h", memberHashes: [:]) }
        override func inbound(_ impl: TestProvider) -> InboundContractAdapter {
            StateAdapter(sources: [:], initials: [:])
        }
    }

    private let contractId = "bridgekit.test-bridge-state"
    private let key = "profile"

    @discardableResult
    private func provide<V>(
        _ router: Router,
        _ state: BridgeState<V>,
        declaredInitial: Any? = "declared",
        encode: @escaping (V) -> Any? = { $0 }
    ) -> BindingEntry {
        let adapter = StateAdapter(
            sources: [key: BridgeStateSource(state, encode: encode)],
            initials: [key: declaredInitial]
        )
        let entry = BindingEntry(definition: TestDefinition(id: contractId), scope: .global, adapter: adapter)
        router.registerBinding(entry)
        return entry
    }

    private func read(_ router: Router) -> Any? {
        let env = router.stateRead(env: ["contractId": contractId, "member": key])
        let value = env["value"] as? [String: Any?]
        return value?["v"] ?? nil
    }

    /// Records every `{v}` the store notifies, in order. Observer callbacks run
    /// serialized by the state's own lock, but guard anyway.
    private final class Recorder {
        private let lock = NSLock()
        private var _values: [Any?] = []
        func append(_ v: Any?) { lock.lock(); _values.append(v); lock.unlock() }
        var values: [Any?] { lock.lock(); defer { lock.unlock() }; return _values }
    }

    private func observe(_ router: Router) -> Recorder {
        let rec = Recorder()
        _ = router.stateObserve(env: ["contractId": contractId, "member": key]) { env in
            if let v = env["v"] { rec.append(v) }
        }
        return rec
    }

    // MARK: - Holder semantics (no engine)

    func test_valueReadsAndWrites() {
        let state = BridgeState("a")
        XCTAssertEqual(state.value, "a")
        state.value = "b"
        XCTAssertEqual(state.value, "b")
    }

    func test_updateIsAtomicUnderConcurrentWriters() {
        let state = BridgeState(0)
        DispatchQueue.concurrentPerform(iterations: 8) { _ in
            for _ in 0..<500 { state.update { $0 += 1 } }
        }
        XCTAssertEqual(state.value, 4_000)
    }

    // MARK: - Provide

    func test_valueHeldAtProvideIsTheInitialValue() {
        let router = Router()
        let state = BridgeState("host-initial")
        provide(router, state)
        XCTAssertEqual(read(router) as? String, "host-initial")
    }

    func test_assignmentBeforeProvideIsNotLost() {
        let router = Router()
        let state = BridgeState("a")
        state.value = "assigned-before-provide"
        provide(router, state)
        XCTAssertEqual(read(router) as? String, "assigned-before-provide")
    }

    func test_assignmentReachesTheStoreSynchronously() {
        let router = Router()
        let state = BridgeState("a")
        provide(router, state)
        state.value = "b"
        // No await, no sleep: the setter wrote the store before returning.
        XCTAssertEqual(read(router) as? String, "b")
        state.update { $0 += "c" }
        XCTAssertEqual(read(router) as? String, "bc")
    }

    func test_encodeRunsOnEveryPublish() {
        let router = Router()
        let state = BridgeState(1)
        provide(router, state, encode: { ["n": $0] as [String: Any?] })
        state.value = 2
        let wire = read(router) as? [String: Any?]
        XCTAssertEqual(wire?["n"] as? Int, 2)
    }

    // MARK: - Ordering

    func test_concurrentWritersReachTheStoreInAssignmentOrder() {
        let router = Router()
        let state = BridgeState("start")
        provide(router, state)
        let rec = observe(router)

        let writers = 8
        let perWriter = 300
        DispatchQueue.concurrentPerform(iterations: writers) { w in
            for i in 0..<perWriter { state.value = "\(w):\(i)" }
        }

        let seen = rec.values.compactMap { $0 as? String }.filter { $0 != "start" }
        XCTAssertEqual(seen.count, writers * perWriter, "every distinct assignment is published once")
        var lastIndex = [Int](repeating: -1, count: writers)
        for s in seen {
            let parts = s.split(separator: ":").map { Int($0)! }
            XCTAssertGreaterThan(parts[1], lastIndex[parts[0]], "writer \(parts[0]) published out of order")
            lastIndex[parts[0]] = parts[1]
        }
        XCTAssertEqual(read(router) as? String, state.value, "store holds the last assignment")
        XCTAssertEqual(seen.last, state.value)
    }

    // MARK: - Equal consecutive values

    func test_equatableValuesConflateEqualConsecutiveAssignments() {
        let router = Router()
        let state = BridgeState("a")
        provide(router, state)
        let rec = observe(router)  // replay: "a"
        state.value = "b"
        state.value = "b"
        state.value = "a"
        XCTAssertEqual(rec.values.map { $0 as? String }, ["a", "b", "a"])
    }

    func test_optionalEquatableValuesConflate() {
        let router = Router()
        let state = BridgeState<String?>(nil)
        provide(router, state)
        let rec = observe(router)  // replay: nil
        state.value = nil
        state.value = "x"
        state.value = "x"
        XCTAssertEqual(rec.values.count, 2)
    }

    func test_nonEquatableValuesPublishEveryAssignment() {
        let router = Router()
        let state = BridgeState(Opaque(n: 1))
        provide(router, state, encode: { $0.n })
        let rec = observe(router)  // replay: 1
        state.value = Opaque(n: 1)
        state.value = Opaque(n: 1)
        XCTAssertEqual(rec.values.map { $0 as? Int }, [1, 1, 1])
    }

    // MARK: - values (native consumers)

    func test_valuesDeliversCurrentValueThenChanges() async {
        let state = BridgeState("a")
        var it = state.values.makeAsyncIterator()
        let first = await it.next()
        state.value = "b"
        let second = await it.next()
        XCTAssertEqual(first, "a")
        XCTAssertEqual(second, "b")
    }

    func test_valuesSupportsSeveralConsumersAndCancellingOneLeavesTheOthers() async {
        let state = BridgeState(0)
        let firstGot = Recorder()
        let secondGot = Recorder()

        let first = Task<Void, Never> {
            for await v in state.values { firstGot.append(v); if v == 2 { break } }
        }
        let second = Task<Void, Never> {
            for await v in state.values { secondGot.append(v) }
        }
        await waitUntil { firstGot.values.count == 1 && secondGot.values.count == 1 }
        XCTAssertEqual(state.consumerCountForTesting, 2)

        state.value = 1
        await waitUntil { secondGot.values.count == 2 }
        second.cancel()
        await waitUntil { state.consumerCountForTesting == 1 }

        state.value = 2
        await first.value

        XCTAssertEqual(firstGot.values.map { $0 as? Int }, [0, 1, 2])
        XCTAssertEqual(secondGot.values.map { $0 as? Int }, [0, 1])
        await waitUntil { state.consumerCountForTesting == 0 }
        XCTAssertEqual(state.consumerCountForTesting, 0, "terminated consumers are removed")
    }

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<200 where !condition() {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    // MARK: - Binding lifecycle

    func test_closedBindingStopsPublishing() {
        let router = Router()
        let state = BridgeState("a")
        let entry = provide(router, state)
        entry.close(reason: .final_)
        router.removeBinding(entry)
        state.value = "after-close"
        XCTAssertNotEqual(read(router) as? String, "after-close")
        XCTAssertEqual(state.sinkCountForTesting, 0, "a closed binding detaches its sink")
    }

    func test_replacedBindingStopsPublishingAndTheNewOneWins() {
        let router = Router()
        let old = BridgeState("old")
        provide(router, old)
        let new = BridgeState("new")
        provide(router, new)
        XCTAssertEqual(read(router) as? String, "new")
        old.value = "old-2"
        XCTAssertEqual(read(router) as? String, "new")
        new.value = "new-2"
        XCTAssertEqual(read(router) as? String, "new-2")
    }

    // MARK: - Existing behaviour kept

    func test_closingABridgeStateBindingNotifiesObserversGone() {
        let router = Router()
        let state = BridgeState("a")
        let entry = provide(router, state)
        var envs: [[String: Any?]] = []
        _ = router.stateObserve(env: ["contractId": contractId, "member": key]) { envs.append($0) }
        entry.close(reason: .final_)
        router.removeBinding(entry)
        XCTAssertEqual(envs.count, 2)
        XCTAssertEqual(envs.last?["status"] as? String, "gone")
        XCTAssertFalse(envs.last?.keys.contains("v") ?? true)
    }

    func test_providingThroughTheApiProtocolWithoutDispatchStillCompiles() {
        // Source compatibility: calls through `any BridgeKitApi` with the old
        // three-argument shape keep compiling (dispatch defaults to .engine).
        let api: any BridgeKitApi = BridgeKitRuntime()
        let binding = api.provide(TestContract(), scope: .global) { TestProvider() }
        XCTAssertTrue(binding.isLive)
        binding.close()
    }

    func test_lateObserverGetsTheLatestValueReplayed() {
        let router = Router()
        let state = BridgeState("a")
        provide(router, state)
        state.value = "b"
        let rec = observe(router)
        XCTAssertEqual(rec.values.map { $0 as? String }, ["b"])
    }

    func test_nativeSnapshotOnConnectCarriesTheCurrentValue() {
        let router = Router()
        let state = BridgeState("a")
        provide(router, state)
        state.value = "b"
        let result = router.connectDispatcher(epochInfo: [:], callbacks: JsDispatcherCallbacks(
            onInvoke: { _, _ in }, onStreamOpen: { _ in }, onStreamClose: { _ in }, onStateWrite: { _ in }
        ))
        let snapshot = result["snapshot"] as? [[String: Any?]]
        XCTAssertEqual(snapshot?.first?["v"] as? String, "b")
    }
}
