// StreamDecodeFailureTests.swift
// Parity with Android: a decode failure inside a native-provided stream ends it
// with a VALIDATION_FAILED terminal, "Decode failed for '<m>' on '<c>': <text>",
// with contractId, member and the scope map, like invoke and invokeSync.

import XCTest

@testable import BridgeKit

final class StreamDecodeFailureTests: XCTestCase {

    private static let contractId = "bridgekit.stream-decode"

    private final class DecodeFailingAdapter: InboundContractAdapter {
        var stateInitials: [String: Any?] { [:] }
        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            AsyncThrowingStream { continuation in
                continuation.yield(1)
                continuation.finish(throwing: BridgeKitDecodeError(path: "since", expectedType: "Double", actualValue: "yesterday"))
            }
        }
    }

    func test_aDecodeFailureMidStreamEndsWithValidationFailed() {
        let router = Router()
        SupportRetain.keep(router)
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .feature("cart"), adapter: DecodeFailingAdapter()))
        let r = SupportRecorder()
        _ = router.openStream(
            env: ["contractId": Self.contractId, "member": "ticks", "scope": ["kind": "feature", "feature": "cart"]],
            onNext: r.onNext, onEnd: r.onEnd
        )
        supportWait { !r.ends.isEmpty }

        XCTAssertEqual(r.values.compactMap { $0 as? Int }, [1], "values before the failure are delivered")
        XCTAssertEqual(r.ends.count, 1)
        let end = r.ends.first ?? [:]
        XCTAssertEqual(end["ok"] as? Bool, false)
        XCTAssertEqual(end["code"] as? String, "VALIDATION_FAILED")
        XCTAssertEqual(
            end["message"] as? String,
            "Decode failed for 'ticks' on '\(Self.contractId)': Missing or wrong-typed value at 'since' (expected Double, got String)"
        )
        XCTAssertEqual(end["contractId"] as? String, Self.contractId)
        XCTAssertEqual(end["member"] as? String, "ticks")
        XCTAssertEqual(end["scope"] as? [String: String], ["kind": "feature", "feature": "cart"])
    }
}
