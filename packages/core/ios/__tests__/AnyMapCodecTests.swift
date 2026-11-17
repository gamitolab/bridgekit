// AnyMapCodecTests.swift
// XCTest for AnyMapCodec — round-trip / error scenarios, including nested nulls (B-02).
// These tests require NitroModules (pod build only); AnyMapCodec lives in BridgeKitNitro.

import Foundation
import XCTest
import NitroModules
@testable import BridgeKitNitro

final class AnyMapCodecTests: XCTestCase {

    // Scenario 1: String value round-trips
    func test_toAnyMap_fromAnyMap_string_roundTrips() throws {
        let input: [String: Any?] = ["name": "hello"]
        let anyMap = try AnyMapCodec.toAnyMap(input)
        let output = AnyMapCodec.fromAnyMap(anyMap)

        XCTAssertEqual(output["name"] as? String, "hello")
    }

    // Scenario 2: Double/number value round-trips
    func test_toAnyMap_fromAnyMap_double_roundTrips() throws {
        let input: [String: Any?] = ["score": 3.14]
        let anyMap = try AnyMapCodec.toAnyMap(input)
        let output = AnyMapCodec.fromAnyMap(anyMap)

        XCTAssertEqual(try XCTUnwrap(output["score"] as? Double), 3.14, accuracy: 1e-10)
    }

    // Scenario 3: Bool value round-trips
    func test_toAnyMap_fromAnyMap_bool_roundTrips() throws {
        let input: [String: Any?] = ["flag": true]
        let anyMap = try AnyMapCodec.toAnyMap(input)
        let output = AnyMapCodec.fromAnyMap(anyMap)

        XCTAssertEqual(output["flag"] as? Bool, true)
    }

    // Scenario 4: Int64 value round-trips
    func test_toAnyMap_fromAnyMap_int64_roundTrips() throws {
        let value: Int64 = 9_007_199_254_740_993 // > Number.MAX_SAFE_INTEGER
        let input: [String: Any?] = ["id": value]
        let anyMap = try AnyMapCodec.toAnyMap(input)
        let output = AnyMapCodec.fromAnyMap(anyMap)

        XCTAssertEqual(output["id"] as? Int64, value)
    }

    // Scenario 5: Nested dictionary round-trips
    func test_toAnyMap_fromAnyMap_nestedDictionary_roundTrips() throws {
        let input: [String: Any?] = ["payload": ["x": 1.0, "y": 2.0]]
        let anyMap = try AnyMapCodec.toAnyMap(input)
        let output = AnyMapCodec.fromAnyMap(anyMap)

        let nested = output["payload"] as? [String: Any?]
        XCTAssertNotNil(nested)
        XCTAssertEqual(nested?["x"] as? Double, 1.0)
        XCTAssertEqual(nested?["y"] as? Double, 2.0)
    }

    // Scenario 6: Incompatible value THROWS
    // AnyMap.fromDictionary must throw on a non-AnyMap-compatible Swift type.
    func test_toAnyMap_incompatibleValue_throws() {
        // The specific error type is not part of the Nitro public API — assert that
        // any error is thrown. A custom struct makes a reliably incompatible value.
        struct NotAnyMapCompatible {}
        let input: [String: Any?] = ["bad": NotAnyMapCompatible()]
        XCTAssertThrowsError(try AnyMapCodec.toAnyMap(input)) { error in
            // Any error is acceptable — we just verify it throws.
            _ = error
        }
    }

    // Scenario 7: nil AnyMap input returns empty dictionary
    func test_fromAnyMap_nil_returnsEmpty() {
        let result = AnyMapCodec.fromAnyMap(nil)
        XCTAssertTrue(result.isEmpty)
    }

    // MARK: B-02 nested null, native → JS

    // Scenario 8: nil nested in arrays, records, tuples and objects (generated encoder output)
    func test_toAnyMap_nestedSwiftNil_becomesExplicitNull() throws {
        let input: [String: Any?] = [
            "list": ["a", nil] as [String?],
            "dict": ["x": nil, "y": 1.0] as [String: Double?],
            "pair": [nil, 2.0] as [Any?],
            "variant": ["kind": "filled", "label": nil] as [String: Any?],
            "deep": ["rows": [[nil] as [Any?]] as [Any?]] as [String: Any?],
        ]
        let anyMap = try AnyMapCodec.toAnyMap(input)

        let list = anyMap.getArray(key: "list")
        guard list.count == 2, case .null = list[1] else {
            return XCTFail("list must keep an explicit null slot")
        }
        let dict = anyMap.getObject(key: "dict")
        XCTAssertEqual(Set(dict.keys), ["x", "y"])
        guard case .null? = dict["x"] else { return XCTFail("dict.x must be an explicit null") }
        let pair = anyMap.getArray(key: "pair")
        guard pair.count == 2, case .null = pair[0] else { return XCTFail("pair[0] must be null") }
        let variant = anyMap.getObject(key: "variant")
        guard case .null? = variant["label"] else { return XCTFail("variant.label must be null") }
        let deep = anyMap.getObject(key: "deep")
        guard case .array(let rows)? = deep["rows"], case .array(let row) = rows[0],
              case .null = row[0] else {
            return XCTFail("deep.rows[0][0] must be null")
        }
    }

