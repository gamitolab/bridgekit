// ParkBufferPruneTests.swift
// A park key is removed when its last waiter leaves (timeout, provide, epoch
// swap), so many park/timeout cycles on distinct scopes do not grow the map.

import XCTest

@testable import BridgeKit

final class ParkBufferPruneTests: XCTestCase {

    func test_timedOutWaitersOnDistinctScopesLeaveNoKeysBehind() async {
        let router = Router()
        SupportRetain.keep(router)
        for i in 0..<50 {
            let provided = await router.awaitProvided(
                contractId: "bridgekit.never", scope: .instance(feature: "list", tag: "row-\(i)"), timeoutMs: 5
            )
            XCTAssertFalse(provided)
        }
        XCTAssertEqual(router.parkedKeyCount, 0, "every key must go once its last waiter timed out")
    }

    func test_aKeyStaysWhileAnotherWaiterIsStillParked() async {
        let router = Router()
        SupportRetain.keep(router)
        let long = Task { await router.awaitProvided(contractId: "bridgekit.later", scope: .global, timeoutMs: 2_000) }
        try? await Task.sleep(nanoseconds: 50_000_000)
        _ = await router.awaitProvided(contractId: "bridgekit.later", scope: .global, timeoutMs: 5)
        XCTAssertEqual(router.parkedKeyCount, 1, "the long waiter is still parked")

        router.registerBinding(BindingEntry(definition: SupportDefinition(id: "bridgekit.later"), scope: .global, adapter: SupportAdapter()))
        let provided = await long.value
        XCTAssertTrue(provided)
        XCTAssertEqual(router.parkedKeyCount, 0)
    }
}
