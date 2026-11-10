// JsConnectionListenerTests.swift
// addJsConnectionListener: hosts learn about every JS dispatcher connection
// (first load and every reload) without listening to a private React Native
// notification.

import XCTest

@testable import BridgeKit

final class JsConnectionListenerTests: XCTestCase {

    private func connect(_ runtime: BridgeKitRuntime) -> Int64 {
        let result = runtime.router.connectDispatcher(epochInfo: [:], callbacks: JsDispatcherCallbacks(
            onInvoke: { _, _ in }, onStreamOpen: { _ in }, onStreamClose: { _ in }, onStateWrite: { _ in }
        ))
        return result["epoch"] as! Int64
    }

    private final class Epochs {
        private let lock = NSLock()
        private var _all: [Int64] = []
        func append(_ e: Int64) { lock.lock(); _all.append(e); lock.unlock() }
        var all: [Int64] { lock.lock(); defer { lock.unlock() }; return _all }
    }

    /// Listeners run on a private serial queue; a barrier on it means every
    /// delivery scheduled so far has run.
    private func drain(_ runtime: BridgeKitRuntime) {
        runtime.router.connectionListenerQueue.sync {}
    }

    func test_calledOnFirstConnectAndOnEveryReloadWithTheNewEpoch() {
        let runtime = BridgeKitRuntime()
        let seen = Epochs()
        let binding = runtime.addJsConnectionListener { seen.append($0) }

        let first = connect(runtime)
        let second = connect(runtime)
        drain(runtime)

        XCTAssertEqual(seen.all, [first, second])
        XCTAssertTrue(binding.isLive)
    }

    func test_notRetroactive() {
        let runtime = BridgeKitRuntime()
        _ = connect(runtime)
        let seen = Epochs()
        _ = runtime.addJsConnectionListener { seen.append($0) }
        drain(runtime)
        XCTAssertEqual(seen.all, [])

        let next = connect(runtime)
        drain(runtime)
        XCTAssertEqual(seen.all, [next])
    }

    func test_notCalledAfterClose() {
        let runtime = BridgeKitRuntime()
        let seen = Epochs()
        let binding = runtime.addJsConnectionListener { seen.append($0) }
        let first = connect(runtime)
        drain(runtime)
        binding.close()
        XCTAssertFalse(binding.isLive)
        _ = connect(runtime)
        drain(runtime)
        XCTAssertEqual(seen.all, [first])
    }

    func test_runsAfterConnectFinishedAndOutsideTheEngineLock() {
        let runtime = BridgeKitRuntime()
        let done = expectation(description: "listener ran")
        var epochSeenByListener: Int64 = -1
        var lockFree = false
        _ = runtime.addJsConnectionListener { _ in
            // The engine lock is recursive: only another thread can prove it is free.
            DispatchQueue.global().sync {
                lockFree = runtime.router.lock.try()
                if lockFree { runtime.router.lock.unlock() }
            }
            epochSeenByListener = runtime.router.currentEpoch()
            done.fulfill()
        }
        let epoch = connect(runtime)
        wait(for: [done], timeout: 2)
        XCTAssertTrue(lockFree)
        XCTAssertEqual(epochSeenByListener, epoch, "connectDispatcher finished its own work first")
    }

    func test_aBlockingListenerDoesNotBlockTheConnectionPath() {
        let runtime = BridgeKitRuntime()
        let release = DispatchSemaphore(value: 0)
        _ = runtime.addJsConnectionListener { _ in _ = release.wait(timeout: .now() + 5) }

        let returned = expectation(description: "connectDispatcher returned")
        DispatchQueue.global().async {
            _ = self.connect(runtime)
            _ = self.connect(runtime)
            returned.fulfill()
        }
        wait(for: [returned], timeout: 2)
        release.signal()
        release.signal()
    }

    func test_severalListenersAllCalledAndClosingOneKeepsTheOthers() {
        let runtime = BridgeKitRuntime()
        let a = Epochs(), b = Epochs()
        let bindingA = runtime.addJsConnectionListener { a.append($0) }
        _ = runtime.addJsConnectionListener { b.append($0) }
        let first = connect(runtime)
        drain(runtime)
        bindingA.close()
        let second = connect(runtime)
        drain(runtime)
        XCTAssertEqual(a.all, [first])
        XCTAssertEqual(b.all, [first, second])
    }
}
