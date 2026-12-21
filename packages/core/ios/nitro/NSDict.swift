// NSDict.swift — [String: Any?] ↔ module-imported NSDictionary.
//
// When BKTransport.h is imported via the Clang module (frameworks / DEFINES_MODULE),
// NSDictionary surfaces as [AnyHashable: Any], not as NSDictionary / [String: Any?].
//
// Foundation-only on purpose: the null handling here is the part of the Nitro
// layer that can be tested without NitroModules.

import Foundation

enum NSDict {
    /// Top-level nil becomes NSNull so the key survives the NSDictionary.
    ///
    /// Nested values pass through untouched. A Swift reader of the bridged
    /// dictionary gets the original nested nils back (zero-cost round trip), and
    /// an Objective-C reader sees NSNull. Rewriting nested nils as NSNull here
    /// would hand NSNull to decoders that today receive a real nil.
    static func fromMap(_ map: [String: Any?]) -> [AnyHashable: Any] {
        var out: [AnyHashable: Any] = [:]
        for (key, value) in map {
            out[key] = value ?? NSNull()
        }
        return out
    }

    /// Top-level keys whose null is the payload itself: `value` in ok result
    /// envelopes (invoke, invokeSync, state read/write) and `v` in stream values
    /// and state changes. Their null must reach JS as an explicit null; a missing
    /// key made JS reject a `t.nullable` result with INCOMPATIBLE_CONTRACT.
    static let nullPayloadKeys: Set<String> = ["value", "v"]

    /// A top-level NSNull or nil keeps its key, as a plain nil, only for
    /// ``nullPayloadKeys``. Any other top-level null still drops the key, as
    /// before: envelope metadata (contractId, member, scope, details…) reaches
    /// JS as absent, and JS may test it with `=== undefined`. A key that is not
    /// there at all stays absent (a state "gone" notification has no `v`).
    ///
    /// Nested NSNull, and nil boxed in `Any`, become a plain nil that keeps its
    /// array slot or dictionary key; nested containers become `[Any?]` and
    /// `[String: Any?]`. A null nested at any depth therefore reaches the AnyMap
    /// conversion as an explicit nil (B-02).
    static func toMap(_ dict: [AnyHashable: Any]) -> [String: Any?] {
        var out: [String: Any?] = [:]
        for (key, value) in dict {
            guard let k = key as? String else { continue }
            if let normalized = normalize(value) {
                out[k] = normalized
            } else if nullPayloadKeys.contains(k) {
                out.updateValue(nil, forKey: k)
            }
        }
        return out
    }

    /// The value, or nil when it is Swift nil, NSNull, or a nil boxed in `Any`
    /// at any depth of `Optional`.
    ///
    /// Hot path: runs for every value of every payload. Metatype checks only;
    /// `Mirror` is built just for a value whose dynamic type is an `Optional`.
    /// `value is NSNull` and an unconditional `Mirror` were about 10x slower.
    static func unwrapNull(_ value: Any?) -> Any? {
        guard let value = value else { return nil }
        if let objectType = type(of: value) as? AnyClass {
            return objectType is NSNull.Type ? nil : value
        }
        // Public API only: Optional is the only type here that is
        // ExpressibleByNilLiteral (String, numbers, NSNumber, arrays and
        // dictionaries are not), so Mirror is built just for boxed Optionals.
        guard type(of: value) is ExpressibleByNilLiteral.Type else { return value }
        guard let wrapped = Mirror(reflecting: value).children.first else { return nil }
        return unwrapNull(wrapped.value)
    }

    /// True only for a Foundation boolean: an NSNumber backed by CFBoolean, as
    /// returned by JSONSerialization, UserDefaults, property lists and many SDKs.
    /// Nitro's `AnyValue.fromAny` tries `as Double` before `as Bool`, so such a
    /// value would reach JS as 1 instead of true. `NSNumber(value: 1)` is a
    /// CFNumber and stays false; Swift `Bool` is not an object and is already
    /// classified as a bool by Nitro, so it stays false here too.
    static func isCFBoolean(_ value: Any) -> Bool {
        guard type(of: value) is AnyClass else { return false }
        return CFGetTypeID(value as AnyObject) == CFBooleanGetTypeID()
    }

    /// True for values that can never be a container: skips the costly
    /// `as? [Any?]` / `as? [String: Any?]` casts for the common scalars.
    static func isKnownScalar(_ value: Any) -> Bool {
        let valueType = type(of: value)
        if let objectType = valueType as? AnyClass {
            return !(objectType is NSArray.Type || objectType is NSDictionary.Type)
        }
        return valueType == String.self || valueType == Double.self || valueType == Bool.self
            || valueType == Int.self || valueType == Int64.self
    }

    /// Deep copy in which every nested null is a plain nil. Returns nil when the
    /// value itself is null.
    static func normalize(_ value: Any?) -> Any? {
        guard let value = unwrapNull(value) else { return nil }
        if isKnownScalar(value) { return value }
        if let array = value as? [Any?] {
            return array.map { normalize($0) } as [Any?]
        }
        if let object = value as? [String: Any?] {
            return object.mapValues { normalize($0) } as [String: Any?]
        }
        return value
    }
}
