// BridgeKitDiagnostics.swift
// BridgeKit iOS engine — structured diagnostics, the iOS counterpart of Android's
// com.bridgekit.diagnostics.BridgeKitDiagnostics (RT-IOS-01).
//
// Trace format (one line per entry, same as Android logcat):
//   op|contract|member|scope|code|durMs|epoch
//
// Traces are gated by `devTracing` (default: on in DEBUG builds). Counters always
// increment regardless of the tracing flag.

import Foundation
import os

public enum BridgeKitDiagnostics {

    private static let lock = NSLock()
    private static let logger = Logger(subsystem: "com.bridgekit", category: "BridgeKit")

    #if DEBUG
    private static var _devTracing = true
    #else
    private static var _devTracing = false
    #endif

    private static var _callCount: Int64 = 0
    private static var _errorCount: Int64 = 0
    private static var _dropCount: Int64 = 0
    private static var _fireFailCount: Int64 = 0
    private static var _seamEncodeFailureCount: Int64 = 0
    private static var _reportedDecodeFailureCount: Int64 = 0

    /// Test-only: receives every trace line instead of the system log.
    internal static var traceSinkForTesting: ((String) -> Void)? {
        get { locked { _traceSink } }
        set { locked { _traceSink = newValue } }
    }
    private static var _traceSink: ((String) -> Void)?

    // MARK: - Flag

    /// Enable structured traces. Defaults to on in DEBUG builds.
    public static var devTracing: Bool {
        get { locked { _devTracing } }
        set { locked { _devTracing = newValue } }
    }

    // MARK: - Counters

    /// Calls handled by the engine: JS→native invoke/invokeSync and native→JS invokes.
    public static var callCount: Int64 { locked { _callCount } }
    /// Calls among `callCount` that ended with an error.
    public static var errorCount: Int64 { locked { _errorCount } }
    /// Stream values dropped by a full stream buffer (oldest first).
    public static var dropCount: Int64 { locked { _dropCount } }
    /// Native→JS fire calls that failed (fire has no caller to report to).
    public static var fireFailCount: Int64 { locked { _fireFailCount } }
    /// Payloads that could not be encoded for the native→JS seam.
    public static var seamEncodeFailureCount: Int64 { locked { _seamEncodeFailureCount } }
    /// Values generated code could not decode where it cannot throw (stream values,
    /// state values), reported through bridgeKitReportDecodeError. iOS only.
    /// Not the per-Router `decodeFailures` of Router.dump(), which counts calls that
    /// ended VALIDATION_FAILED, as on Android.
    public static var reportedDecodeFailureCount: Int64 { locked { _reportedDecodeFailureCount } }

    internal static func recordCall(failed: Bool) {
        locked {
            _callCount += 1
            if failed { _errorCount += 1 }
        }
    }
    internal static func recordDrop() { locked { _dropCount += 1 } }
    internal static func recordFireFail() { locked { _fireFailCount += 1 } }
    internal static func recordSeamEncodeFailure() { locked { _seamEncodeFailureCount += 1 } }
    internal static func recordReportedDecodeFailure() { locked { _reportedDecodeFailureCount += 1 } }

    // MARK: - Trace

    public static func trace(
        op: String,
        contractId: String,
        member: String = "",
        scope: String = "",
        code: String = "OK",
        durMs: Int64 = 0,
        epoch: Int64 = 0
    ) {
        let (enabled, sink) = locked { (_devTracing, _traceSink) }
        guard enabled else { return }
        let line = "\(op)|\(contractId)|\(member)|\(scope)|\(code)|\(durMs)|\(epoch)"
        if let sink {
            sink(line)
        } else {
            logger.debug("\(line, privacy: .public)")
        }
    }

    // MARK: - Dump

    public static func dumpCounters() -> String {
        locked {
            "calls=\(_callCount) errors=\(_errorCount) drops=\(_dropCount) fireFailures=\(_fireFailCount) seamEncodeFailures=\(_seamEncodeFailureCount) reportedDecodeFailures=\(_reportedDecodeFailureCount)"
        }
    }

    public static func reset() {
        locked {
            _callCount = 0
            _errorCount = 0
            _dropCount = 0
            _fireFailCount = 0
            _seamEncodeFailureCount = 0
            _reportedDecodeFailureCount = 0
        }
    }

    private static func locked<T>(_ body: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body()
    }
}
