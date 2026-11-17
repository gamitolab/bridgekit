// NSDictTests.swift
// B-02: a null nested at any depth must cross NSDict in both directions.
// NSDict.swift is Foundation-only, so this runs under plain `swift test`.

import Foundation
import XCTest
@testable import BridgeKitNitroFoundation

final class NSDictTests: XCTestCase {

    // MARK: toMap (seam NSDictionary → AnyMap side)

    func test_toMap_nestedNSNullInArray_becomesNilAndKeepsSlot() throws {
        let ns: NSDictionary = ["list": ["a", NSNull()] as NSArray]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        let list = try XCTUnwrap(map["list"] as? [Any?])
        XCTAssertEqual(list.count, 2)
        XCTAssertEqual(list[0] as? String, "a")
        XCTAssertNil(list[1] ?? nil)
        XCTAssertFalse(list[1] is NSNull)
    }

    func test_toMap_nestedNSNullInDictionary_becomesPresentNil() throws {
        let ns: NSDictionary = ["inner": ["name": NSNull(), "deep": ["x": NSNull()] as NSDictionary] as NSDictionary]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        let inner = try XCTUnwrap(map["inner"] as? [String: Any?])
        XCTAssertTrue(inner.keys.contains("name"))
        XCTAssertNil(inner["name"] ?? nil)
        XCTAssertFalse((inner["name"] ?? nil) is NSNull)
        let deep = try XCTUnwrap(inner["deep"] as? [String: Any?])
        XCTAssertTrue(deep.keys.contains("x"))
        XCTAssertFalse((deep["x"] ?? nil) is NSNull)
    }

    func test_toMap_nestedNSNullInsideArrayOfArrays_becomesNil() throws {
        let ns: NSDictionary = ["grid": [[NSNull(), 1] as NSArray] as NSArray]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        let grid = try XCTUnwrap(map["grid"] as? [Any?])
        let row = try XCTUnwrap(grid[0] as? [Any?])
        XCTAssertEqual(row.count, 2)
        XCTAssertFalse((row[0] ?? nil) is NSNull)
        XCTAssertNil(row[0] ?? nil)
    }

    func test_toMap_swiftOptionalContainers_keepNilSlotsAndKeys() throws {
        // What a generated encoder produces and the engine passes through unchanged.
        let source: [AnyHashable: Any] = [
            "list": ["a", nil] as [String?],
            "dict": ["x": nil, "y": 1.0] as [String: Double?],
            "pair": [nil, 2.0] as [Any?],
        ]
        let map = NSDict.toMap(source)

        let list = try XCTUnwrap(map["list"] as? [Any?])
        XCTAssertEqual(list.count, 2)
        XCTAssertNil(list[1] ?? nil)
        let dict = try XCTUnwrap(map["dict"] as? [String: Any?])
        XCTAssertTrue(dict.keys.contains("x"))
        XCTAssertNil(dict["x"] ?? nil)
        XCTAssertEqual(dict["y"] as? Double, 1.0)
        let pair = try XCTUnwrap(map["pair"] as? [Any?])
        XCTAssertNil(pair[0] ?? nil)
    }

    func test_toMap_topLevelNSNull_dropsMetadataKey() {
        let ns: NSDictionary = ["details": NSNull(), "contractId": NSNull(), "kept": "v"]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        XCTAssertFalse(map.keys.contains("details"))
        XCTAssertFalse(map.keys.contains("contractId"))
        XCTAssertEqual(map["kept"] as? String, "v")
    }

    // G: a top-level nil payload must reach JS as an explicit null, not as a
    // missing key ({ok: true} made a t.nullable result fail INCOMPATIBLE_CONTRACT).

    func test_toMap_okEnvelopeWithNilValue_keepsValueAsPresentNil() {
        // What the engine's mapToNS hands the seam for Router.okEnv(nil).
        let ns: NSDictionary = ["ok": true, "value": NSNull()]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        XCTAssertTrue(map.keys.contains("value"))
        XCTAssertNil(map["value"] ?? nil)
        XCTAssertFalse((map["value"] ?? nil) is NSNull)
        XCTAssertEqual(map["ok"] as? Bool, true)
    }

