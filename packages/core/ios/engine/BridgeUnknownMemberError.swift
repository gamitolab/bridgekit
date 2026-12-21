// BridgeUnknownMemberError.swift
// BridgeKit iOS engine — thrown by a generated inbound adapter for a member the
// provider does not have.
//
// The Router maps it to METHOD_NOT_FOUND for invoke, invokeSync and openStream
// (stream terminal), the same code Android uses for the same condition.

import Foundation

/// A call named a member the provider does not implement.
///
/// Generated adapters throw it from `invoke` / `invokeSync`, and finish the stream
/// with it from `openStream`:
///
///     default: throw BridgeUnknownMemberError(member: member)
///     default: return AsyncThrowingStream { $0.finish(throwing: BridgeUnknownMemberError(member: member)) }
public struct BridgeUnknownMemberError: Error, CustomStringConvertible, LocalizedError {
    /// The member name the caller asked for.
    public let member: String

    public init(member: String) {
        self.member = member
    }

    /// "Unknown member: <member>", the same text Android's generated adapter uses.
    public var description: String { "Unknown member: \(member)" }
    public var errorDescription: String? { description }
}
