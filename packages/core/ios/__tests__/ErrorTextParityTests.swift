// ErrorTextParityTests.swift
// Error texts match Android's Router.kt / OutboundCallerImpl.kt /
// BridgeKitException.kt for the same condition.

import XCTest

@testable import BridgeKit

final class ErrorTextParityTests: XCTestCase {

    private static let contractId = "bridgekit.errors"

    /// A plain Swift error: not LocalizedError, so localizedDescription would be
    /// Foundation's generic "The operation couldn't be completed" text.
    private struct DiskFull: Error, CustomStringConvertible {
        var description: String { "disk full" }
    }

    private func router(_ configure: (SupportAdapter) -> Void) -> Router {
        let router = Router()
        SupportRetain.keep(router)
        let adapter = SupportAdapter()
        configure(adapter)
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: adapter))
        return router
    }

    private var env: [String: Any?] { ["contractId": Self.contractId, "member": "m"] }

    func test_providerErrorUsesTheErrorsDescription() {
        let r = router { $0.invokeHandler = { _, _ in throw DiskFull() } }
        let done = expectation(description: "done")
        var result: [String: Any?] = [:]
        r.invoke(env: env) { result = $0; done.fulfill() }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(result["code"] as? String, "PROVIDER_ERROR")
        XCTAssertEqual(result["message"] as? String, "DiskFull: disk full")
    }

    func test_aFoundationErrorUsesItsLocalizedDescription() {
        let r = router { $0.invokeHandler = { _, _ in
            throw NSError(domain: "Net", code: 1, userInfo: [NSLocalizedDescriptionKey: "network down"])
        } }
        let done = expectation(description: "done")
        var result: [String: Any?] = [:]
        r.invoke(env: env) { result = $0; done.fulfill() }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(result["message"] as? String, "NSError: network down")
    }

    func test_syncProviderErrorUsesTheErrorsDescription() {
        let r = router { $0.syncHandler = { _, _ in throw DiskFull() } }
        let result = r.invokeSync(env: env)
        XCTAssertEqual(result["message"] as? String, "Sync call failed: DiskFull: disk full")
    }

    func test_streamProviderErrorUsesTheErrorsDescription() {
        let router = Router()
        SupportRetain.keep(router)
        final class Failing: InboundContractAdapter {
            var stateInitials: [String: Any?] { [:] }
            func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
            func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
            func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
                AsyncThrowingStream { $0.finish(throwing: DiskFull()) }
            }
        }
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: Failing()))
        let r = SupportRecorder()
        _ = router.openStream(env: env, onNext: r.onNext, onEnd: r.onEnd)
        supportWait { !r.ends.isEmpty }
        XCTAssertEqual(r.ends.first?["message"] as? String, "disk full")
    }

    func test_nativeToJsTimeoutNamesMemberContractAndScope() async {
        let router = Router()
        SupportRetain.keep(router)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())  // JS never answers
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .feature("cart"), router: router, callTimeoutMs: 50)
        do {
            _ = try await caller.invoke(member: "getThing", payload: nil)
            XCTFail("expected a timeout")
        } catch let e as BridgeKitError {
            XCTAssertEqual(e.code, "TIMEOUT")
            XCTAssertEqual(e.message, "JS call to 'getThing' on '\(Self.contractId)' timed out after 50ms")
            XCTAssertEqual(e.member, "getThing")
            XCTAssertEqual(e.scope, .feature("cart"))
            XCTAssertEqual(e.description, "TIMEOUT: JS call to 'getThing' on '\(Self.contractId)' timed out after 50ms [contract=\(Self.contractId), member=getThing, scope=feature:cart]")
        } catch {
            XCTFail("unexpected \(error)")
        }
    }

    func test_anEnvelopeWithoutCodeIsAProviderError() {
        let e = BridgeKitError.fromEnvelope(["ok": false, "member": "m", "scope": ["kind": "global"]], contractId: Self.contractId)
        XCTAssertEqual(e.code, "PROVIDER_ERROR")
        XCTAssertEqual(e.message, "Unknown bridgekit error")
        XCTAssertEqual(e.contractId, Self.contractId)
        XCTAssertEqual(e.member, "m")
        XCTAssertEqual(e.scope, .global)
    }

    func test_jsToNativeTimeoutText() {
        let router = Router(callTimeoutMs: 50)
        SupportRetain.keep(router)
        let adapter = SupportAdapter()
        adapter.invokeHandler = { _, _ in try await Task.sleep(nanoseconds: 2_000_000_000); return nil }
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.contractId), scope: .global, adapter: adapter))
        let done = expectation(description: "done")
        var result: [String: Any?] = [:]
        router.invoke(env: env) { result = $0; done.fulfill() }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(result["code"] as? String, "TIMEOUT")
        XCTAssertEqual(result["message"] as? String, "Call to 'm' on '\(Self.contractId)' timed out after 50ms")
    }

    func test_decodeFailureTextForInvokeAndInvokeSync() {
        let decode = BridgeKitDecodeError(field: "x", expectedType: "Int")
        let r = router {
            $0.invokeHandler = { _, _ in throw decode }
            $0.syncHandler = { _, _ in throw decode }
        }
        let expected = "Decode failed for 'm' on '\(Self.contractId)': \(decode.description)"
        let done = expectation(description: "done")
        var result: [String: Any?] = [:]
        r.invoke(env: env) { result = $0; done.fulfill() }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(result["code"] as? String, "VALIDATION_FAILED")
        XCTAssertEqual(result["message"] as? String, expected)
        let sync = r.invokeSync(env: env)
        XCTAssertEqual(sync["code"] as? String, "VALIDATION_FAILED")
        XCTAssertEqual(sync["message"] as? String, expected)
    }

    func test_reloadText() async {
        let router = Router()
        SupportRetain.keep(router)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        let caller = OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: router, callTimeoutMs: 5_000)
        let call = Task { () -> Error? in
            do { _ = try await caller.invoke(member: "getThing", payload: nil); return nil } catch { return error }
        }
        try? await Task.sleep(nanoseconds: 100_000_000)
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        let error = await call.value as? BridgeKitError
        XCTAssertEqual(error?.code, "BRIDGE_NOT_READY")
        XCTAssertEqual(error?.message, "JS runtime reloaded while the call to 'getThing' on '\(Self.contractId)' was in flight")
    }
}
