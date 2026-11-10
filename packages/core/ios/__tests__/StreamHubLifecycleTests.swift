// StreamHubLifecycleTests.swift
// Stream lifecycle through the Router and StreamHub: reopen after close, shared
// consumers, terminals on upstream error and on binding close, and consumer task
// release after a natural end.
//
// Reference design: Android StreamHub.kt. A hub entry is closed exactly once (by
// the upstream terminating or the last consumer leaving) and is never revived; a
// later attach for the same key gets a fresh entry and a fresh provider call.

import XCTest

@testable import BridgeKit

final class StreamHubLifecycleTests: XCTestCase {

    private static let contractId = "bridgekit.lifecycle"

    private final class TestDefinition: AnyBridgeContractDefinition {
        let id: String
        let contractHash = "test-hash"
        let memberHashes: [String: String] = [:]
        init(id: String) { self.id = id }
    }

    /// Thread-safe counter of provider streams that are currently running.
    private final class UpstreamCounter {
        private let lock = NSLock()
        private var _live = 0
        private var _opened = 0
        var live: Int { lock.lock(); defer { lock.unlock() }; return _live }
        var opened: Int { lock.lock(); defer { lock.unlock() }; return _opened }
        func open() { lock.lock(); _live += 1; _opened += 1; lock.unlock() }
        func close() { lock.lock(); _live -= 1; lock.unlock() }
    }

    private enum Behaviour {
        /// Emits an increasing integer every few milliseconds until cancelled.
        case ticking
        /// Emits one value, then throws.
        case failAfterOne
        /// Emits one value, then completes.
        case finishAfterOne
    }

    private final class LifecycleAdapter: InboundContractAdapter {
        let behaviour: Behaviour
        let counter = UpstreamCounter()

        init(_ behaviour: Behaviour) { self.behaviour = behaviour }

        var stateInitials: [String: Any?] { [:] }
        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
        func stateStreams() -> [String: AsyncStream<Any?>] { [:] }

        struct ProviderFailure: LocalizedError {
            var errorDescription: String? { "provider exploded" }
        }

        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            Self.make(behaviour, counter)
        }

        static func ticking(_ counter: UpstreamCounter) -> AsyncThrowingStream<Any?, Error> {
            make(.ticking, counter)
        }

