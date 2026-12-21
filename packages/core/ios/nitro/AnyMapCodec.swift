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
        // Never call an `AnyMap` initializer from this file. When NitroModules is
        // built with library evolution (CocoaPods propagates
        // BUILD_LIBRARY_FOR_DISTRIBUTION=YES from a brownfield framework target,
        // e.g. @callstack/react-native-brownfield), doing so under the
        // @_implementationOnly import breaks the whole-module Release
        // type-check of this pod: the nitrogen glue's `AnyMap(withCppPart:)`
        // then resolves to `init()` ("argument passed to call that takes no
        // arguments"). Xcode 27.2. The empty map comes from Nitro's factory.
        let anyMap = try AnyMap.fromDictionary([:])
        for (key, value) in map {
            // Dispatch on the input rather than switching over the produced
            // `AnyValue` (a resilient enum in that configuration).
            guard let value = NSDict.unwrapNull(value) else {
                anyMap.setNull(key: key)
                continue
            }
            if NSDict.isCFBoolean(value), let flag = value as? NSNumber {
                // Before the scalar path: Nitro would make this NSNumber a number.
                anyMap.setBoolean(key: key, value: flag.boolValue)
            } else if NSDict.isKnownScalar(value) {
                try anyMap.setAny(key: key, value: value)
            } else if let array = value as? [Any?] {
                anyMap.setArray(key: key, value: try array.map { try anyValue($0) })
            } else if let object = value as? [String: Any?] {
                anyMap.setObject(key: key, value: try object.mapValues { try anyValue($0) })
            } else {
                try anyMap.setAny(key: key, value: value)
            }
        }
        return anyMap
    }

    /// Recursive conversion with explicit nulls. Optional-element containers are
    /// matched before Nitro's non-optional `[Any]` / `[String: Any]` forms.
    static func anyValue(_ value: Any?) throws -> AnyValue {
        guard let value = NSDict.unwrapNull(value) else { return .null }
        if NSDict.isCFBoolean(value), let flag = value as? NSNumber { return .bool(flag.boolValue) }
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
    /// (`AnyValue.toAny`). A top-level null drops its key: the engine reads a
    /// missing `v` / `value` from JS exactly like nil.
    static func fromAnyMap(_ anyMap: AnyMap?) -> [String: Any?] {
        return anyMap?.toDictionary() ?? [:]
    }
}
