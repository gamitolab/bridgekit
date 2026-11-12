// compile-swift-generator.test.ts
// Generated-Swift shapes that must compile like a host does (Swift 5 and
// Swift 6) and behave correctly at run time.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defineContract, t } from '@gamitolab/bridgekit/contract';
import { emitSwiftContract, type SwiftEmitOptions } from '../emit/swift.js';
import type { RawContractToken } from '../load.js';
import {
  buildHostLikeStubModule,
  describeOnMac,
  expectGeneratedProgramRuns,
  expectSwift5AndSwift6MainActor,
  generatedSwiftFiles,
  generateSwift,
  makeWorkspace,
  repoRoot,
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

// ---- G-08 / W-07: access level and header/footer ------------------------------

const AccessShapes = defineContract('compile.access-shapes', {
  methods: {
    greet: t.query(
      t.object({ name: t.string() }),
      t.object({
        text: t.string(),
        kind: t.literals('formal', 'casual'),
        pair: t.tuple([t.string(), t.number()]),
        choice: t.oneOf([t.string(), t.number()] as const),
        status: t.union('kind', { ok: t.object({ code: t.number() }), none: t.object({}) }),
        extra: t.json(),
      }),
    ),
    ping: t.fire(),
  },
  streams: { ticks: t.stream(t.number(), { params: t.object({ from: t.number() }) }) },
  state: {
    session: t.state(
      t.object({ id: t.string(), tags: t.array(t.string()), note: t.optional(t.string()) }),
      { id: '', tags: [] },
    ),
  },
});

const accessToken: RawContractToken = {
  descriptor: AccessShapes.descriptor as unknown as RawContractToken['descriptor'],
  hash: AccessShapes.hash,
};

/** A separate module that only sees what the generated module exports. */
const ACCESS_CONSUMER = `import BridgeKit
import Foundation
import Generated

final class Host: CompileAccessShapes {
    let session = BridgeState(Session(id: "a", tags: []))
    func greet(_ params: GreetParams) async throws -> GreetResult {
        GreetResult(
            text: params.name, kind: .formal, pair: GreetResultPair(v0: "p", v1: 1),
            choice: .opt0("c"), status: .ok(GreetResultStatusOk(code: 1)), extra: nil
        )
    }
    func ping() {}
    func ticks(_ params: TicksParams) -> AsyncStream<Double> { AsyncStream { $0.finish() } }
}

func useGenerated() -> Bool {
    let definition = CompileAccessShapesContract()
    _ = definition.inbound(Host())
    let session = Session(id: "b", tags: ["t"], note: "n")
    let status: GreetResultStatus = .none
    _ = status
    return session == Session(id: "b", tags: ["t"], note: "n") && GreetParams(name: "x").name == "x"
}
`;

function compileGeneratedModule(
  options: SwiftEmitOptions,
  swiftVersion: '5' | '6',
): { status: number | null; output: string; source: string } {
  const source = emitSwiftContract(
    accessToken,
    'fixtures',
    undefined,
    'BridgeKit',
    options,
  ).content;
  const workspace = makeWorkspace(`access-${options.accessLevel ?? 'internal'}-${swiftVersion}`);
  const stubs = buildHostLikeStubModule();
  const generatedPath = path.join(workspace, 'Generated.swift');
  const consumerPath = path.join(workspace, 'Consumer.swift');
  writeFileSync(generatedPath, source, 'utf8');
  writeFileSync(consumerPath, ACCESS_CONSUMER, 'utf8');
  const pkg = options.accessLevel === 'package' ? ['-package-name', 'HostApp'] : [];
  const strict = swiftVersion === '6' ? ['-strict-concurrency=complete'] : [];
  const emit = spawnSync(
    '/usr/bin/swiftc',
    [
      '-emit-module',
      '-parse-as-library',
      '-module-name',
      'Generated',
      '-swift-version',
      swiftVersion,
      ...strict,
      ...pkg,
      '-I',
      stubs,
      generatedPath,
      '-emit-module-path',
      path.join(workspace, 'Generated.swiftmodule'),
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (emit.status !== 0) {
    throw new Error(`Generated module (${options.accessLevel}) failed to build:\n${emit.stderr}`);
  }
  const consume = spawnSync(
    '/usr/bin/swiftc',
    [
      '-typecheck',
      '-swift-version',
      swiftVersion,
      ...strict,
      ...pkg,
      '-I',
      stubs,
      '-I',
      workspace,
      consumerPath,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  return { status: consume.status, output: `${consume.stdout}\n${consume.stderr}`, source };
}

// ---- Unknown member parity -----------------------------------------------------

const UNKNOWN_MEMBER_CONTRACT = `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const Members = defineContract('compile.members', {
  methods: { ask: t.query(t.string()), now: t.querySync(t.number()) },
  streams: { ticks: t.stream(t.number()) },
});
`;

const UNKNOWN_MEMBER_MAIN = `${SWIFT_PROGRAM_PRELUDE}
final class Provider: CompileMembers, @unchecked Sendable {
    func ask() async throws -> String { "a" }
    func now() throws -> Double { 1 }
    func ticks() -> AsyncStream<Double> { AsyncStream { $0.finish() } }
}

func requireUnknownMember(_ error: Error?, _ what: String) {
    guard let e = error as? BridgeUnknownMemberError else {
        fail("\\(what): expected BridgeUnknownMemberError, got \\(String(describing: error))")
    }
    require(e.member == "nope", "\\(what): member \\(e.member)")
}

final class Runner: @unchecked Sendable {
    let adapter: any InboundContractAdapter
    init(_ adapter: any InboundContractAdapter) { self.adapter = adapter }
    nonisolated func invoke() async -> Error? {
        do { _ = try await adapter.invoke(member: "nope", payload: nil); return nil } catch { return error }
    }
    nonisolated func stream() async -> Error? {
        do { for try await _ in adapter.openStream(member: "nope", payload: nil) {}; return nil } catch { return error }
    }
}

@main
struct MembersMain {
    static func main() async {
        let adapter = CompileMembersContract().inbound(Provider())
        let runner = Runner(adapter)
        requireUnknownMember(await runner.invoke(), "invoke")
        var syncError: Error? = nil
        do { _ = try adapter.invokeSync(member: "nope", payload: nil) } catch { syncError = error }
        requireUnknownMember(syncError, "invokeSync")
        requireUnknownMember(await runner.stream(), "openStream")
    }
}
`;

// ---- t.binary() Base64: emit padded, accept padded and unpadded ------------------

const BINARY_CONTRACT = `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const Blobs = defineContract('compile.blobs', {
  methods: {
    echo: t.query(t.object({ blob: t.binary() }), t.binary()),
  },
});
`;

const BINARY_MAIN = `${SWIFT_PROGRAM_PRELUDE}
final class Provider: CompileBlobs, @unchecked Sendable {
    func echo(_ params: EchoParams) async throws -> Data { params.blob }
}

final class Caller: OutboundCaller, @unchecked Sendable {
    let wire: Any?
    init(_ wire: Any?) { self.wire = wire }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { wire }
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
    func fire(member: String, payload: [String: Any?]?) {}
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        AsyncThrowingStream { $0.finish() }
    }
    func state(member: String) -> AsyncStream<BridgeValue<Any?>> { AsyncStream { $0.finish() } }
}

final class Runner: @unchecked Sendable {
    let adapter: any InboundContractAdapter
    init(_ adapter: any InboundContractAdapter) { self.adapter = adapter }
    /// Inbound path: provider params decode, provider result encode.
    nonisolated func inbound(_ wire: String) async -> Result<String?, Error> {
        do { return .success(try await adapter.invoke(member: "echo", payload: ["blob": wire]) as? String) }
        catch { return .failure(error) }
    }
    /// Outbound path: client result decode.
    nonisolated func outbound(_ wire: String) async -> Result<Data, Error> {
        let client = CompileBlobsContract().outbound(Caller(wire))
        do { return .success(try await client.echo(EchoParams(blob: Data()))) }
        catch { return .failure(error) }
    }
}

@main
struct BlobsMain {
    static func main() async {
        let runner = Runner(CompileBlobsContract().inbound(Provider()))
        // wire -> expected bytes; outputs are always padded.
        let valid: [(String, [UInt8], String)] = [
            ("AQ==", [1], "AQ=="), ("AQ", [1], "AQ=="),
            ("AQI=", [1, 2], "AQI="), ("AQI", [1, 2], "AQI="),
            ("AQID", [1, 2, 3], "AQID"), ("", [], ""),
        ]
        for (wire, bytes, padded) in valid {
            switch await runner.inbound(wire) {
            case .success(let out): require(out == padded, "inbound '\\(wire)': emitted \\(String(describing: out)), want '\\(padded)'")
            case .failure(let e): fail("inbound '\\(wire)' rejected: \\(e)")
            }
            switch await runner.outbound(wire) {
            case .success(let data): require(Array(data) == bytes, "outbound '\\(wire)': \\(Array(data))")
            case .failure(let e): fail("outbound '\\(wire)' rejected: \\(e)")
            }
        }
        // Invalid characters, an impossible length and wrong padding still fail.
        for wire in ["AQ*D", "A", "AQ=", "AQ==AQ=="] {
            if case .success = await runner.inbound(wire) { fail("inbound '\\(wire)' must fail") }
            if case .success = await runner.outbound(wire) { fail("outbound '\\(wire)' must fail") }
        }
    }
}
`;

// ---- A contract with no members -------------------------------------------------

const EMPTY_CONTRACT = `import { defineContract } from '@gamitolab/bridgekit/contract';
export const Empty = defineContract('compile.empty', {});
`;

const EMPTY_MAIN = `${SWIFT_PROGRAM_PRELUDE}
final class Provider: CompileEmpty {}

final class Runner: @unchecked Sendable {
    let adapter: any InboundContractAdapter
    init(_ adapter: any InboundContractAdapter) { self.adapter = adapter }
    nonisolated func invoke() async -> Error? {
        do { _ = try await adapter.invoke(member: "x", payload: nil); return nil } catch { return error }
    }
    nonisolated func stream() async -> Error? {
        do { for try await _ in adapter.openStream(member: "x", payload: nil) {}; return nil } catch { return error }
    }
}

@main
struct EmptyMain {
    static func main() async {
        let definition = CompileEmptyContract()
        require(definition.memberHashes.isEmpty, "memberHashes \\(definition.memberHashes)")
        let adapter = definition.inbound(Provider())
        require(adapter.stateInitials.isEmpty, "stateInitials")
        require(adapter.stateSources().isEmpty, "stateSources")
        let invokeError = await Runner(adapter).invoke()
        require(invokeError is BridgeUnknownMemberError, "invoke")
        let streamError = await Runner(adapter).stream()
        require(streamError is BridgeUnknownMemberError, "openStream")
        var syncError: Error? = nil
        do { _ = try adapter.invokeSync(member: "x", payload: nil) } catch { syncError = error }
        require(syncError is BridgeUnknownMemberError, "invokeSync")
        _ = definition.outbound(NoCaller())
    }
}

final class NoCaller: OutboundCaller, @unchecked Sendable {
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
    func fire(member: String, payload: [String: Any?]?) {}
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        AsyncThrowingStream { $0.finish() }
    }
    func state(member: String) -> AsyncStream<BridgeValue<Any?>> { AsyncStream { $0.finish() } }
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

  it('G-08: internal (default) output is not visible to another module', () => {
    const result = compileGeneratedModule({}, '5');
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("cannot find type 'CompileAccessShapes' in scope");
    expect(result.source).not.toMatch(/\bpublic |\bpackage /);
  });

  for (const accessLevel of ['public', 'package'] as const) {
    for (const swiftVersion of ['5', '6'] as const) {
      it(`G-08: ${accessLevel} output is usable from another module (Swift ${swiftVersion})`, () => {
        const result = compileGeneratedModule({ accessLevel }, swiftVersion);
        if (result.status !== 0) throw new Error(result.output);
        expect(result.source).toContain(`${accessLevel} protocol CompileAccessShapes: AnyObject {`);
        expect(result.source).toContain(`${accessLevel} struct Session: Sendable, Equatable {`);
        expect(result.source).toMatch(/private enum CompileAccessShapesCodecs/);
        if (swiftVersion === '6' && accessLevel === 'public') {
          const file = path.join(makeWorkspace(`access-${accessLevel}-gate`), 'Gen.swift');
          writeFileSync(file, result.source, 'utf8');
          expectSwift5AndSwift6MainActor(file);
        }
      });
    }
  }

  it('G-08: header and footer wrap the whole file and still compile', () => {
    const header = '// swiftlint:disable all\n#if true';
    const footer = '#endif\n// swiftlint:enable all';
    const result = compileGeneratedModule({ accessLevel: 'public', header, footer }, '5');
    if (result.status !== 0) throw new Error(result.output);
    // The marker line stays first (generated-file detection relies on it);
    // the user header follows it directly.
    expect(result.source.startsWith(`// Generated by bridgekit 1. DO NOT EDIT.\n${header}\n`)).toBe(
      true,
    );
    expect(result.source.endsWith(`${footer}\n`)).toBe(true);
  });

  it("G-08: generatorVersion sets the marker line version; absent keeps today's text", () => {
    const withVersion = emitSwiftContract(accessToken, 'fixtures', undefined, 'BridgeKit', {
      generatorVersion: '0.4.0',
    }).content;
    expect(withVersion.split('\n')[0]).toBe('// Generated by bridgekit 0.4.0. DO NOT EDIT.');
    const without = emitSwiftContract(accessToken, 'fixtures').content;
    expect(without.split('\n')[0]).toBe('// Generated by bridgekit 1. DO NOT EDIT.');
  });

  it('unknown members throw BridgeUnknownMemberError from invoke and invokeSync and end streams with it', () => {
    const outDir = generateSwift({ 'members.contract.ts': UNKNOWN_MEMBER_CONTRACT }, 'members');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    expectSwift5AndSwift6MainActor(swiftFile as string);
    expectGeneratedProgramRuns('Members', [swiftFile as string], UNKNOWN_MEMBER_MAIN);
  });

  it('t.binary(): emits padded Base64 and accepts padded and unpadded input (Swift 5 and 6)', () => {
    const outDir = generateSwift({ 'blobs.contract.ts': BINARY_CONTRACT }, 'blobs');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    expectSwift5AndSwift6MainActor(swiftFile as string);
    expectGeneratedProgramRuns('Blobs', [swiftFile as string], BINARY_MAIN);
  });

  it('a contract with no members compiles and runs in Swift 5 and 6 (empty maps are [:])', () => {
    const outDir = generateSwift({ 'empty.contract.ts': EMPTY_CONTRACT }, 'empty');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    expect(readFileSync(swiftFile as string, 'utf8')).toMatch(/memberHashes: \[:\]/);
    expectSwift5AndSwift6MainActor(swiftFile as string);
    expectGeneratedProgramRuns('Empty', [swiftFile as string], EMPTY_MAIN);
  });
});