    // Scenario 9: NSNull nested at any depth (values that crossed the NSDictionary seam)
    func test_toAnyMap_nestedNSNull_becomesExplicitNull() throws {
        let ns: NSDictionary = [
            "list": ["a", NSNull()] as NSArray,
            "inner": ["name": NSNull()] as NSDictionary,
        ]
        let anyMap = try AnyMapCodec.toAnyMap(ns as! [String: Any?])

        let list = anyMap.getArray(key: "list")
        guard list.count == 2, case .null = list[1] else { return XCTFail("list[1] must be null") }
        guard case .null? = anyMap.getObject(key: "inner")["name"] else {
            return XCTFail("inner.name must be null")
        }
    }

    // Scenario 10: top-level nil and NSNull are explicit nulls (unchanged)
    func test_toAnyMap_topLevelNull_isNull() throws {
        let anyMap = try AnyMapCodec.toAnyMap(["a": nil, "b": NSNull()])
        XCTAssertTrue(anyMap.isNull(key: "a"))
        XCTAssertTrue(anyMap.isNull(key: "b"))
    }

    // Scenario 11: an incompatible value nested inside a container still throws
    func test_toAnyMap_nestedIncompatibleValue_throws() {
        struct NotAnyMapCompatible {}
        let input: [String: Any?] = ["list": [nil, NotAnyMapCompatible()] as [Any?]]
        XCTAssertThrowsError(try AnyMapCodec.toAnyMap(input))
    }

    // MARK: B-02 nested null, JS → native

    // Scenario 12: nested nulls come back as nil that keeps its slot or key
    func test_fromAnyMap_nestedNull_roundTripsAsNil() throws {
        let input: [String: Any?] = [
            "list": ["a", nil] as [Any?],
            "dict": ["x": nil] as [String: Any?],
        ]
        let output = AnyMapCodec.fromAnyMap(try AnyMapCodec.toAnyMap(input))

        let list = try XCTUnwrap(output["list"] as? [Any?])
        XCTAssertEqual(list.count, 2)
        XCTAssertNil(list[1] ?? nil)
        let dict = try XCTUnwrap(output["dict"] as? [String: Any?])
        XCTAssertTrue(dict.keys.contains("x"))
        XCTAssertNil(dict["x"] ?? nil)
    }

    // Scenario 13: the full Nitro-side path JS → seam → JS keeps nested nulls
    func test_nestedNull_survivesNSDictInBothDirections() throws {
        let fromJs = AnyMapCodec.fromAnyMap(try AnyMapCodec.toAnyMap([
            "payload": ["name": nil, "list": [nil] as [Any?]] as [String: Any?],
        ]))
        let seam = NSDict.fromMap(fromJs) as NSDictionary
        let backToJs = try AnyMapCodec.toAnyMap(NSDict.toMap(seam as! [AnyHashable: Any]))

        let payload = backToJs.getObject(key: "payload")
        guard case .null? = payload["name"] else { return XCTFail("payload.name must be null") }
        guard case .array(let list)? = payload["list"], case .null = list[0] else {
            return XCTFail("payload.list[0] must be null")
        }
    }

    // MARK: G top-level null payload, native → JS

    // Builds what really reaches AnyMapCodec: the engine's Swift dictionary,
    // top-level nil as NSNull (NSDict.fromMap does what the engine's mapToNS
    // does), bridged to the NSDictionary that BKTransport forwards, read back by
    // NSDict.toMap. An NSDictionary literal would turn Swift Bools into NSNumber,
    // which Nitro classifies as a number.
    private func crossSeam(_ env: [String: Any?]) -> [String: Any?] {
        let forwarded = NSDict.fromMap(env) as NSDictionary
        return NSDict.toMap(forwarded as! [AnyHashable: Any])
    }

    // Scenario 14: an ok envelope whose value is nil reaches JS with value: null
    func test_okEnvelopeWithNilValue_reachesJsAsExplicitNull() throws {
        let anyMap = try AnyMapCodec.toAnyMap(crossSeam(["ok": true, "value": nil]))

        XCTAssertTrue(anyMap.contains(key: "value"))
        XCTAssertTrue(anyMap.isNull(key: "value"))
        XCTAssertTrue(anyMap.isBool(key: "ok"), "ok must cross the seam as a bool")
        if anyMap.isBool(key: "ok") { XCTAssertTrue(anyMap.getBoolean(key: "ok")) }
    }

