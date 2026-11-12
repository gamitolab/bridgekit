// DiagnosticsTests.swift
// RT-IOS-01: iOS BridgeKitDiagnostics with the Android surface: dev tracing flag,
// counters (calls, errors, stream drops, fire failures, seam encode failures),
// dumpCounters()/reset(), the counters in Router.dump(), and seam encode failures
// routed here instead of print.

import XCTest

@testable import BridgeKit

final class DiagnosticsTests: XCTestCase {

    private static let contractId = "bridgekit.diag"

    override func setUp() {
        super.setUp()
        BridgeKitDiagnostics.reset()
    }

    override func tearDown() {
        BridgeKitDiagnostics.devTracing = false
        BridgeKitDiagnostics.traceSinkForTesting = nil
        super.tearDown()
    }

    private func router(failing: Bool = false) -> Router {
        let router = Router()
        SupportRetain.keep(router)
        let adapter = SupportAdapter()
        adapter.invokeHandler = { _, _ in if failing { throw SupportFailure() }; return 1 }
        adapter.syncHandler = { _, _ in if failing { throw SupportFailure() }; return 1 }
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: adapter))
        return router
    }

    private func invoke(_ router: Router) {
        let done = expectation(description: "done")
        router.invoke(env: ["contractId": Self.contractId, "member": "m"]) { _ in done.fulfill() }
        wait(for: [done], timeout: 2)
    }

    func test_callsAndErrorsAreCounted() {
        let ok = router()
        invoke(ok)
        _ = ok.invokeSync(env: ["contractId": Self.contractId, "member": "m"])
        XCTAssertEqual(BridgeKitDiagnostics.callCount, 2)
        XCTAssertEqual(BridgeKitDiagnostics.errorCount, 0)

        let failing = router(failing: true)
        invoke(failing)
        _ = failing.invokeSync(env: ["contractId": Self.contractId, "member": "m"])
        XCTAssertEqual(BridgeKitDiagnostics.callCount, 4)
        XCTAssertEqual(BridgeKitDiagnostics.errorCount, 2)
    }

    func test_nativeToJsInvokesAreCounted() async {
        let router = Router()
        SupportRetain.keep(router)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onInvoke: { env, done in
            if env["member"] as? String == "bad" {
                done(["ok": false, "code": "PROVIDER_ERROR", "message": "no"], nil)
            } else {
                done(["ok": true, "value": 1], nil)
            }
        }))
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router)
        _ = try? await caller.invoke(member: "good", payload: nil)
        _ = try? await caller.invoke(member: "bad", payload: nil)
        XCTAssertEqual(BridgeKitDiagnostics.callCount, 2)
        XCTAssertEqual(BridgeKitDiagnostics.errorCount, 1)
    }

    func test_aFailedFireIsCounted() {
        let router = Router(readinessTimeoutMs: 30)
        SupportRetain.keep(router)
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router, readinessTimeoutMs: 30)
        caller.fire(member: "ping", payload: nil)  // no JS dispatcher: fails
        supportWait { BridgeKitDiagnostics.fireFailCount == 1 }
        XCTAssertEqual(BridgeKitDiagnostics.fireFailCount, 1)
    }

    func test_seamEncodeFailuresAreCountedAndTraced() {
        var lines: [String] = []
        BridgeKitDiagnostics.devTracing = true
        BridgeKitDiagnostics.traceSinkForTesting = { lines.append($0) }
        struct Bad: Error {}
        SeamEncoding.reportFailure(context: "stream value", error: Bad())
        XCTAssertEqual(BridgeKitDiagnostics.seamEncodeFailureCount, 1)
        XCTAssertEqual(lines.count, 1)
        XCTAssertTrue(lines.first?.contains("SEAM_ENCODE_FAILED") == true, "\(lines)")
    }

    func test_decodeFailuresReportedByGeneratedCodeAreCountedAndTraced() {
        var lines: [String] = []
        BridgeKitDiagnostics.devTracing = true
        BridgeKitDiagnostics.traceSinkForTesting = { lines.append($0) }
        bridgeKitReportDecodeError(BridgeKitDecodeError(field: "status", expectedType: "String"), context: "state.status")
        XCTAssertEqual(BridgeKitDiagnostics.decodeFailureCount, 1)
        XCTAssertEqual(lines.count, 1)
        XCTAssertTrue(lines.first?.hasPrefix("decode||state.status||VALIDATION_FAILED|") == true, "\(lines)")
    }

    func test_tracingIsOffUnlessEnabled() {
        var lines: [String] = []
        BridgeKitDiagnostics.devTracing = false
        BridgeKitDiagnostics.traceSinkForTesting = { lines.append($0) }
        invoke(router())
        XCTAssertTrue(lines.isEmpty)

        BridgeKitDiagnostics.devTracing = true
        invoke(router())
        XCTAssertEqual(lines.count, 1)
        // op|contract|member|scope|code|durMs|epoch, as on Android.
        let fields = lines.first?.split(separator: "|", omittingEmptySubsequences: false) ?? []
        XCTAssertEqual(fields.count, 7, "\(lines)")
        XCTAssertEqual(fields.first, "invoke")
        XCTAssertEqual(fields.dropFirst().first, Substring(Self.contractId))
        XCTAssertEqual(fields.dropFirst(4).first, "OK")
    }

    func test_dumpIncludesTheCounters() {
        BridgeKitDiagnostics.recordDrop()
        XCTAssertEqual(BridgeKitDiagnostics.dumpCounters(), "calls=0 errors=0 drops=1 fireFailures=0 seamEncodeFailures=0 decodeFailures=0")
        XCTAssertTrue(router().dump().contains("calls=0 errors=0 drops=1 fireFailures=0 seamEncodeFailures=0 decodeFailures=0"))
        BridgeKitDiagnostics.reset()
        XCTAssertEqual(BridgeKitDiagnostics.dropCount, 0)
    }
}
