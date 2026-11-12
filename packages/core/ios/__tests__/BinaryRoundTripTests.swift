// BinaryRoundTripTests.swift
// DSL-01: `t.binary()` crosses the wire as a Base64 string by design. These pin
// what the engine does with it through invoke and state, using the exact decode
// and encode the CLI generates (swift-codec.ts):
//   decode: Data(base64Encoded: <String>) ?? bridgeKitThrow(... "Data" ...)
//   encode: <Data>.base64EncodedString()

import XCTest

@testable import BridgeKit

final class BinaryRoundTripTests: XCTestCase {

    private static let contractId = "bridgekit.binary"

    /// Generated-adapter shape for `echo(blob: t.binary()) -> t.binary()`: the
    /// provider gets Data and returns its bytes reversed.
    private final class BinaryAdapter: InboundContractAdapter {
        var received: [Data] = []
        var stateInitials: [String: Any?] { ["avatar": Data([1, 2, 3]).base64EncodedString()] }
        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? {
            try invokeSync(member: member, payload: payload)
        }
        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? {
            let raw = payload?["blob"] ?? nil
            let data: Data = try (Data(base64Encoded: try ((raw as? String) ?? bridgeKitThrow(path: "blob", expectedType: "Data", actualValue: raw)))
                ?? bridgeKitThrow(path: "blob", expectedType: "Data", actualValue: raw))
            received.append(data)
            return Data(data.reversed()).base64EncodedString()
        }
        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            AsyncThrowingStream { $0.finish() }
        }
    }

    private func setUp() -> (Router, BinaryAdapter) {
        let router = Router()
        SupportRetain.keep(router)
        let adapter = BinaryAdapter()
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: adapter))
        return (router, adapter)
    }

    private func invoke(_ router: Router, blob: Any?) -> [String: Any?] {
        let done = expectation(description: "done")
        var result: [String: Any?] = [:]
        router.invoke(env: ["contractId": Self.contractId, "member": "echo", "payload": ["blob": blob]]) {
            result = $0; done.fulfill()
        }
        wait(for: [done], timeout: 2)
        return result
    }

    func test_everyByteValueRoundTripsThroughInvoke() {
        let (router, adapter) = setUp()
        let bytes = Data((0...255).map { UInt8($0) })
        let result = invoke(router, blob: bytes.base64EncodedString())
        XCTAssertEqual(result["ok"] as? Bool, true)
        XCTAssertEqual(adapter.received.first, bytes, "the provider gets the exact bytes")
        let back = (result["value"] as? String).flatMap { Data(base64Encoded: $0) }
        XCTAssertEqual(back, Data(bytes.reversed()), "the result is Base64 of the returned bytes")
    }

    func test_emptyBinaryRoundTrips() {
        let (router, adapter) = setUp()
        let result = invoke(router, blob: "")
        XCTAssertEqual(result["ok"] as? Bool, true)
        XCTAssertEqual(adapter.received.first, Data())
        XCTAssertEqual(result["value"] as? String, "")
    }

    func test_syncInvokeRoundTripsToo() {
        let (router, adapter) = setUp()
        let bytes = Data([0, 0xFF, 0x10])
        let result = router.invokeSync(env: ["contractId": Self.contractId, "member": "echo", "payload": ["blob": bytes.base64EncodedString()]])
        XCTAssertEqual(adapter.received.first, bytes)
        XCTAssertEqual(result["value"] as? String, Data(bytes.reversed()).base64EncodedString())
    }

    func test_invalidBase64IsValidationFailed() {
        let (router, _) = setUp()
        XCTAssertEqual(invoke(router, blob: "not base64!")["code"] as? String, "VALIDATION_FAILED")
        XCTAssertEqual(invoke(router, blob: 42)["code"] as? String, "VALIDATION_FAILED")
    }

    /// Finding: Foundation's Data(base64Encoded:) requires padding, so an unpadded
    /// string ("AQ" for [0x01]) is VALIDATION_FAILED on iOS. JS always sends padded
    /// Base64, but java.util.Base64 on Android accepts unpadded input.
    func test_unpaddedBase64IsRejectedOnIOS() {
        let (router, _) = setUp()
        XCTAssertEqual(invoke(router, blob: "AQ")["code"] as? String, "VALIDATION_FAILED")
        XCTAssertEqual(invoke(router, blob: "AQ==")["ok"] as? Bool, true)
    }

    func test_binaryStateStaysTheSameBase64String() {
        let (router, _) = setUp()
        let read = router.stateRead(env: ["contractId": Self.contractId, "member": "avatar"])
        let v = ((read["value"] as? [String: Any?])?["v"] ?? nil) as? String
        XCTAssertEqual(v.flatMap { Data(base64Encoded: $0) }, Data([1, 2, 3]))

        // JS-owned binary state: what JS writes is read back unchanged, as a String.
        let jsContract = "bridgekit.binary-js"
        let blob = Data((0...255).map { UInt8($0) }).base64EncodedString()
        _ = router.stateWrite(env: ["contractId": jsContract, "member": "file", "payload": ["v": blob]])
        let back = router.stateRead(env: ["contractId": jsContract, "member": "file"])
        let stored = (back["value"] as? [String: Any?])?["v"] ?? nil
        XCTAssertEqual(stored as? String, blob)
    }
}
