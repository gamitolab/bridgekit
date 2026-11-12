// AwaitProvidedAcrossConnectTests.swift
// B-15: a native awaitProvided for a JS-provided contract, parked before JS
// connects, survives connectDispatcher. It resolves true when JS provides, or
// false at its own timeout. A JS→native invoke parked by the old JS runtime is
// still failed by the epoch swap (its caller is gone).

import XCTest

@testable import BridgeKit

final class AwaitProvidedAcrossConnectTests: XCTestCase {

    private static let contractId = "bridgekit.js-provided"

    private func jsProvide(_ router: Router, epoch: Int64) {
        _ = router.stateWrite(env: [
            "op": "provide", "contractId": Self.contractId,
            "scope": ["kind": "global"], "epoch": epoch
        ])
    }

    func test_parkedBeforeConnectResolvesWhenJsProvides() async {
        let router = Router()
        SupportRetain.keep(router)
        let waiter = Task { await router.awaitProvided(contractId: Self.contractId, scope: .global, timeoutMs: 3_000) }
        try? await Task.sleep(nanoseconds: 50_000_000)  // parked

        let connected = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        try? await Task.sleep(nanoseconds: 50_000_000)
        jsProvide(router, epoch: (connected["epoch"] as? Int64) ?? 1)

        let provided = await waiter.value
        XCTAssertTrue(provided, "connectDispatcher must not fail a native awaitProvided")
    }

    func test_parkedBeforeConnectStillTimesOutOnItsOwn() async {
        let router = Router()
        SupportRetain.keep(router)
        let start = Date()
        let waiter = Task { await router.awaitProvided(contractId: Self.contractId, scope: .global, timeoutMs: 300) }
        try? await Task.sleep(nanoseconds: 50_000_000)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())

        let provided = await waiter.value
        XCTAssertFalse(provided)
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.25, "it must wait for its own timeout")
    }

    func test_jsInvokeParkedByTheOldRuntimeIsFailedByTheEpochSwap() async {
        let router = Router(readinessTimeoutMs: 5_000)
        SupportRetain.keep(router)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        let start = Date()
        let done = expectation(description: "complete")
        var result: [String: Any?] = [:]
        router.invoke(env: ["contractId": "bridgekit.native-later", "member": "m", "epoch": Int64(1)]) {
            result = $0; done.fulfill()
        }
        try? await Task.sleep(nanoseconds: 100_000_000)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        await fulfillment(of: [done], timeout: 2)
        XCTAssertEqual(result["code"] as? String, "CONTRACT_NOT_PROVIDED")
        XCTAssertLessThan(Date().timeIntervalSince(start), 2, "the swap must fail it, not its 5s timeout")
    }
}
