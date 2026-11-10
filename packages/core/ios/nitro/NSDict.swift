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

    /// Top-level NSNull or nil drops the key, as before.
    ///
    /// Nested NSNull, and nil boxed in `Any`, become a plain nil that keeps its
    /// array slot or dictionary key; nested containers become `[Any?]` and
    /// `[String: Any?]`. A null nested at any depth therefore reaches the AnyMap
    /// conversion as an explicit nil (B-02).
    static func toMap(_ dict: [AnyHashable: Any]) -> [String: Any?] {
        var out: [String: Any?] = [:]
        for (key, value) in dict {
            guard let k = key as? String, let normalized = normalize(value) else { continue }
            out[k] = normalized
        }
        return out
    }

    /// The value, or nil when it is Swift nil, NSNull, or a nil boxed in `Any`
    /// at any depth of `Optional`.
    static func unwrapNull(_ value: Any?) -> Any? {
        guard let value = value else { return nil }
        if value is NSNull { return nil }
        let mirror = Mirror(reflecting: value)
        guard mirror.displayStyle == .optional else { return value }
        guard let wrapped = mirror.children.first else { return nil }
        return unwrapNull(wrapped.value)
    }

    /// Deep copy in which every nested null is a plain nil. Returns nil when the
    /// value itself is null.
    static func normalize(_ value: Any?) -> Any? {
        guard let value = unwrapNull(value) else { return nil }
        if let array = value as? [Any?] {
            return array.map { normalize($0) } as [Any?]
        }
        if let object = value as? [String: Any?] {
            return object.mapValues { normalize($0) } as [String: Any?]
        }
        return value
    }
}
