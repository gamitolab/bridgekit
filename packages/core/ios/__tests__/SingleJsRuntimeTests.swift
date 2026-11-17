// SingleJsRuntimeTests.swift
// B-22: one JS runtime per process. A second dispatcher connecting replaces the
// first: nothing belonging to the first runtime can call into it afterwards, and
// nothing it still sends (old epoch) takes effect. No multi-runtime support.

import XCTest

@testable import BridgeKit

final class SingleJsRuntimeTests: XCTestCase {

    private static let native = "bridgekit.native-api"
    private static let jsApi = "bridgekit.js-api"

    /// Everything that reaches one fake JS runtime.
    private final class FakeRuntime {
        private let lock = NSLock()
        private(set) var events: [String] = []
        func record(_ e: String) { lock.lock(); events.append(e); lock.unlock() }
        var count: Int { lock.lock(); defer { lock.unlock() }; return events.count }
        func callbacks() -> JsDispatcherCallbacks {
            supportCallbacks(
                onInvoke: { env, done in self.record("invoke \(env["member"] as? String ?? "")"); done(["ok": true, "value": 1], nil) },
                onStreamOpen: { _ in self.record("streamOpen") },
                onStreamClose: { _ in self.record("streamClose") },
                onStateWrite: { env in self.record("stateWrite \(env["op"] as? String ?? "")") }
            )
        }
    }

    func test_aSecondRuntimeConnectingCutsTheFirstOneOff() async {
        let router = Router(readinessTimeoutMs: 100)
        SupportRetain.keep(router)
        let adapter = SupportAdapter()
        adapter.initials = ["count": 0]
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: Self.native), scope: .global, adapter: adapter))

        // Runtime A connects, provides a JS contract, observes state, opens a stream.
        let a = FakeRuntime()
        let epochA = (router.connectDispatcher(epochInfo: [:], callbacks: a.callbacks())["epoch"] as? Int64) ?? 1
        _ = router.stateWrite(env: ["op": "provide", "contractId": Self.jsApi, "scope": ["kind": "global"], "epoch": epochA])
        let observedByA = SupportRecorder()
        _ = router.stateObserve(env: ["contractId": Self.native, "member": "count"], onChange: observedByA.onNext)
        let streamOfA = SupportRecorder()
        _ = router.openStream(env: ["contractId": Self.native, "member": "ticks", "epoch": epochA],
                              onNext: streamOfA.onNext, onEnd: streamOfA.onEnd)
        await supportWaitAsync { !streamOfA.values.isEmpty }
        XCTAssertFalse(streamOfA.values.isEmpty, "precondition: A's stream is flowing")
        let callerBefore = OutboundCallerImpl(contractId: Self.jsApi, scope: .global, router: router)
        _ = try? await callerBefore.invoke(member: "before", payload: nil)
        XCTAssertTrue(a.events.contains("invoke before"), "precondition: A is reachable before the swap")
        XCTAssertTrue(router.isProvided(contractId: Self.jsApi, scope: .global))

        // Runtime B connects.
        let b = FakeRuntime()
        let epochB = (router.connectDispatcher(epochInfo: [:], callbacks: b.callbacks())["epoch"] as? Int64) ?? 2
        XCTAssertGreaterThan(epochB, epochA)
        let aEventsAtSwap = a.count
        let aValuesAtSwap = streamOfA.values.count
        let aObservedAtSwap = observedByA.values.count

        // A's JS-provided contract is gone until B provides it.
        XCTAssertFalse(router.isProvided(contractId: Self.jsApi, scope: .global))

        // Native work after the swap reaches B only.
        let caller = OutboundCallerImpl(contractId: Self.jsApi, scope: .global, router: router)
        _ = try? await caller.invoke(member: "ping", payload: nil)
        router.stateStore.setNativeValue(contractId: Self.native, scope: .global, stateKey: "count", value: 5)
        router.registerBinding(BindingEntry(definition: SupportDefinition(id: "bridgekit.other"), scope: .global, adapter: SupportAdapter()))
        await supportSettleAsync(0.2)

        XCTAssertEqual(a.count, aEventsAtSwap, "nothing may call into the first runtime after the swap: \(a.events)")
        XCTAssertTrue(b.events.contains("invoke ping"), "\(b.events)")
        XCTAssertTrue(b.events.contains("stateWrite provide"), "\(b.events)")
        XCTAssertLessThanOrEqual(streamOfA.values.count, aValuesAtSwap + 1, "A's stream must stop (one value may be in flight)")
        let settled = streamOfA.values.count
        await supportSettleAsync(0.1)
        XCTAssertEqual(streamOfA.values.count, settled)
        XCTAssertTrue(streamOfA.ends.isEmpty, "A's stream ends silently: its runtime is gone")
        XCTAssertEqual(observedByA.values.count, aObservedAtSwap, "A's state observer is dropped")

        // What A still sends with its old epoch has no effect.
        let staleWrite = router.stateWrite(env: ["op": "provide", "contractId": Self.jsApi, "scope": ["kind": "global"], "epoch": epochA])
        XCTAssertEqual(staleWrite["code"] as? String, "BRIDGE_NOT_READY")
        XCTAssertFalse(router.isProvided(contractId: Self.jsApi, scope: .global))
        let done = expectation(description: "stale invoke")
        var staleInvoke: [String: Any?] = [:]
        router.invoke(env: ["contractId": Self.native, "member": "m", "epoch": epochA]) { staleInvoke = $0; done.fulfill() }
        await fulfillment(of: [done], timeout: 2)
        XCTAssertEqual(staleInvoke["code"] as? String, "BRIDGE_NOT_READY")
        let staleStream = SupportRecorder()
        _ = router.openStream(env: ["contractId": Self.native, "member": "ticks", "epoch": epochA],
                              onNext: staleStream.onNext, onEnd: staleStream.onEnd)
        XCTAssertEqual(staleStream.ends.first?["code"] as? String, "BRIDGE_NOT_READY")
    }

    func test_aJsToNativeStreamOfTheFirstRuntimeEndsWithBridgeNotReady() async {
        let router = Router()
        SupportRetain.keep(router)
        var streamIdOfA = ""
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks(onStreamOpen: { env in
            streamIdOfA = env["streamId"] as? String ?? ""
        }))
        let caller = OutboundCallerImpl(contractId: Self.jsApi, scope: .global, router: router)
        let consumer = Task { () -> Error? in
            do { for try await _ in caller.stream(member: "s", payload: nil) {}; return nil } catch { return error }
        }
        await supportWaitAsync { !streamIdOfA.isEmpty }
        XCTAssertFalse(streamIdOfA.isEmpty, "precondition: A received the stream open")
        _ = router.connectDispatcher(epochInfo: [:], callbacks: supportCallbacks())
        let error = await consumer.value
        XCTAssertEqual((error as? BridgeKitError)?.code, "BRIDGE_NOT_READY")
        // A late emit/end from the dead runtime is ignored, no crash.
        router.emitFromJs(streamId: streamIdOfA, value: ["v": 1])
        router.endFromJs(streamId: streamIdOfA, end: ["ok": true])
    }
}
