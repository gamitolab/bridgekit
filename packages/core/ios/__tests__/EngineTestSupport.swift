// EngineTestSupport.swift
// Shared fixtures for the engine tests: a contract definition, a scripted
// adapter, a public-API contract wrapper, recorders and wait helpers.

import Foundation
import XCTest

@testable import BridgeKit

final class SupportDefinition: AnyBridgeContractDefinition {
    let id: String
    let contractHash: String
    let memberHashes: [String: String]
    init(id: String, contractHash: String = "test-hash", memberHashes: [String: String] = [:]) {
        self.id = id
        self.contractHash = contractHash
        self.memberHashes = memberHashes
    }
}

/// Counts provider streams that are running.
final class SupportCounter {
    private let lock = NSLock()
    private var _live = 0
    private var _opened = 0
    var live: Int { lock.lock(); defer { lock.unlock() }; return _live }
    var opened: Int { lock.lock(); defer { lock.unlock() }; return _opened }
    func open() { lock.lock(); _live += 1; _opened += 1; lock.unlock() }
    func close() { lock.lock(); _live -= 1; lock.unlock() }
}

/// Adapter whose streams tick `tag` values (e.g. "old-0", "old-1", ...) until
/// cancelled, and whose invoke runs a test-provided closure.
final class SupportAdapter: InboundContractAdapter {
    let tag: String
    let counter = SupportCounter()
    var invokeHandler: (String, [String: Any?]?) async throws -> Any? = { _, _ in nil }
    var syncHandler: (String, [String: Any?]?) throws -> Any? = { _, _ in nil }
    var initials: [String: Any?] = [:]
    /// When set, streams finish normally after this many values.
    var streamLimit: Int?
    /// When true, streams fail with SupportFailure after their first value.
    var streamError = false

    init(tag: String = "p") { self.tag = tag }

    var stateInitials: [String: Any?] { initials }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any? {
        try await invokeHandler(member, payload)
    }
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? {
        try syncHandler(member, payload)
    }
    func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        let counter = self.counter
        let tag = self.tag
        let limit = self.streamLimit
        let fails = self.streamError
        return AsyncThrowingStream { continuation in
            counter.open()
            let producer = Task {
                var i = 0
                while !Task.isCancelled {
                    if let limit, i >= limit {
                        continuation.finish()
                        return
                    }
                    if fails, i >= 1 {
                        continuation.finish(throwing: SupportFailure())
                        return
                    }
                    continuation.yield("\(tag)-\(i)")
                    i += 1
                    try? await Task.sleep(nanoseconds: 5_000_000)
                }
            }
            continuation.onTermination = { _ in
                producer.cancel()
                counter.close()
            }
        }
    }
}

final class SupportProvider {}

struct SupportFailure: LocalizedError {
    var errorDescription: String? { "provider exploded" }
}

/// Public-API contract whose inbound adapter is a given SupportAdapter.
final class SupportContract: BridgeContractDefinition<SupportProvider, Void> {
    let adapter: SupportAdapter
    init(id: String, adapter: SupportAdapter, memberHashes: [String: String] = [:]) {
        self.adapter = adapter
        super.init(id: id, contractHash: "test-hash", memberHashes: memberHashes)
    }
    override func inbound(_ impl: SupportProvider) -> InboundContractAdapter { adapter }
}

/// Records what one JS stream consumer receives.
final class SupportRecorder {
    private let lock = NSLock()
    private var _values: [Any?] = []
    private var _ends: [[String: Any?]] = []
    var values: [Any?] { lock.lock(); defer { lock.unlock() }; return _values }
    var ends: [[String: Any?]] { lock.lock(); defer { lock.unlock() }; return _ends }
    func onNext(_ env: [String: Any?]) { lock.lock(); _values.append(env["v"] ?? nil); lock.unlock() }
    func onEnd(_ env: [String: Any?]) { lock.lock(); _ends.append(env); lock.unlock() }
}

/// Keeps objects alive for the rest of the test run, so one test's leftover
/// tasks never touch freed engine state of the next.
enum SupportRetain {
    private static let lock = NSLock()
    private static var objects: [AnyObject] = []
    static func keep(_ object: AnyObject) {
        lock.lock(); objects.append(object); lock.unlock()
    }
}

func supportWait(timeout: TimeInterval = 2.0, _ predicate: () -> Bool) {
    let deadline = Date().addingTimeInterval(timeout)
    while !predicate(), Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.005))
    }
}

func supportSettle(_ seconds: TimeInterval) {
    RunLoop.current.run(until: Date().addingTimeInterval(seconds))
}

func supportCallbacks(
    onInvoke: @escaping ([String: Any?], @escaping ([String: Any?]?, Error?) -> Void) -> Void = { _, _ in },
    onStreamOpen: @escaping ([String: Any?]) -> Void = { _ in },
    onStreamClose: @escaping ([String: Any?]) -> Void = { _ in },
    onStateWrite: @escaping ([String: Any?]) -> Void = { _ in }
) -> JsDispatcherCallbacks {
    JsDispatcherCallbacks(
        onInvoke: onInvoke,
        onStreamOpen: onStreamOpen,
        onStreamClose: onStreamClose,
        onStateWrite: onStateWrite
    )
}

/// `supportWait` for async tests. RunLoop.run(until:) returns at once on a Swift
/// concurrency thread (no run loop sources), so async tests must sleep instead.
func supportWaitAsync(timeout: TimeInterval = 2.0, _ predicate: () -> Bool) async {
    let deadline = Date().addingTimeInterval(timeout)
    while !predicate(), Date() < deadline {
        try? await Task.sleep(nanoseconds: 5_000_000)
    }
}

func supportSettleAsync(_ seconds: TimeInterval) async {
    try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
}