        private static func make(_ behaviour: Behaviour, _ counter: UpstreamCounter) -> AsyncThrowingStream<Any?, Error> {
            AsyncThrowingStream { continuation in
                counter.open()
                let producer = Task {
                    switch behaviour {
                    case .ticking:
                        var i = 0
                        while !Task.isCancelled {
                            continuation.yield(i)
                            i += 1
                            try? await Task.sleep(nanoseconds: 5_000_000)
                        }
                    case .failAfterOne:
                        continuation.yield(1)
                        try? await Task.sleep(nanoseconds: 20_000_000)
                        continuation.finish(throwing: ProviderFailure())
                    case .finishAfterOne:
                        continuation.yield(1)
                        try? await Task.sleep(nanoseconds: 20_000_000)
                        continuation.finish()
                    }
                }
                continuation.onTermination = { _ in
                    producer.cancel()
                    counter.close()
                }
            }
        }
    }

    /// Records what one JS consumer receives.
    private final class Recorder {
        private let lock = NSLock()
        private var _values: [Any?] = []
        private var _ends: [[String: Any?]] = []
        var valueCount: Int { lock.lock(); defer { lock.unlock() }; return _values.count }
        var values: [Any?] { lock.lock(); defer { lock.unlock() }; return _values }
        var ends: [[String: Any?]] { lock.lock(); defer { lock.unlock() }; return _ends }
        func onNext(_ env: [String: Any?]) { lock.lock(); _values.append(env["v"] ?? nil); lock.unlock() }
        func onEnd(_ env: [String: Any?]) { lock.lock(); _ends.append(env); lock.unlock() }
    }

    // MARK: - Helpers

    /// StreamHub borrows the Router's lock as `unowned(unsafe)`; a Router freed while
    /// an upstream task is still unwinding crashes (audit B-08, out of scope here).
    /// Keep every Router alive for the whole run so one test cannot crash the next.
    private static var retainedRouters: [Router] = []
    private static let retainedLock = NSLock()
    private static var retainedHubs: [(StreamHub, NSRecursiveLock)] = []

    private func makeRouter(_ adapter: LifecycleAdapter) -> (Router, BindingEntry) {
        let router = Router()
        Self.retainedLock.lock()
        Self.retainedRouters.append(router)
        Self.retainedLock.unlock()
        let entry = BindingEntry(
            definition: TestDefinition(id: Self.contractId),
            scope: .global,
            adapter: adapter
        )
        router.registerBinding(entry)
        return (router, entry)
    }

    /// Streams opened by the current test, closed in tearDown so ticking providers
    /// never outlive their test (matters when the class runs in a loop).
    private var opened: [(Router, String)] = []

    override func tearDown() {
        for (router, id) in opened { router.closeStream(streamId: id) }
        opened.removeAll()
        super.tearDown()
    }

    private func open(
        _ router: Router,
        _ recorder: Recorder,
        params: [String: Any?]? = nil,
        latestOnly: Bool = false
    ) -> String {
        var env: [String: Any?] = ["contractId": Self.contractId, "member": "ticks"]
        if let params { env["payload"] = params }
        if latestOnly { env["latestOnly"] = true }
        let id = router.openStream(env: env, onNext: recorder.onNext, onEnd: recorder.onEnd)
        opened.append((router, id))
        return id
    }

    /// What `Binding.close()` does through the public handle.
    private func closeBinding(_ router: Router, _ entry: BindingEntry) {
        entry.close(reason: .final_)
        router.removeBinding(entry)
    }

    private func waitFor(timeout: TimeInterval = 2.0, _ predicate: () -> Bool) {
        let deadline = Date().addingTimeInterval(timeout)
        while !predicate(), Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.005))
        }
    }

    private func settle(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    // MARK: - B-05: reopen after close

    func test_reopenAfterCloseKeepsTheNewStreamAlive() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, _) = makeRouter(adapter)

        let first = Recorder()
        let firstId = open(router, first)
        waitFor { first.valueCount > 0 }
        XCTAssertGreaterThan(first.valueCount, 0, "the first stream never produced")

        // Last consumer leaves (cancels the upstream), then a consumer reopens the
        // same key before the cancelled upstream task has unwound.
        router.closeStream(streamId: firstId)
        let second = Recorder()
        _ = open(router, second)

        // Give the cancelled upstream time to unwind and the new one time to produce.
        settle(0.3)
        let countAfterSettle = second.valueCount
        settle(0.2)

        XCTAssertTrue(second.ends.isEmpty, "the reopened stream received a spurious terminal: \(second.ends)")
        XCTAssertGreaterThan(second.valueCount, countAfterSettle, "the reopened stream stopped receiving values")
        XCTAssertEqual(adapter.counter.live, 1, "exactly one provider stream must be running after reopen")
        XCTAssertTrue(first.ends.isEmpty, "a consumer-initiated close must not deliver a terminal")
    }

    func test_cancelAllDeliversNoTerminal() {
        let lock = NSRecursiveLock()
        let hub = StreamHub(lock: lock)
        let counter = UpstreamCounter()
        let recorder = Recorder()

        lock.lock()
        let task = hub.attach(
            contractId: Self.contractId,
            member: "ticks",
            scope: .global,
            paramsHash: 0,
            openStream: { LifecycleAdapter.ticking(counter) },
            onNext: recorder.onNext,
            onEnd: recorder.onEnd
        )
        lock.unlock()
        waitFor { recorder.valueCount > 0 }

        hub.cancelAll()
        waitFor { counter.live == 0 }
        settle(0.1)

        XCTAssertEqual(counter.live, 0, "cancelAll must cancel the provider stream")
        XCTAssertTrue(recorder.ends.isEmpty, "an epoch swap must not deliver a terminal: \(recorder.ends)")
        task.cancel()
    }

    // MARK: - Shared consumers

    func test_closingOneOfTwoConsumersKeepsTheOtherAndTheLastCloseStopsTheUpstream() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, _) = makeRouter(adapter)

        let a = Recorder()
        let b = Recorder()
        let aId = open(router, a)
        let bId = open(router, b)
        waitFor { a.valueCount > 0 && b.valueCount > 0 }
        XCTAssertEqual(adapter.counter.opened, 1, "two consumers of one key must share one provider stream")

        router.closeStream(streamId: aId)
        let bBefore = b.valueCount
        settle(0.2)
        XCTAssertGreaterThan(b.valueCount, bBefore, "the remaining consumer stopped receiving values")
        XCTAssertTrue(b.ends.isEmpty)
        XCTAssertEqual(adapter.counter.live, 1)

        router.closeStream(streamId: bId)
        waitFor { adapter.counter.live == 0 }
        XCTAssertEqual(adapter.counter.live, 0, "the last close must cancel the provider stream")
        XCTAssertTrue(a.ends.isEmpty)
        XCTAssertTrue(b.ends.isEmpty)
    }

    func test_latestOnlySharedStreamKeepsDeliveringToBothConsumers() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, _) = makeRouter(adapter)

        let a = Recorder()
        _ = open(router, a, latestOnly: true)
        waitFor { a.valueCount > 0 }
        let b = Recorder()
        _ = open(router, b, latestOnly: true)
        waitFor { b.valueCount > 3 }
        settle(0.2)

        XCTAssertGreaterThan(b.valueCount, 3)
        XCTAssertEqual(adapter.counter.opened, 1)
    }

    // MARK: - Replay

    /// The test drives every emission, so the hub's state is known exactly when the
    /// late subscriber attaches: after N values it must replay value N, once.
    func test_lateLatestOnlySubscriberReplaysTheLastValueAfterNValues() {
        let lock = NSRecursiveLock()
        let hub = StreamHub(lock: lock)
        var producer: AsyncThrowingStream<Any?, Error>.Continuation!
        let stream = AsyncThrowingStream<Any?, Error> { producer = $0 }
        let first = Recorder()
        let late = Recorder()
        var tasks: [Task<Void, Never>] = []

        func attach(_ recorder: Recorder) {
            lock.lock()
            tasks.append(hub.attach(
                contractId: Self.contractId,
                member: "ticks",
                scope: .global,
                paramsHash: 0,
                openStream: { stream },
                latestOnly: true,
                onNext: recorder.onNext,
                onEnd: recorder.onEnd
            ))
            lock.unlock()
        }

        attach(first)
        let n = 5
        for i in 1...n {
            producer.yield(i)
            waitFor { first.valueCount == i }
        }
        XCTAssertEqual(first.values.compactMap { $0 as? Int }, Array(1...n))

        attach(late)
        XCTAssertEqual(late.values.compactMap { $0 as? Int }, [n], "the late subscriber must replay exactly the last value")

        producer.yield(n + 1)
        waitFor { late.valueCount == 2 }
        XCTAssertEqual(late.values.compactMap { $0 as? Int }, [n, n + 1])

        // End the stream and let the upstream unwind before the hub's borrowed lock
        // goes away (StreamHub holds it unowned(unsafe), audit B-08).
        producer.finish()
        waitFor { first.ends.count == 1 && late.ends.count == 1 }
        XCTAssertEqual(first.ends.count, 1)
        XCTAssertEqual(late.ends.count, 1)
        Self.retainedLock.lock()
        Self.retainedHubs.append((hub, lock))
        Self.retainedLock.unlock()
        _ = tasks
    }

    // MARK: - Upstream error

    func test_upstreamErrorReachesEveryConsumerExactlyOnce() {
        let adapter = LifecycleAdapter(.failAfterOne)
        let (router, _) = makeRouter(adapter)

        let a = Recorder()
        let b = Recorder()
        _ = open(router, a)
        _ = open(router, b)
        waitFor { a.ends.count > 0 && b.ends.count > 0 }
        settle(0.1)

        for (name, recorder) in [("a", a), ("b", b)] {
            XCTAssertEqual(recorder.ends.count, 1, "consumer \(name) must get exactly one terminal")
            let end = recorder.ends.first
            XCTAssertEqual(end?["ok"] as? Bool, false)
            XCTAssertEqual(end?["code"] as? String, "PROVIDER_ERROR")
        }
    }

    // MARK: - B-16: binding close

    func test_bindingCloseDeliversATerminalToEveryOpenStream() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, entry) = makeRouter(adapter)

        let a = Recorder()
        let b = Recorder()
        _ = open(router, a, params: ["p": 1])
        _ = open(router, b, params: ["p": 2])
        waitFor { a.valueCount > 0 && b.valueCount > 0 }

        closeBinding(router, entry)
        waitFor { a.ends.count > 0 && b.ends.count > 0 }
        settle(0.1)

        for (name, recorder) in [("a", a), ("b", b)] {
            XCTAssertEqual(recorder.ends.count, 1, "stream \(name) must get exactly one terminal on binding close")
            let end = recorder.ends.first
            XCTAssertEqual(end?["ok"] as? Bool, false)
            XCTAssertEqual(end?["code"] as? String, "CONTRACT_NOT_PROVIDED")
            XCTAssertEqual(end?["contractId"] as? String, Self.contractId)
            XCTAssertEqual(end?["member"] as? String, "ticks")
        }
        waitFor { adapter.counter.live == 0 }
        XCTAssertEqual(adapter.counter.live, 0, "binding close must cancel the provider streams")
    }

    func test_bindingCloseDeliversATerminalToTwoConsumersOfOneSharedStream() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, entry) = makeRouter(adapter)

        let a = Recorder()
        let b = Recorder()
        _ = open(router, a)
        _ = open(router, b)
        waitFor { a.valueCount > 0 && b.valueCount > 0 }
        XCTAssertEqual(adapter.counter.opened, 1)

        closeBinding(router, entry)
        waitFor { a.ends.count > 0 && b.ends.count > 0 }
        settle(0.1)

        XCTAssertEqual(a.ends.count, 1)
        XCTAssertEqual(b.ends.count, 1)
        XCTAssertEqual(a.ends.first?["code"] as? String, "CONTRACT_NOT_PROVIDED")
        XCTAssertEqual(b.ends.first?["code"] as? String, "CONTRACT_NOT_PROVIDED")
        waitFor { adapter.counter.live == 0 }
        XCTAssertEqual(adapter.counter.live, 0)
    }

    func test_bindingReplaceDeliversATerminalToTheOldBindingsStreams() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, _) = makeRouter(adapter)

        let a = Recorder()
        _ = open(router, a)
        waitFor { a.valueCount > 0 }

        router.registerBinding(
            BindingEntry(
                definition: TestDefinition(id: Self.contractId),
                scope: .global,
                adapter: LifecycleAdapter(.ticking)
            )
        )
        waitFor { a.ends.count > 0 }
        settle(0.1)

        XCTAssertEqual(a.ends.count, 1)
        XCTAssertEqual(a.ends.first?["code"] as? String, "CONTRACT_NOT_PROVIDED")
    }

    func test_bindingCloseAfterANaturalEndDoesNotDeliverASecondTerminal() {
        let adapter = LifecycleAdapter(.finishAfterOne)
        let (router, entry) = makeRouter(adapter)

        let a = Recorder()
        _ = open(router, a)
        waitFor { a.ends.count > 0 }
        XCTAssertEqual(a.ends.first?["ok"] as? Bool, true)

        closeBinding(router, entry)
        settle(0.1)
        XCTAssertEqual(a.ends.count, 1, "a stream that already ended must not get a second terminal")
    }

    func test_closeStreamThenBindingCloseDeliversNoTerminal() {
        let adapter = LifecycleAdapter(.ticking)
        let (router, entry) = makeRouter(adapter)

        let a = Recorder()
        let id = open(router, a)
        waitFor { a.valueCount > 0 }

        router.closeStream(streamId: id)
        closeBinding(router, entry)
        settle(0.1)
        XCTAssertTrue(a.ends.isEmpty, "a stream the consumer closed itself must not get a terminal")
    }

    // MARK: - B-09: consumer task release

    func test_consumerTaskFinishesAfterANaturalEnd() {
        let lock = NSRecursiveLock()
        let hub = StreamHub(lock: lock)
        let ended = expectation(description: "terminal delivered")
        let released = expectation(description: "consumer task finished")

        lock.lock()
        let task = hub.attach(
            contractId: Self.contractId,
            member: "ticks",
            scope: .global,
            paramsHash: 0,
            openStream: {
                AsyncThrowingStream { continuation in
                    continuation.yield(1)
                    continuation.finish()
                }
            },
            onNext: { _ in },
            onEnd: { _ in ended.fulfill() }
        )
        lock.unlock()

        Task {
            await task.value
            released.fulfill()
        }

        wait(for: [ended, released], timeout: 2.0)
    }
}
