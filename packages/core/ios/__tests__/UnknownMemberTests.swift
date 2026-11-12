// UnknownMemberTests.swift
// A call to a member the provider does not have yields METHOD_NOT_FOUND for
// invoke, invokeSync and streams (terminal), never PROVIDER_ERROR or
// VALIDATION_FAILED or a silently completed stream. Same rule as Android.

import XCTest

@testable import BridgeKit

final class UnknownMemberTests: XCTestCase {

    private static let contractId = "bridgekit.unknown"

    private final class TestDefinition: AnyBridgeContractDefinition {
        let id = UnknownMemberTests.contractId
        let contractHash = "test-hash"
        let memberHashes: [String: String] = [:]
    }

    /// Behaves like a generated adapter that knows no members at all.
    private final class NoMembersAdapter: InboundContractAdapter {
        var stateInitials: [String: Any?] { [:] }
        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? {
            throw BridgeUnknownMemberError(member: member)
        }
        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? {
            throw BridgeUnknownMemberError(member: member)
        }
        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            AsyncThrowingStream { $0.finish(throwing: BridgeUnknownMemberError(member: member)) }
        }
        func stateSources() -> [String: BridgeStateSource] { [:] }
    }

    private static var retained: [Router] = []

    private func makeRouter() -> Router {
        let router = Router()
        router.registerBinding(BindingEntry(definition: TestDefinition(), scope: .global, adapter: NoMembersAdapter()))
        Self.retained.append(router)
        return router
    }

    private var env: [String: Any?] { ["contractId": Self.contractId, "member": "nope"] }

    func test_invokeOfAnUnknownMemberIsMethodNotFound() {
        let router = makeRouter()
        let done = expectation(description: "complete")
        var result: [String: Any?] = [:]
        router.invoke(env: env) { result = $0; done.fulfill() }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(result["code"] as? String, "METHOD_NOT_FOUND")
        XCTAssertEqual(result["message"] as? String, "Unknown member 'nope' on '\(Self.contractId)': Unknown member: nope")
        XCTAssertEqual(result["member"] as? String, "nope")
    }

    func test_invokeSyncOfAnUnknownMemberIsMethodNotFound() {
        let result = makeRouter().invokeSync(env: env)
        XCTAssertEqual(result["code"] as? String, "METHOD_NOT_FOUND")
        // Exact Android text (Router.kt + the generated "Unknown sync member: <m>" sentinel).
        XCTAssertEqual(result["message"] as? String, "No sync method 'nope' in contract '\(Self.contractId)': Unknown sync member: nope")
    }

    func test_streamOfAnUnknownMemberEndsWithMethodNotFound() {
        let router = makeRouter()
        let ended = expectation(description: "end")
        var end: [String: Any?] = [:]
        _ = router.openStream(env: env, onNext: { _ in XCTFail("no values expected") }, onEnd: { end = $0; ended.fulfill() })
        wait(for: [ended], timeout: 2)
        XCTAssertEqual(end["ok"] as? Bool, false)
        XCTAssertEqual(end["code"] as? String, "METHOD_NOT_FOUND")
        XCTAssertEqual(end["message"] as? String, "Unknown member 'nope' on '\(Self.contractId)': Unknown member: nope")
        XCTAssertEqual(end["member"] as? String, "nope")
    }
}
