// AnyMapCodec.swift
// Bulk AnyMap ↔ [String: Any?] conversion helpers.
// All Hybrid implementations must use ONLY these helpers — never iterate fields individually.
//
// toAnyMap THROWS on incompatible values. DO NOT swallow them (as
// fromDictionaryIgnoreIncompatible does) — that silently drops fields.
//
// This file will NOT compile standalone — requires NitroModules (pod/Xcode build only).

@_implementationOnly import NitroModules

/// Bulk ``AnyMap`` ↔ `[String: Any?]` conversion.
enum AnyMapCodec {
    /// Convert a plain `[String: Any?]` dictionary to an ``AnyMap`` for passing
    /// across the Nitro bridge.
    ///
    /// Nulls become an explicit `AnyValue.null` at any depth. Nitro's
    /// `AnyValue.fromAny` only accepts nil at the top level: a nested nil boxed
    /// in `[Any?]` / `[String: Any?]`, or a nested NSNull, made the whole map
    /// throw (B-02). BridgeKit walks nulls and containers itself and hands every
    /// other value to `fromAny`, so scalar classification and the throw on
    /// incompatible values stay exactly Nitro's.
    ///
    /// - Throws: a NitroModules error if any value in `map` is not
    ///   AnyMap-compatible — surfaces codegen bugs loudly rather than silently
    ///   corrupting data.
    static func toAnyMap(_ map: [String: Any?]) throws -> AnyMap {
        let anyMap = AnyMap(withPreallocatedSize: map.count)
        for (key, value) in map {
            switch try anyValue(value) {
            case .null: anyMap.setNull(key: key)
            case .number(let number): anyMap.setDouble(key: key, value: number)
            case .bool(let bool): anyMap.setBoolean(key: key, value: bool)
            case .int64(let int): anyMap.setInt64(key: key, value: int)
            case .string(let string): anyMap.setString(key: key, value: string)
            case .array(let array): anyMap.setArray(key: key, value: array)
            case .object(let object): anyMap.setObject(key: key, value: object)
            }
        }
        return anyMap
    }

    /// Recursive conversion with explicit nulls. Optional-element containers are
    /// matched before Nitro's non-optional `[Any]` / `[String: Any]` forms.
    static func anyValue(_ value: Any?) throws -> AnyValue {
        guard let value = NSDict.unwrapNull(value) else { return .null }
        if NSDict.isKnownScalar(value) { return try AnyValue.fromAny(value) }
        if let array = value as? [Any?] {
            return .array(try array.map { try anyValue($0) })
        }
        if let object = value as? [String: Any?] {
            return .object(try object.mapValues { try anyValue($0) })
        }
        return try AnyValue.fromAny(value)
    }

    /// Convert an ``AnyMap`` from the Nitro bridge to a plain `[String: Any?]`.
    /// Returns an empty dictionary if `anyMap` is `nil`.
    ///
    /// Nested nulls come back as a plain nil that keeps its slot or key
    /// (`AnyValue.toAny`). A top-level null drops its key.
    static func fromAnyMap(_ anyMap: AnyMap?) -> [String: Any?] {
        return anyMap?.toDictionary() ?? [:]
    }
}