    // Scenario 15: a stream value / state change / state read { v: nil } keeps v: null
    func test_nilV_reachesJsAsExplicitNull() throws {
        let anyMap = try AnyMapCodec.toAnyMap(crossSeam(["v": nil]))

        XCTAssertTrue(anyMap.contains(key: "v"))
        XCTAssertTrue(anyMap.isNull(key: "v"))
    }

    // Scenario 16: metadata nulls and a missing v stay absent, as JS expects today
    func test_metadataNullsAndMissingV_stayAbsent() throws {
        let anyMap = try AnyMapCodec.toAnyMap(crossSeam([
            "ok": false, "code": "X", "details": nil, "status": "gone",
        ]))

        XCTAssertFalse(anyMap.contains(key: "details"))
        XCTAssertFalse(anyMap.contains(key: "v"))
        XCTAssertFalse(anyMap.contains(key: "value"))
    }

    // Scenario 17: a Swift Bool crossing the real seam arrives in JS as a bool,
    // not as a number, at the top level and nested
    func test_swiftBoolAcrossSeam_arrivesAsBool() throws {
        let anyMap = try AnyMapCodec.toAnyMap(crossSeam([
            "ok": true,
            "value": ["flag": false, "list": [true] as [Any?]] as [String: Any?],
        ]))

        XCTAssertTrue(anyMap.isBool(key: "ok"))
        if anyMap.isBool(key: "ok") { XCTAssertTrue(anyMap.getBoolean(key: "ok")) }
        let value = anyMap.getObject(key: "value")
        guard case .bool(let flag)? = value["flag"] else {
            return XCTFail("value.flag must be a bool, got \(String(describing: value["flag"]))")
        }
        XCTAssertFalse(flag)
        guard case .array(let list)? = value["list"], case .bool(true) = list[0] else {
            return XCTFail("value.list[0] must be the bool true, got \(String(describing: value["list"]))")
        }
    }

    // MARK: Foundation booleans (JSONSerialization, UserDefaults, plists)

    // Scenario 18: a CFBoolean NSNumber reaches JS as a bool; other NSNumbers
    // stay numbers, at the top level and nested
    func test_jsonParsedBooleans_arriveAsBool_numbersStayNumbers() throws {
        let json = #"{"a": true, "b": 1, "c": 1.5, "d": [false, 0]}"#
        let parsed = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
        )
        let anyMap = try AnyMapCodec.toAnyMap(parsed.mapValues { Optional($0) })

        XCTAssertTrue(anyMap.isBool(key: "a"), "a must be a bool")
        if anyMap.isBool(key: "a") { XCTAssertTrue(anyMap.getBoolean(key: "a")) }
        XCTAssertTrue(anyMap.isDouble(key: "b"), "b must stay a number")
        if anyMap.isDouble(key: "b") { XCTAssertEqual(anyMap.getDouble(key: "b"), 1) }
        XCTAssertTrue(anyMap.isDouble(key: "c"), "c must stay a number")
        if anyMap.isDouble(key: "c") { XCTAssertEqual(anyMap.getDouble(key: "c"), 1.5) }
        let d = anyMap.getArray(key: "d")
        XCTAssertEqual(d.count, 2)
        guard d.count == 2 else { return }
        guard case .bool(false) = d[0] else { return XCTFail("d[0] must be the bool false, got \(d[0])") }
        guard case .number(0) = d[1] else { return XCTFail("d[1] must be the number 0, got \(d[1])") }
    }

    // Scenario 19: CFBoolean nested inside an object is a bool too
    func test_nestedNSNumberBoolean_arrivesAsBool() throws {
        let anyMap = try AnyMapCodec.toAnyMap([
            "value": ["flag": NSNumber(value: true), "count": NSNumber(value: 1)] as [String: Any?],
        ])
        let value = anyMap.getObject(key: "value")
        guard case .bool(true)? = value["flag"] else {
            return XCTFail("value.flag must be the bool true, got \(String(describing: value["flag"]))")
        }
        guard case .number(1)? = value["count"] else {
            return XCTFail("value.count must be the number 1, got \(String(describing: value["count"]))")
        }
    }

    // Scenario 20: Swift Bool, Int and Double keep today's classification
    func test_swiftScalars_keepClassification() throws {
        let anyMap = try AnyMapCodec.toAnyMap(["t": true, "i": 1, "x": 2.5])

        XCTAssertTrue(anyMap.isBool(key: "t"))
        XCTAssertTrue(anyMap.isDouble(key: "i"))
        XCTAssertTrue(anyMap.isDouble(key: "x"))
    }
}
