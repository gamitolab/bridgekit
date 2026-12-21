// CapabilityInfoTests.swift
// Additive wire field: native-provided contracts announce their memberHashes
// (String -> String) in connectDispatcher's nativeProvided entries and in the
// native provide readiness delta. Older peers ignore the extra key.

import XCTest

@testable import BridgeKit

final class CapabilityInfoTests: XCTestCase {

    private static let contractId = "bridgekit.capabilities"
    private static let hashes = ["getThing": "h1", "ticks": "h2"]

    private func entry() -> BindingEntry {
        BindingEntry(
            definition: SupportDefinition(id: Self.contractId, memberHashes: Self.hashes),
            scope: .global,
            adapter: SupportAdapter()
        )
    }

    func test_nativeProvidedEntriesCarryMemberHashes() {
        let router = Router()
        SupportRetain.keep(router)
        router.registerBinding(entry())
        let connected = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        let provided = connected["nativeProvided"] as? [[String: Any?]] ?? []
        let mine = provided.first { $0["contractId"] as? String == Self.contractId }
        XCTAssertEqual(mine?["memberHashes"] as? [String: String], Self.hashes)
        XCTAssertNotNil(mine?["scope"] as? [String: Any?], "existing fields stay")
    }

    func test_nativeProvideDeltaCarriesMemberHashes() {
        let router = Router()
        SupportRetain.keep(router)
        var deltas: [[String: Any?]] = []
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onStateWrite: { deltas.append($0) }))
        let binding = entry()
        router.registerBinding(binding)
        let provide = deltas.first { $0["op"] as? String == "provide" }
        XCTAssertEqual(provide?["memberHashes"] as? [String: String], Self.hashes)

        router.closeBinding(binding, reason: .final_)
        let unprovide = deltas.first { $0["op"] as? String == "unprovide" }
        XCTAssertNotNil(unprovide)
        XCTAssertNil(unprovide?["memberHashes"] ?? nil, "only provide announces capabilities")
    }
}
