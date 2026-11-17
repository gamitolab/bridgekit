// EngineCountersTests.swift
// Parity with Android's EngineCounters: each Router counts its own calls, errors,
// drops, fire failures and decode failures, and Router.dump() prints them as
// `calls=<n> errors=<n> drops=<n> fireFailures=<n> decodeFailures=<n>`.
// decodeFailures = calls whose result is VALIDATION_FAILED (JS->native invoke and
// invokeSync); native->JS invokes count in calls/errors only.

import XCTest

@testable import BridgeKit

final class EngineCountersTests: XCTestCase {

    private static let contractId = "bridgekit.counters"

    private func router() -> Router {
        let router = Router(readinessTimeoutMs: 30)
        SupportRetain.keep(router)
        let adapter = SupportAdapter()
        adapter.invokeHandler = { member, _ in
            if member == "bad" { throw BridgeKitDecodeError(field: "x", expectedType: "Int") }
            return 1
        }
        adapter.syncHandler = { member, _ in
            if member == "boom" { throw SupportFailure() }
            return 1
        }
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: adapter))
        return router
    }

    private func invoke(_ router: Router, _ member: String) {
        let done = expectation(description: member)
        router.invoke(env: ["contractId": Self.contractId, "member": member]) { _ in done.fulfill() }
        wait(for: [done], timeout: 2)
    }

    private func line(_ router: Router) -> String? {
        router.dump().split(separator: "\n").map(String.init).first { $0.hasPrefix("calls=") }
    }

    func test_dumpPrintsThisRoutersCountersInAndroidsFormat() {
        let r = router()
        invoke(r, "good")
        invoke(r, "bad")                                                   // VALIDATION_FAILED
        _ = r.invokeSync(env: ["contractId": Self.contractId, "member": "boom"])  // PROVIDER_ERROR
        XCTAssertEqual(line(r), "calls=3 errors=2 drops=0 fireFailures=0 decodeFailures=1")
    }

    func test_nativeToJsCallsAndFireFailuresCountOnTheirRouter() async {
        let r = router()
        _ = r.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onInvoke: { env, done in
            done(env["member"] as? String == "bad"
                 ? ["ok": false, "code": "VALIDATION_FAILED", "message": "no"]
                 : ["ok": true, "value": 1], nil)
        }))
        let caller = OutboundCallerImpl(contractId: "bridgekit.js", scope: .global, router: r)
        _ = try? await caller.invoke(member: "good", payload: nil)
        _ = try? await caller.invoke(member: "bad", payload: nil)
        XCTAssertEqual(line(r), "calls=2 errors=1 drops=0 fireFailures=0 decodeFailures=0")

        let offline = Router(readinessTimeoutMs: 30)
        SupportRetain.keep(offline)
        OutboundCallerImpl(contractId: "bridgekit.js", scope: .global, router: offline, readinessTimeoutMs: 30)
            .fire(member: "ping", payload: nil)
        for _ in 0..<100 where line(offline)?.contains("fireFailures=1") != true {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(line(offline), "calls=1 errors=1 drops=0 fireFailures=1 decodeFailures=0")
    }

    func test_dropsCountOnTheRouterThatDroppedThem() {
        final class Burst: InboundContractAdapter {
            var stateInitials: [String: Any?] { [:] }
            func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
            func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
            func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
                AsyncThrowingStream { c in for i in 0..<500 { c.yield(i) }; c.finish() }
            }
        }
        let r = Router()
        SupportRetain.keep(r)
        let other = router()
        r.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: Burst()))
        let lock = NSLock()
        var received = 0
        var ended = false
        _ = r.openStream(env: ["contractId": Self.contractId, "member": "burst"],
                         onNext: { _ in usleep(1_000); lock.lock(); received += 1; lock.unlock() },
                         onEnd: { _ in lock.lock(); ended = true; lock.unlock() })
        supportWait(timeout: 10) { lock.lock(); defer { lock.unlock() }; return ended }
        lock.lock(); let got = received; lock.unlock()
        XCTAssertEqual(line(r), "calls=0 errors=0 drops=\(500 - got) fireFailures=0 decodeFailures=0")
        XCTAssertEqual(line(other), "calls=0 errors=0 drops=0 fireFailures=0 decodeFailures=0")
    }
}
