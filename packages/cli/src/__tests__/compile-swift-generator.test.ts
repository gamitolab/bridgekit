// compile-swift-generator.test.ts
// Generated-Swift shapes that must compile like a host does (Swift 5 and
// Swift 6) and behave correctly at run time.

import { readFileSync } from 'node:fs';
import {
  describeOnMac,
  expectGeneratedProgramRuns,
  expectSwift5AndSwift6MainActor,
  generatedSwiftFiles,
  generateSwift,
  SWIFT_PROGRAM_PRELUDE,
} from './swift-harness.js';

// ---- B-31: stream params -----------------------------------------------------

const STREAM_PARAMS_CONTRACT = `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const StreamParams = defineContract('compile.stream-params', {
  streams: {
    items: t.stream(t.object({ id: t.string(), n: t.number() }), {
      params: t.object({ q: t.string(), limit: t.optional(t.number()) }),
    }),
    ticks: t.stream(t.number()),
  },
});
`;

const STREAM_PARAMS_MAIN = `${SWIFT_PROGRAM_PRELUDE}
final class Box: @unchecked Sendable {
    var params: [ItemsParams] = []
    var payloads: [[String: Any?]?] = []
}

final class Provider: CompileStreamParams, @unchecked Sendable {
    let box: Box
    init(_ box: Box) { self.box = box }
    func items(_ params: ItemsParams) -> AsyncStream<ItemsValue> {
        box.params.append(params)
        let count = Int(params.limit ?? 1)
        return AsyncStream { cont in
            for i in 0..<count { cont.yield(ItemsValue(id: params.q, n: Double(i))) }
            cont.finish()
        }
    }
    func ticks() -> AsyncStream<Double> {
        AsyncStream { cont in cont.yield(1); cont.finish() }
    }
}

final class Caller: OutboundCaller, @unchecked Sendable {
    let box: Box
    init(_ box: Box) { self.box = box }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
    func fire(member: String, payload: [String: Any?]?) {}
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        box.payloads.append(payload)
        return AsyncThrowingStream { cont in
            cont.yield(["id": "w", "n": 7.0] as [String: Any?])
            cont.finish()
        }
    }
    func state(member: String) -> AsyncStream<BridgeValue<Any?>> { AsyncStream { $0.finish() } }
}

@main
struct StreamParamsMain {
    static func main() async {
        let box = Box()
        let adapter = CompileStreamParamsContract().inbound(Provider(box))

        // Inbound: the wire payload is decoded and handed to the provider.
        var wires: [Any?] = []
        do {
            for try await item in adapter.openStream(member: "items", payload: ["q": "x", "limit": 2.0]) {
                wires.append(item)
            }
        } catch { fail("valid params threw \\(error)") }
        require(box.params.count == 1 && box.params[0].q == "x" && box.params[0].limit == 2, "provider params \\(box.params)")
        require(wires.count == 2, "expected 2 items, got \\(wires.count)")
        require((wires[1] as? [String: Any?])?["n"] as? Double == 1, "item encoding \\(wires)")

        // Inbound: undecodable params end the stream with an error, never reach the provider.
        var threw = false
        do {
            for try await _ in adapter.openStream(member: "items", payload: ["q": 5]) {}
        } catch { threw = true }
        require(threw, "bad params must end the stream with an error")
        require(box.params.count == 1, "provider must not be called with bad params")

        // A stream without params still works.
        var ticks = 0
        do { for try await _ in adapter.openStream(member: "ticks", payload: nil) { ticks += 1 } }
        catch { fail("ticks threw \\(error)") }
        require(ticks == 1, "ticks")

        // Outbound: client params are encoded into the stream payload.
        let client = CompileStreamParamsContract().outbound(Caller(box))
        var got: [ItemsValue] = []
        for await v in client.items(ItemsParams(q: "y", limit: 3)) { got.append(v) }
        require(box.payloads.count == 1, "caller.stream not called")
        require(box.payloads[0]?["q"] as? String == "y", "encoded q \\(String(describing: box.payloads[0]))")
        require(box.payloads[0]?["limit"] as? Double == 3, "encoded limit")
        require(got.count == 1 && got[0].id == "w" && got[0].n == 7, "decoded value \\(got)")
    }
}
`;

