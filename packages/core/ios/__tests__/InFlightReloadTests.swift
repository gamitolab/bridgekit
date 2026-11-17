// InFlightReloadTests.swift
// B-19: a native→JS invoke in flight when the JS runtime reloads fails right
// away with BRIDGE_NOT_READY instead of waiting for the full call timeout.

import XCTest

@testable import BridgeKit

final class InFlightReloadTests: XCTestCase {

    private static let contractId = "bridgekit.js-api"

    func test_inFlightInvokeFailsFastWhenJsReloads() async {
        let router = Router()
        SupportRetain.keep(router)
        let invoked = expectation(description: "JS received the call")
        // JS never answers: the old runtime is about to die.
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onInvoke: { _, _ in invoked.fulfill() }))
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router, callTimeoutMs: 10_000)

        let start = Date()
        let call = Task { () -> Error? in
            do { _ = try await caller.invoke(member: "getThing", payload: nil); return nil } catch { return error }
        }
        await fulfillment(of: [invoked], timeout: 2)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())

        let error = await call.value as? BridgeKitError
        XCTAssertEqual(error?.code, "BRIDGE_NOT_READY")
        XCTAssertEqual(error?.member, "getThing")
        XCTAssertLessThan(Date().timeIntervalSince(start), 2, "must not wait for the 10s call timeout")
    }

    func test_aCallIssuedAfterTheReloadIsNotFailedByIt() async {
        let router = Router()
        SupportRetain.keep(router)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onInvoke: { _, done in
            done(["ok": true, "value": 7], nil)
        }))
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router)
        let value = try? await caller.invoke(member: "getThing", payload: nil)
        XCTAssertEqual(value as? Int, 7)
    }
}
