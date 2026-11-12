// RouterLifetimeTests.swift
// B-08: a non-default BridgeKitRuntime can be released while its handles,
// consumer proxies and stream tasks are still alive. None of them may touch
// freed engine state: they keep what they use alive instead of borrowing it
// unowned(unsafe).

import XCTest

@testable import BridgeKit

final class RouterLifetimeTests: XCTestCase {

    private static let contractId = "bridgekit.lifetime"

    func test_bindingCloseAfterTheRuntimeIsReleased() {
        weak var weakRuntime: BridgeKitRuntime?
        let binding: Binding = {
            let runtime = BridgeKitRuntime()
            weakRuntime = runtime
            return runtime.provide(SupportContract(id: Self.contractId, adapter: SupportAdapter())) { SupportProvider() }
        }()
        XCTAssertNil(weakRuntime, "the test needs the runtime itself to be gone")

        XCTAssertTrue(binding.isLive)
        binding.close()
        XCTAssertFalse(binding.isLive)
    }

    func test_consumerCallAfterTheRuntimeIsReleased() async {
        let caller: OutboundCallerImpl = {
            let runtime = BridgeKitRuntime(readinessTimeoutMs: 50)
            return OutboundCallerImpl(contractId: Self.contractId, scope: .global, router: runtime.router, readinessTimeoutMs: 50)
        }()

        caller.fire(member: "ping", payload: nil)
        do {
            _ = try await caller.invoke(member: "ping", payload: nil)
            XCTFail("no JS dispatcher: the call must fail")
        } catch {
            // Fails as BRIDGE_NOT_READY / timeout instead of crashing.
        }
    }

    func test_streamEndingAfterTheRuntimeIsReleased() {
        let recorder = SupportRecorder()
        weak var weakRouter: Router?
        do {
            let adapter = SupportAdapter()
            adapter.streamLimit = 3
            let runtime = BridgeKitRuntime()
            weakRouter = runtime.router
            _ = runtime.provide(SupportContract(id: Self.contractId, adapter: adapter)) { SupportProvider() }
            _ = runtime.router.openStream(
                env: ["contractId": Self.contractId, "member": "ticks"],
                onNext: recorder.onNext,
                onEnd: recorder.onEnd
            )
        }

        // The upstream finishes after the runtime is gone and delivers its terminal.
        supportWait { !recorder.ends.isEmpty }
        XCTAssertEqual(recorder.ends.count, 1)
        XCTAssertEqual(recorder.ends.first?["ok"] as? Bool, true)
        _ = weakRouter
    }
}
