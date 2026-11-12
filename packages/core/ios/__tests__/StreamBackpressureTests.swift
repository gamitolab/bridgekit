// StreamBackpressureTests.swift
// Stream buffer parity with Android: a slow consumer is never handed an
// unbounded backlog. Each direction buffers at most 64 values and drops the
// oldest first; every drop is counted in BridgeKitDiagnostics.dropCount.

import XCTest

@testable import BridgeKit

final class StreamBackpressureTests: XCTestCase {

    private static let contractId = "bridgekit.backpressure"
    private static let total = 1_000

    /// Emits `total` values at once, then finishes.
    private final class BurstAdapter: InboundContractAdapter {
        var stateInitials: [String: Any?] { [:] }
        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            AsyncThrowingStream { continuation in
                for i in 0..<StreamBackpressureTests.total { continuation.yield(i) }
                continuation.finish()
            }
        }
    }

    override func setUp() {
        super.setUp()
        BridgeKitDiagnostics.reset()
    }

    func test_nativeToJsSlowConsumerKeepsTheNewestAndCountsDrops() {
        XCTAssertEqual(Router.STREAM_BUFFER_CAPACITY, 64)
        let router = Router()
        SupportRetain.keep(router)
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: BurstAdapter()))

        let lock = NSLock()
        var received: [Int] = []
        var ended = false
        _ = router.openStream(
            env: ["contractId": Self.contractId, "member": "burst"],
            onNext: { env in
                usleep(1_000)  // slow JS consumer
                lock.lock(); received.append(env["v"] as? Int ?? -1); lock.unlock()
            },
            onEnd: { _ in lock.lock(); ended = true; lock.unlock() }
        )
        supportWait(timeout: 10) { lock.lock(); defer { lock.unlock() }; return ended }

        lock.lock(); let values = received; lock.unlock()
        XCTAssertLessThan(values.count, Self.total, "a slow consumer must not receive an unbounded backlog")
        XCTAssertEqual(values.last, Self.total - 1, "drop-oldest keeps the newest value")
        XCTAssertEqual(values, values.sorted(), "order is kept")
        XCTAssertEqual(BridgeKitDiagnostics.dropCount, Int64(Self.total - values.count))
    }

    func test_jsToNativeSlowConsumerKeepsTheNewestAndCountsDrops() async {
        let router = Router()
        SupportRetain.keep(router)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onStreamOpen: { env in
            guard let streamId = env["streamId"] as? String else { return }
            DispatchQueue.global().async {
                for i in 0..<Self.total { router.emitFromJs(streamId: streamId, value: ["v": i]) }
                router.endFromJs(streamId: streamId, end: ["ok": true])
            }
        }))
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router)
        var values: [Int] = []
        do {
            for try await v in caller.stream(member: "burst", payload: nil) {
                try? await Task.sleep(nanoseconds: 1_000_000)  // slow native consumer
                values.append(v as? Int ?? -1)
            }
        } catch {
            XCTFail("unexpected error \(error)")
        }
        XCTAssertLessThan(values.count, Self.total)
        XCTAssertEqual(values.last, Self.total - 1)
        XCTAssertEqual(BridgeKitDiagnostics.dropCount, Int64(Self.total - values.count))
    }
}