    func test_toMap_streamOrStateValueWithNilV_keepsVAsPresentNil() {
        let ns: NSDictionary = ["v": NSNull()]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        XCTAssertEqual(Array(map.keys), ["v"])
        XCTAssertNil(map["v"] ?? nil)
    }

    func test_toMap_swiftNilPayload_keepsKeyToo() {
        // Same envelope when the bridged dictionary hands back Swift values.
        let source: [AnyHashable: Any] = ["ok": true, "value": Optional<Any>.none as Any]
        let map = NSDict.toMap(source)

        XCTAssertTrue(map.keys.contains("value"))
        XCTAssertNil(map["value"] ?? nil)
    }

    func test_toMap_absentV_staysAbsent() {
        // A state "gone" notification has no "v"; JS reads undefined as stale.
        let ns: NSDictionary = ["status": "gone"]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        XCTAssertFalse(map.keys.contains("v"))
        XCTAssertEqual(map["status"] as? String, "gone")
    }

    func test_toMap_connectSnapshotEntryWithNilV_keepsV() throws {
        let ns: NSDictionary = [
            "epoch": 3,
            "nativeState": [["contractId": "c", "key": "k", "v": NSNull()] as NSDictionary] as NSArray,
        ]
        let map = NSDict.toMap(ns as! [AnyHashable: Any])

        let entries = try XCTUnwrap(map["nativeState"] as? [Any?])
        let entry = try XCTUnwrap(entries[0] as? [String: Any?])
        XCTAssertTrue(entry.keys.contains("v"))
        XCTAssertNil(entry["v"] ?? nil)
    }

    func test_swiftBoolAcrossSeam_staysSwiftBool() throws {
        // Engine dictionary → NSDictionary forwarded by BKTransport → toMap.
        let forwarded = NSDict.fromMap(["ok": true, "value": ["flag": false] as [String: Any?]]) as NSDictionary
        let map = NSDict.toMap(forwarded as! [AnyHashable: Any])

        let ok = try XCTUnwrap(map["ok"] ?? nil)
        XCTAssertTrue(type(of: ok) == Bool.self, "got \(type(of: ok))")
        XCTAssertNil(ok as? Double, "a Swift Bool must not read as a number (Nitro checks Double first)")
        let value = try XCTUnwrap(map["value"] as? [String: Any?])
        let flag = try XCTUnwrap(value["flag"] ?? nil)
        XCTAssertTrue(type(of: flag) == Bool.self, "got \(type(of: flag))")
    }

    func test_isCFBoolean_onlyForFoundationBooleans() throws {
        let parsed = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(#"[true, 1, 0, 1.5]"#.utf8)) as? [Any]
        )
        XCTAssertTrue(NSDict.isCFBoolean(parsed[0]))
        XCTAssertFalse(NSDict.isCFBoolean(parsed[1]))
        XCTAssertFalse(NSDict.isCFBoolean(parsed[2]))
        XCTAssertFalse(NSDict.isCFBoolean(parsed[3]))
        XCTAssertTrue(NSDict.isCFBoolean(NSNumber(value: false)))
        XCTAssertTrue(NSDict.isCFBoolean(kCFBooleanTrue! as Any))
        XCTAssertFalse(NSDict.isCFBoolean(NSNumber(value: 1)))
        XCTAssertFalse(NSDict.isCFBoolean(NSNumber(value: Int8(1))))
        // Swift values are not Foundation objects; Nitro already classifies them.
        XCTAssertFalse(NSDict.isCFBoolean(true))
        XCTAssertFalse(NSDict.isCFBoolean(1))
        XCTAssertFalse(NSDict.isCFBoolean("true"))
    }

    // MARK: fromMap (AnyMap side → seam NSDictionary)

    func test_fromMap_topLevelNil_becomesNSNull() {
        let out = NSDict.fromMap(["value": nil])
        XCTAssertTrue(out["value"] is NSNull)
    }

