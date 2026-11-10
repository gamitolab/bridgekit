// ProviderDispatchTests.swift
// provide(..., dispatch: .main): fire methods and stream factories run on the
// main thread, so hosts stop wrapping every fire method in a manual hop.
// `.engine` keeps today's behaviour. Sync members are never hopped (a sync JS
// call waiting on the main thread could deadlock). State is unaffected.

import XCTest

@testable import BridgeKit

final class ProviderDispatchTests: XCTestCase {

    private final class TestDefinition: AnyBridgeContractDefinition {
        let id: String
        let contractHash = "test-hash"
        let memberHashes: [String: String] = [:]
        init(id: String) { self.id = id }
    }

    private final class Seen {
        private let lock = NSLock()
        private var map: [String: Bool] = [:]
        func record(_ key: String) {
            let onMain = Thread.isMainThread
            lock.lock(); map[key] = onMain; lock.unlock()
        }
        subscript(_ key: String) -> Bool? { lock.lock(); defer { lock.unlock() }; return map[key] }
    }

    @MainActor private final class MainHost {
        func ask() async -> Bool { Thread.isMainThread }
    }

    /// Shaped like a generated inbound adapter: fire members go through
    /// `bridgeKitDispatch`, stream factories are called synchronously inside
    /// openStream, sync members are plain calls.
    private final class ThreadAdapter: InboundContractAdapter {
        let seen = Seen()
        let mainHost: MainHost
        init(mainHost: MainHost) { self.mainHost = mainHost }

        var stateInitials: [String: Any?] { [:] }

        func invoke(member: String, payload: [String: Any?]?) async throws -> Any? {
            switch member {
            case "fire":
                try await bridgeKitDispatch { self.seen.record("fire") }
                return nil
            case "mainActorQuery":
                return await mainHost.ask()
            case "plainAsync":
                return try await plainAsync()
            default:
                return nil
            }
        }

        /// A plain nonisolated async provider method: where its body runs is
        /// Swift's decision (SE-0338), so tests assert only that it completes.
        private func plainAsync() async throws -> String { "plain" }

        func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? {
            seen.record("sync")
            return true
        }

        func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
            seen.record("streamFactory")
            return AsyncThrowingStream { $0.yield(1); $0.finish() }
        }
    }

    private let contractId = "bridgekit.test-dispatch"

    @MainActor
    private func provide(_ router: Router, dispatch: BridgeDispatch) -> ThreadAdapter {
        let adapter = ThreadAdapter(mainHost: MainHost())
        router.registerBinding(BindingEntry(
            definition: TestDefinition(id: contractId), scope: .global, adapter: adapter, dispatch: dispatch
        ))
        return adapter
    }

    private func invoke(_ router: Router, _ member: String) -> [String: Any?] {
        let done = expectation(description: "invoke \(member)")
        var result: [String: Any?] = [:]
        router.invoke(env: ["contractId": contractId, "member": member]) { env in
            result = env
            done.fulfill()
        }
        wait(for: [done], timeout: 3)
        return result
    }

    private func openStream(_ router: Router) {
        let ended = expectation(description: "stream ended")
        _ = router.openStream(
            env: ["contractId": contractId, "member": "ticks"],
            onNext: { _ in },
            onEnd: { _ in ended.fulfill() }
        )
        wait(for: [ended], timeout: 3)
    }

    // MARK: - .main

    @MainActor
    func test_mainRunsFireMethodsOnTheMainThread() {
        let router = Router()
        let adapter = provide(router, dispatch: .main)
        XCTAssertEqual(invoke(router, "fire")["ok"] as? Bool, true)
        XCTAssertEqual(adapter.seen["fire"], true)
    }

    @MainActor
    func test_mainRunsStreamFactoriesOnTheMainThread() {
        let router = Router()
        let adapter = provide(router, dispatch: .main)
        openStream(router)
        XCTAssertEqual(adapter.seen["streamFactory"], true)
    }

    /// Proves only that a `@MainActor` async witness works under `.main` without
    /// deadlocking; it would also pass under `.engine`. Whether a plain async body
    /// stays on main depends on the host's isolation, not on the engine (SE-0338).
    @MainActor
    func test_mainRunsMainActorAsyncMethodsWithoutDeadlock() {
        let router = Router()
        _ = provide(router, dispatch: .main)
        let env = invoke(router, "mainActorQuery")
        XCTAssertEqual(env["value"] as? Bool, true)
    }

    @MainActor
    func test_mainStartsPlainAsyncMethodsFromTheMainActor() {
        let router = Router()
        _ = provide(router, dispatch: .main)
        var entries: [Bool] = []
        Router.mainActorEntryHookForTesting = { entries.append(Thread.isMainThread) }
        defer { Router.mainActorEntryHookForTesting = nil }
        let env = invoke(router, "plainAsync")
        XCTAssertEqual(env["value"] as? String, "plain")
        XCTAssertEqual(entries, [true], "the call is started from the main actor")
        // The body's thread is deliberately not asserted: not guaranteed in Swift.
    }

    @MainActor
    func test_engineNeverEntersThroughTheMainActor() {
        let router = Router()
        _ = provide(router, dispatch: .engine)
        var entries = 0
        Router.mainActorEntryHookForTesting = { entries += 1 }
        defer { Router.mainActorEntryHookForTesting = nil }
        let env = invoke(router, "plainAsync")
        XCTAssertEqual(env["value"] as? String, "plain")
        XCTAssertEqual(entries, 0)
    }

    @MainActor
    func test_mainNeverHopsSyncMembers() {
        let router = Router()
        let adapter = provide(router, dispatch: .main)
        let done = expectation(description: "sync from the JS thread")
        DispatchQueue.global().async {
            let env = router.invokeSync(env: ["contractId": self.contractId, "member": "read"])
            XCTAssertEqual(env["ok"] as? Bool, true)
            done.fulfill()
        }
        wait(for: [done], timeout: 3)
        XCTAssertEqual(adapter.seen["sync"], false, "a sync member runs where it is called")
    }

    // MARK: - .engine (default) unchanged

    @MainActor
    func test_engineKeepsFireMethodsOffTheMainThread() {
        let router = Router()
        let adapter = provide(router, dispatch: .engine)
        _ = invoke(router, "fire")
        XCTAssertEqual(adapter.seen["fire"], false)
    }

    @MainActor
    func test_engineKeepsStreamFactoriesOffTheMainThread() {
        let router = Router()
        let adapter = provide(router, dispatch: .engine)
        openStream(router)
        XCTAssertEqual(adapter.seen["streamFactory"], false)
    }

    func test_bindingEntryDefaultsToEngine() {
        let entry = BindingEntry(
            definition: TestDefinition(id: contractId), scope: .global,
            adapter: ThreadAdapter(mainHost: MainActor.assumeIsolated { MainHost() })
        )
        XCTAssertEqual(entry.dispatch, .engine)
    }

    func test_dispatchHelperOutsideAnEngineCallRunsInline() async throws {
        let onMain = try await bridgeKitDispatch { Thread.isMainThread }
        XCTAssertFalse(onMain)
    }
}