// ---- B-32: t.json() inside generated types ------------------------------------

const JSON_CONTRACT = `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const JsonShapes = defineContract('compile.json-shapes', {
  methods: {
    echo: t.query(
      t.object({ meta: t.json(), list: t.array(t.json()) }),
      t.object({ meta: t.json(), nested: t.object({ extra: t.json() }) }),
    ),
  },
  state: {
    doc: t.state(t.object({ id: t.string(), extra: t.json() }), { id: 'declared', extra: null }),
    raw: t.state(t.json(), null),
  },
});
`;

const JSON_MAIN = `${SWIFT_PROGRAM_PRELUDE}
final class Provider: CompileJsonShapes, @unchecked Sendable {
    let doc = BridgeState(Doc(id: "a", extra: ["k": 1.0] as [String: Any?]))
    let raw = BridgeState<Any?>(nil)
    func echo(_ params: EchoParams) async throws -> EchoResult {
        EchoResult(meta: params.meta, nested: EchoResultNested(extra: params.list.first ?? nil))
    }
}

final class Box { var wires: [Any?] = [] }

/** Engine stand-in: calls the adapter from a nonisolated context. */
final class Runner: @unchecked Sendable {
    let adapter: any InboundContractAdapter
    init(_ adapter: any InboundContractAdapter) { self.adapter = adapter }
    nonisolated func echo() async throws -> Any? {
        try await adapter.invoke(member: "echo", payload: ["meta": "m", "list": ["x", 1.0] as [Any?]])
    }
}

@main
struct JsonMain {
    static func main() async {
        let provider = Provider()
        let adapter = CompileJsonShapesContract().inbound(provider)
        let box = Box()
        guard let doc = adapter.stateSources()["doc"] else { fail("doc source") }
        let token = doc.attach { box.wires.append($0) }
        defer { token.cancel() }
        provider.doc.value = Doc(id: "b", extra: ["k": 2.0] as [String: Any?])
        require(box.wires.count == 2, "json-holding state publishes every assignment")
        let wire = box.wires[1] as? [String: Any?]
        require(((wire?["extra"] ?? nil) as? [String: Any?])?["k"] as? Double == 2, "json field encoded \\(String(describing: wire))")

        let result: Any?
        do {
            result = try await Runner(adapter).echo()
        } catch { fail("echo threw \\(error)") }
        let map = result as? [String: Any?]
        require((map?["meta"] ?? nil) as? String == "m", "json result \\(String(describing: map))")
        require(((map?["nested"] ?? nil) as? [String: Any?])?["extra"] as? String == "x", "nested json")
    }
}
`;

describeOnMac('Swift generator shapes', () => {
  it('B-31: stream params are decoded for the provider and encoded by the client (Swift 5 and 6)', () => {
    const outDir = generateSwift(
      { 'stream-params.contract.ts': STREAM_PARAMS_CONTRACT },
      'stream-params',
    );
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    const source = readFileSync(swiftFile as string, 'utf8');
    expect(source).toContain('func items(_ params: ItemsParams) -> AsyncStream<ItemsValue>');

    expectSwift5AndSwift6MainActor(swiftFile as string);
    expectGeneratedProgramRuns('StreamParams', [swiftFile as string], STREAM_PARAMS_MAIN);
  });

  it('B-32: t.json() inside objects, arrays and state compiles in Swift 5 and Swift 6 and round-trips', () => {
    const outDir = generateSwift({ 'json-shapes.contract.ts': JSON_CONTRACT }, 'json-shapes');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    expectSwift5AndSwift6MainActor(swiftFile as string);
    expectGeneratedProgramRuns('JsonShapes', [swiftFile as string], JSON_MAIN);
  });
});