    func test_fromMap_nestedNil_staysNilForSwiftAndNSNullForObjC() throws {
        let payload: [String: Any?] = ["name": nil, "list": ["a", nil] as [Any?]]
        let ns = NSDict.fromMap(["payload": payload]) as NSDictionary

        // Swift reader on the far side of the seam (the engine).
        let back = ns as! [AnyHashable: Any]
        let p = try XCTUnwrap(back["payload"] as? [String: Any?])
        XCTAssertTrue(p.keys.contains("name"))
        XCTAssertNil(p["name"] ?? nil)
        let list = try XCTUnwrap(p["list"] as? [Any?])
        XCTAssertNil(list[1] ?? nil)

        // Objective-C reader.
        let objc = try XCTUnwrap(ns.object(forKey: "payload") as? NSDictionary)
        XCTAssertTrue(objc.object(forKey: "name") is NSNull)
        XCTAssertTrue((objc.object(forKey: "list") as? NSArray)?.object(at: 1) is NSNull)
    }

    // MARK: round trip

    func test_roundTrip_nestedNilsAndNSNulls_comeBackAsNil() throws {
        let input: [String: Any?] = [
            "list": ["a", nil, NSNull()] as [Any?],
            "dict": ["x": nil, "z": NSNull()] as [String: Any?],
        ]
        let ns = NSDict.fromMap(input) as NSDictionary
        let output = NSDict.toMap(ns as! [AnyHashable: Any])

        let list = try XCTUnwrap(output["list"] as? [Any?])
        XCTAssertEqual(list.count, 3)
        XCTAssertNil(list[1] ?? nil)
        XCTAssertNil(list[2] ?? nil)
        let dict = try XCTUnwrap(output["dict"] as? [String: Any?])
        XCTAssertEqual(Set(dict.keys), ["x", "z"])
        XCTAssertNil(dict["x"] ?? nil)
        XCTAssertNil(dict["z"] ?? nil)
    }

    // MARK: unwrapNull

    func test_unwrapNull_recognisesEveryNullShape() {
        let doubleNil: String?? = .some(nil)
        XCTAssertNil(NSDict.unwrapNull(nil))
        XCTAssertNil(NSDict.unwrapNull(NSNull()))
        XCTAssertNil(NSDict.unwrapNull(doubleNil as Any))
        XCTAssertEqual(NSDict.unwrapNull("x") as? String, "x")
        XCTAssertEqual(NSDict.unwrapNull(Optional<Any>.some(0.0)) as? Double, 0.0)
        XCTAssertEqual(NSDict.unwrapNull(false) as? Bool, false)
        XCTAssertNil(NSDict.unwrapNull(kCFNull as Any))
        let jsonNull = try? JSONSerialization.jsonObject(with: Data("[null]".utf8)) as? [Any]
        XCTAssertNil(NSDict.unwrapNull(jsonNull?[0]))
        XCTAssertEqual((NSDict.unwrapNull(NSNumber(value: 3)) as? NSNumber)?.intValue, 3)
        XCTAssertEqual((NSDict.unwrapNull(NSString(string: "ns")) as? String), "ns")
        XCTAssertNotNil(NSDict.unwrapNull([nil] as [Any?]))
        XCTAssertNotNil(NSDict.unwrapNull([:] as [String: Any?]))
    }

    func test_isKnownScalar_neverClaimsAContainer() {
        XCTAssertTrue(NSDict.isKnownScalar("s"))
        XCTAssertTrue(NSDict.isKnownScalar(1.0))
        XCTAssertTrue(NSDict.isKnownScalar(NSNumber(value: true)))
        XCTAssertFalse(NSDict.isKnownScalar(["a"] as [Any?]))
        XCTAssertFalse(NSDict.isKnownScalar(["a": 1] as [String: Any?]))
        XCTAssertFalse(NSDict.isKnownScalar(NSArray(array: [1])))
        XCTAssertFalse(NSDict.isKnownScalar(NSMutableDictionary()))
        XCTAssertFalse(NSDict.isKnownScalar(["a"] as [String]))
    }
}
