// JsStreamOrderTests.swift
// B-14: a JS-provided stream consumed by native delivers every value emitted
// before its end, in order, and then the terminal.

import XCTest

@testable import BridgeKit

final class JsStreamOrderTests: XCTestCase {

    private static let contractId = "bridgekit.js-stream"

    /// Connects a fake JS dispatcher that, on stream open, emits `count` values and
    /// ends the stream right away from the same thread, as the JS runtime does.
    private func connect(_ router: Router, count: Int, end: [String: Any?]) {
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onStreamOpen: { env in
            guard let streamId = env["streamId"] as? String else { return }
            DispatchQueue.global().async {
                for i in 0..<count {
                    router.emitFromJs(streamId: streamId, value: ["v": i])
                }
                router.endFromJs(streamId: streamId, end: end)
            }
        }))
    }

    private func collect(_ router: Router) async -> (values: [Int], error: Error?) {
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router)
        var values: [Int] = []
        do {
            for try await v in caller.stream(member: "ticks", payload: nil) {
                values.append(v as? Int ?? -1)
            }
            return (values, nil)
        } catch {
            return (values, error)
        }
    }

    func test_everyValueEmittedBeforeTheEndArrivesInOrder() async {
        let count = 50
        for iteration in 0..<40 {
            let router = Router()
            SupportRetain.keep(router)
            connect(router, count: count, end: ["ok": true])
            let result = await collect(router)
            XCTAssertNil(result.error)
            XCTAssertEqual(result.values, Array(0..<count), "iteration \(iteration) lost or reordered values")
            if result.values != Array(0..<count) { return }
        }
    }

    func test_valuesBeforeAnErrorEndArriveThenTheErrorIsThrown() async {
        let router = Router()
        SupportRetain.keep(router)
        connect(router, count: 10, end: ["ok": false, "code": "PROVIDER_ERROR", "message": "boom"])
        let result = await collect(router)
        XCTAssertEqual(result.values, Array(0..<10))
        XCTAssertEqual((result.error as? BridgeKitError)?.code, "PROVIDER_ERROR")
    }

    func test_anEpochSwapEndsAnOpenJsStreamWithBridgeNotReady() async {
        let router = Router()
        SupportRetain.keep(router)
        let opened = expectation(description: "opened")
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onStreamOpen: { _ in opened.fulfill() }))
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router)
        let consumer = Task { () -> Error? in
            do {
                for try await _ in caller.stream(member: "ticks", payload: nil) {}
                return nil
            } catch { return error }
        }
        await fulfillment(of: [opened], timeout: 2)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        let error = await consumer.value
        XCTAssertEqual((error as? BridgeKitError)?.code, "BRIDGE_NOT_READY")
    }
}
