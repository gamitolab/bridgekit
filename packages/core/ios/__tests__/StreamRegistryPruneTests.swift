// StreamRegistryPruneTests.swift
// B-20: a binding forgets a stream once it ended (on its own, by error, or by
// closeStream), so its registry does not grow for the binding's lifetime.
// B-21: stream error terminals carry the same scope map as every other envelope.

import XCTest

@testable import BridgeKit

final class StreamRegistryPruneTests: XCTestCase {

    private static let contractId = "bridgekit.prune"

    private func setUp(_ adapter: SupportAdapter, scope: Scope = .global) -> (Router, BindingEntry) {
        let router = Router()
        SupportRetain.keep(router)
        let entry = BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: scope, adapter: adapter)
        router.registerBinding(entry)
        return (router, entry)
    }

    private func open(_ router: Router, _ recorder: SupportRecorder, scope: [String: Any?]? = nil) -> String {
        var env: [String: Any?] = ["contractId": Self.contractId, "member": "ticks"]
        if let scope { env["scope"] = scope }
        return router.openStream(env: env, onNext: recorder.onNext, onEnd: recorder.onEnd)
    }

    private func count(_ router: Router, _ entry: BindingEntry) -> Int {
        router.lock.lock(); defer { router.lock.unlock() }
        return entry.streamJobCount
    }

    func test_aStreamThatEndsOnItsOwnIsForgotten() {
        let adapter = SupportAdapter()
        adapter.streamLimit = 2
        let (router, entry) = setUp(adapter)
        for _ in 0..<5 {
            let r = SupportRecorder()
            _ = open(router, r)
            supportWait { !r.ends.isEmpty }
        }
        supportWait { self.count(router, entry) == 0 }
        XCTAssertEqual(count(router, entry), 0)
    }

    func test_aStreamClosedByJsIsForgotten() {
        let (router, entry) = setUp(SupportAdapter())
        let r = SupportRecorder()
        let id = open(router, r)
        supportWait { !r.values.isEmpty }
        router.closeStream(streamId: id)
        XCTAssertEqual(count(router, entry), 0)
    }

    func test_streamErrorTerminalCarriesTheEnvelopeScopeMap() {
        let adapter = SupportAdapter()
        adapter.streamError = true
        let (router, _) = setUp(adapter, scope: .feature("cart"))
        let r = SupportRecorder()
        _ = open(router, r, scope: ["kind": "feature", "feature": "cart"])
        supportWait { !r.ends.isEmpty }
        let end = r.ends.first ?? [:]
        XCTAssertEqual(end["code"] as? String, "PROVIDER_ERROR")
        XCTAssertEqual(end["scope"] as? [String: String], ["kind": "feature", "feature": "cart"])
    }
}
