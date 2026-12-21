// StreamBindingIdentityTests.swift
// B-12: hub entries belong to one binding. After a binding is replaced, a stream
// that JS reopens (even from the old stream's onEnd) reaches the NEW provider.

import XCTest

@testable import BridgeKit

final class StreamBindingIdentityTests: XCTestCase {

    private static let contractId = "bridgekit.identity"

    private func entry(_ adapter: SupportAdapter) -> BindingEntry {
        BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: adapter)
    }

    private var env: [String: Any?] { ["contractId": Self.contractId, "member": "ticks"] }

    func test_reopenFromOnEndAfterAReplaceReachesTheNewProvider() {
        let router = Router()
        SupportRetain.keep(router)
        let oldAdapter = SupportAdapter(tag: "old")
        let newAdapter = SupportAdapter(tag: "new")
        router.registerBinding(entry(oldAdapter))

        let reopened = SupportRecorder()
        let first = SupportRecorder()
        var reopenedId = ""
        _ = router.openStream(env: env, onNext: first.onNext, onEnd: { end in
            first.onEnd(end)
            // What a JS auto-reopen on CONTRACT_NOT_PROVIDED does.
            reopenedId = router.openStream(env: self.env, onNext: reopened.onNext, onEnd: reopened.onEnd)
        })
        supportWait { !first.values.isEmpty }

        router.registerBinding(entry(newAdapter))
        supportWait { reopened.values.count >= 5 }
        supportSettle(0.1)

        XCTAssertEqual(first.ends.first?["code"] as? String, "CONTRACT_NOT_PROVIDED")
        let strings = reopened.values.compactMap { $0 as? String }
        XCTAssertFalse(strings.isEmpty, "the reopened stream received nothing")
        XCTAssertTrue(strings.allSatisfy { $0.hasPrefix("new-") }, "the reopened stream got old provider values: \(strings.prefix(5))")
        XCTAssertEqual(newAdapter.counter.opened, 1, "the new provider must serve the reopened stream")
        supportWait { oldAdapter.counter.live == 0 }
        XCTAssertEqual(oldAdapter.counter.live, 0, "the old provider stream must stop")
        router.closeStream(streamId: reopenedId)
    }

    func test_twoConsumersOfOneBindingStillShareOneUpstream() {
        let router = Router()
        SupportRetain.keep(router)
        let adapter = SupportAdapter()
        router.registerBinding(entry(adapter))
        let a = SupportRecorder(), b = SupportRecorder()
        let aId = router.openStream(env: env, onNext: a.onNext, onEnd: a.onEnd)
        let bId = router.openStream(env: env, onNext: b.onNext, onEnd: b.onEnd)
        supportWait { !a.values.isEmpty && !b.values.isEmpty }
        XCTAssertEqual(adapter.counter.opened, 1)
        router.closeStream(streamId: aId)
        router.closeStream(streamId: bId)
    }
}
