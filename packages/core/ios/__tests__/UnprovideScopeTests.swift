// UnprovideScopeTests.swift
// B-17: JS `unprovide` of a contract affects only that scope.
// B-18: removing a binding that is no longer the registered one (a stale close)
// must not mark the live replacement's state Unprovided.

import XCTest

@testable import BridgeKit

final class UnprovideScopeTests: XCTestCase {

    private static let contractId = "bridgekit.scoped"

    private func instance(_ tag: String) -> [String: Any?] {
        ["kind": "instance", "feature": "f", "instance": tag]
    }

    private func isAvailable(_ value: BridgeValue<Any?>) -> Bool {
        if case .available = value { return true }
        return false
    }

    func test_jsUnprovideOfOneInstanceLeavesItsSiblingProvided() {
        let router = Router()
        SupportRetain.keep(router)
        let epoch = (router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())["epoch"] as? Int64) ?? 1
        for tag in ["a", "b"] {
            _ = router.stateWrite(env: [
                "contractId": Self.contractId, "member": "count", "scope": instance(tag),
                "payload": ["v": 1], "epoch": epoch
            ])
        }

        _ = router.stateWrite(env: ["op": "unprovide", "contractId": Self.contractId, "scope": instance("a"), "epoch": epoch])
        supportSettle(0.4)  // past the replacing grace window

        let a = router.stateStore.read(contractId: Self.contractId, scope: .instance(feature: "f", tag: "a"), stateKey: "count", initial: nil)
        let b = router.stateStore.read(contractId: Self.contractId, scope: .instance(feature: "f", tag: "b"), stateKey: "count", initial: nil)
        XCTAssertFalse(isAvailable(a), "the unprovided instance must not stay available")
        XCTAssertTrue(isAvailable(b), "a sibling instance must stay provided, got \(b)")
        XCTAssertTrue(router.isProvided(contractId: Self.contractId, scope: .instance(feature: "f", tag: "b")))
        XCTAssertFalse(router.isProvided(contractId: Self.contractId, scope: .instance(feature: "f", tag: "a")))
    }

    func test_staleRemoveDoesNotMarkTheLiveReplacementUnprovided() {
        let router = Router()
        SupportRetain.keep(router)
        let oldAdapter = SupportAdapter(); oldAdapter.initials = ["count": 1]
        let newAdapter = SupportAdapter(); newAdapter.initials = ["count": 2]
        let old = BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: oldAdapter)
        let new = BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: newAdapter)
        router.registerBinding(old)

        // The old binding is closed, a replacement registers, then the old binding's
        // removal runs: the interleaving of a close racing a provide.
        old.close(reason: .final_)
        router.registerBinding(new)
        router.removeBinding(old)

        let value = router.stateStore.read(contractId: Self.contractId, scope: .global, stateKey: "count", initial: nil)
        XCTAssertTrue(isAvailable(value), "the replacement's state must stay available, got \(value)")
        XCTAssertEqual(value.valueOrNil() as? Int, 2)
        XCTAssertTrue(router.isProvided(contractId: Self.contractId, scope: .global))
    }
}
