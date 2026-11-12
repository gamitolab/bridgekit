// BindingCloseRaceTests.swift
// B-07: Binding.close must change the binding's state (isLive, close reason,
// stream registry) under the engine lock, so it cannot race the Router reading
// that state on another thread. Run under ThreadSanitizer to see the race:
//   swift test --sanitize=thread --filter BindingCloseRaceTests

import XCTest

@testable import BridgeKit

final class BindingCloseRaceTests: XCTestCase {

    func test_closeOnOneThreadWhileTheRouterReadsTheBindingOnAnother() {
        for i in 0..<200 {
            let runtime = BridgeKitRuntime()
            SupportRetain.keep(runtime)
            let contractId = "bridgekit.race.\(i)"
            let binding = runtime.provide(SupportContract(id: contractId, adapter: SupportAdapter())) { SupportProvider() }
            let recorder = SupportRecorder()
            var streamId = ""

            let start = DispatchSemaphore(value: 0)
            let group = DispatchGroup()
            DispatchQueue.global().async(group: group) {
                start.wait()
                binding.close()
            }
            DispatchQueue.global().async(group: group) {
                start.wait()
                for _ in 0..<20 {
                    _ = runtime.router.dump()
                    _ = runtime.isProvided(SupportContract(id: contractId, adapter: SupportAdapter()))
                }
                streamId = runtime.router.openStream(
                    env: ["contractId": contractId, "member": "ticks"],
                    onNext: recorder.onNext,
                    onEnd: recorder.onEnd
                )
            }
            start.signal()
            start.signal()
            group.wait()

            XCTAssertFalse(binding.isLive)
            XCTAssertFalse(runtime.isProvided(SupportContract(id: contractId, adapter: SupportAdapter())))
            // Whichever won, the stream is not left open: it ended or never opened.
            if !streamId.isEmpty {
                supportWait { !recorder.ends.isEmpty }
                XCTAssertEqual(recorder.ends.count, 1, "iteration \(i)")
            }
        }
    }
}
