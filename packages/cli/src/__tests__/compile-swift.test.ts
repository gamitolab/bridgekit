import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const describeOnMac = process.platform === 'darwin' ? describe : describe.skip;

const cliRoot = process.cwd();
const repoRoot = path.resolve(cliRoot, '../..');
const cliEntry = path.join(cliRoot, 'dist/index.js');
const swiftFrameworkDir = path.join(
  repoRoot,
  'packages/core/ios-facade/ios-arm64_x86_64-simulator',
);
const fixturesDir = path.join(cliRoot, 'src/__tests__/fixtures');

function ensureBuiltCli(): void {
  if (!existsSync(cliEntry)) {
    throw new Error(
      `CLI dist entry is missing. Run pnpm --filter @gamitolab/bridgekit-cli build before compiler harness tests: ${cliEntry}`,
    );
  }
}

function makeWorkspace(name: string): string {
  const parent = path.join(cliRoot, 'build/compile-swift');
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(path.join(parent, `${name}-`));
}

function generateSwift(contractFiles: Record<string, string>, name: string): string {
  ensureBuiltCli();
  const workspace = makeWorkspace(name);
  const contractsDir = path.join(workspace, 'contracts');
  const outDir = path.join(workspace, 'generated');
  mkdirSync(contractsDir, { recursive: true });

  for (const [fileName, source] of Object.entries(contractFiles)) {
    writeFileSync(path.join(contractsDir, fileName), source, 'utf8');
  }

  const result = spawnSync(
    process.execPath,
    [
      cliEntry,
      'generate',
      '--contracts',
      'contracts/*.contract.ts',
      '--out-dir',
      outDir,
      '--platform',
      'swift',
    ],
    { cwd: workspace, encoding: 'utf8' },
  );

  if (result.status !== 0) {
    throw new Error(
      `Swift fixture generation failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }

  return outDir;
}

function generatedSwiftFiles(outDir: string): string[] {
  return readdirSync(outDir)
    .filter((fileName) => fileName.endsWith('.swift'))
    .map((fileName) => path.join(outDir, fileName));
}

function simulatorSdkPath(): string {
  const result = spawnSync('/usr/bin/xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], {
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    throw new Error(
      `xcrun iphonesimulator SDK lookup failed (${result.status}):\n${result.stderr}`,
    );
  }

  return result.stdout.trim();
}

// Swift 5 / default-language typecheck. Structurally blind to #RegionIsolation
// (SIL/codegen only). Keep these sites as typecheck: they prove syntax and
// API-shape errors. Swift 6 region isolation is gated by
// swiftcCompileSwift6MainActor via expectSwift5AndSwift6MainActor.
// Other call sites (CLI-01/03/04, known-bad) do not need -c -wmo unless they
// grow State/stream pumps; known-good and N0c already go through the Swift 6 compile gate.
function swiftcTypecheck(filePath: string) {
  return spawnSync(
    '/usr/bin/swiftc',
    [
      '-typecheck',
      filePath,
      '-sdk',
      simulatorSdkPath(),
      '-target',
      'arm64-apple-ios15.0-simulator',
      '-F',
      swiftFrameworkDir,
      '-framework',
      'BridgeKit',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
}

function swiftcCompileSwift6MainActor(filePath: string) {
  // Region-isolation diagnostics (#RegionIsolation) are SIL/codegen-only.
  // `-typecheck` is a false negative for the Swift 6 MainActor gate.
  const objectPath = filePath.replace(/\.swift$/, '.o');
  return spawnSync(
    '/usr/bin/swiftc',
    [
      '-c',
      '-wmo',
      '-swift-version',
      '6',
      '-strict-concurrency=complete',
      '-default-isolation=MainActor',
      filePath,
      '-sdk',
      simulatorSdkPath(),
      '-target',
      'arm64-apple-ios15.0-simulator',
      '-o',
      objectPath,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
}

function writeGeneratedWithRuntimeStubs(generatedPath: string, destPath: string): void {
  const generated = readFileSync(generatedPath, 'utf8').replace(/^import BridgeKit\n/m, '');
  writeFileSync(destPath, `${swiftBridgeKitStubs()}\n${generated}`, 'utf8');
}

function expectSwift5AndSwift6MainActor(generatedPath: string): void {
  const swift5 = swiftcTypecheck(generatedPath);
  expect(swift5.status).toBe(0);

  const workspace = makeWorkspace('swift6-mainactor');
  const combined = path.join(workspace, 'GeneratedWithStubs.swift');
  writeGeneratedWithRuntimeStubs(generatedPath, combined);
  const swift6 = swiftcCompileSwift6MainActor(combined);
  if (swift6.status !== 0) {
    throw new Error(
      `Swift 6 + MainActor compile failed (${swift6.status}):\n${swift6.stdout}\n${swift6.stderr}`,
    );
  }
  expect(swift6.status).toBe(0);
}

function swiftcExecutable(sourcePath: string, outputPath: string) {
  return spawnSync('/usr/bin/swiftc', ['-parse-as-library', sourcePath, '-o', outputPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

// Inlined verbatim into the harness stubs below. A hand-written copy of this
// surface silently drifted once: the emitter moved to
// bridgeKitThrow(path:expectedType:actualValue:) and bridgeKitReportDecodeError
// while the stub still declared only the field: overload, so the harness
// typechecked generated code against an API the runtime no longer matched.
// Reading the shipped source makes that class of drift impossible.
const decodeErrorSourcePath = path.join(
  repoRoot,
  'packages/core/ios/runtime/BridgeKitDecodeError.swift',
);

// The real engine BridgeState holder, inlined like BridgeKitDecodeError above:
// generated provider protocols declare `BridgeState<T>` and inbound adapters
// build `BridgeStateSource`, so the harness must run the shipped semantics.
const bridgeStateSourcePath = path.join(repoRoot, 'packages/core/ios/engine/BridgeState.swift');

const bridgeDispatchSourcePath = path.join(
  repoRoot,
  'packages/core/ios/engine/BridgeDispatch.swift',
);

function swift6NonisolatedBridgeDispatch(src: string): string {
  return src
    .replace(
      '\npublic enum BridgeDispatch: Sendable {',
      '\nnonisolated public enum BridgeDispatch: Sendable {',
    )
    .replace(
      '\ninternal enum BridgeDispatchContext',
      '\nnonisolated internal enum BridgeDispatchContext',
    )
    .replace('\npublic func bridgeKitDispatch<', '\nnonisolated public func bridgeKitDispatch<')
    .replace(
      '\ninternal func bridgeKitRunOnMain<',
      '\nnonisolated internal func bridgeKitRunOnMain<',
    )
    .replace(
      '\ninternal func bridgeKitIsMainThread',
      '\nnonisolated internal func bridgeKitIsMainThread',
    )
    .replace(
      '\ninternal struct BridgeDispatchBox',
      '\nnonisolated internal struct BridgeDispatchBox',
    );
}

function swift6NonisolatedBridgeState(src: string): string {
  return src
    .replace('\npublic final class BridgeState<', '\nnonisolated public final class BridgeState<')
    .replace(
      '\nprivate final class BridgeStateCore<',
      '\nnonisolated private final class BridgeStateCore<',
    )
    .replace(
      '\ninternal final class BridgeStateSinkToken',
      '\nnonisolated internal final class BridgeStateSinkToken',
    )
    .replace(
      '\npublic final class BridgeStateSource',
      '\nnonisolated public final class BridgeStateSource',
    );
}

function swift6NonisolatedRuntimeHelpers(src: string): string {
  return src
    .replaceAll(
      'public struct BridgeKitDecodeError',
      'nonisolated public struct BridgeKitDecodeError',
    )
    .replaceAll('@inline(__always)\npublic func ', '@inline(__always)\nnonisolated public func ')
    .replaceAll('\npublic func ', '\nnonisolated public func ');
}

function swiftBridgeKitStubs(): string {
  const decodeErrorSource = readFileSync(decodeErrorSourcePath, 'utf8');
  const bridgeStateSource = readFileSync(bridgeStateSourcePath, 'utf8').replace(
    /^import Foundation\n/m,
    '',
  );
  const bridgeDispatchSource = readFileSync(bridgeDispatchSourcePath, 'utf8').replace(
    /^import Foundation\n/m,
    '',
  );
  return `
import Foundation

#if swift(>=6.0)
${swift6NonisolatedRuntimeHelpers(decodeErrorSource)}
#else
${decodeErrorSource}
#endif

#if swift(>=6.0)
${swift6NonisolatedBridgeState(bridgeStateSource)}
${swift6NonisolatedBridgeDispatch(bridgeDispatchSource)}
#else
${bridgeStateSource}
${bridgeDispatchSource}
#endif

#if swift(>=6.0)
nonisolated public enum BridgeValue<T> {
    case available(T)
    case initial(T)
    case replacing(T?)
    case unprovided(T?)

    public func remap<U>(_ transform: (T) -> U?) -> BridgeValue<U> {
        switch self {
        case .available(let value): return transform(value).map(BridgeValue<U>.available) ?? .unprovided(nil)
        case .initial(let value): return transform(value).map(BridgeValue<U>.initial) ?? .unprovided(nil)
        case .replacing(let last): return .replacing(last.flatMap(transform))
        case .unprovided(let last): return .unprovided(last.flatMap(transform))
        }
    }
}
#else
public enum BridgeValue<T> {
    case available(T)
    case initial(T)
    case replacing(T?)
    case unprovided(T?)

    public func remap<U>(_ transform: (T) -> U?) -> BridgeValue<U> {
        switch self {
        case .available(let value): return transform(value).map(BridgeValue<U>.available) ?? .unprovided(nil)
        case .initial(let value): return transform(value).map(BridgeValue<U>.initial) ?? .unprovided(nil)
        case .replacing(let last): return .replacing(last.flatMap(transform))
        case .unprovided(let last): return .unprovided(last.flatMap(transform))
        }
    }
}
#endif

#if swift(>=6.0)
nonisolated public protocol OutboundCaller: AnyObject {
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any?
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any?
    func fire(member: String, payload: [String: Any?]?)
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error>
    func state(member: String) -> AsyncStream<BridgeValue<Any?>>
}
#else
public protocol OutboundCaller: AnyObject {
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any?
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any?
    func fire(member: String, payload: [String: Any?]?)
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error>
    func state(member: String) -> AsyncStream<BridgeValue<Any?>>
}
#endif

#if swift(>=6.0)
nonisolated public protocol InboundContractAdapter: AnyObject {
    var stateInitials: [String: Any?] { get }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any?
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any?
    func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error>
    func stateSources() -> [String: BridgeStateSource]
}
#else
public protocol InboundContractAdapter: AnyObject {
    var stateInitials: [String: Any?] { get }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any?
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any?
    func openStream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error>
    func stateSources() -> [String: BridgeStateSource]
}
#endif

#if swift(>=6.0)
nonisolated open class BridgeContractDefinition<P, C> {
    public let id: String
    public let contractHash: String
    public let memberHashes: [String: String]
    nonisolated public init(id: String, contractHash: String, memberHashes: [String: String]) {
        self.id = id
        self.contractHash = contractHash
        self.memberHashes = memberHashes
    }
    nonisolated open func inbound(_ impl: P) -> InboundContractAdapter { fatalError("override required") }
    nonisolated open func outbound(_ caller: OutboundCaller) -> C { fatalError("override required") }
}
#else
open class BridgeContractDefinition<P, C> {
    public let id: String
    public let contractHash: String
    public let memberHashes: [String: String]
    public init(id: String, contractHash: String, memberHashes: [String: String]) {
        self.id = id
        self.contractHash = contractHash
        self.memberHashes = memberHashes
    }
    open func inbound(_ impl: P) -> InboundContractAdapter { fatalError("override required") }
    open func outbound(_ caller: OutboundCaller) -> C { fatalError("override required") }
}
#endif
`;
}

function swiftStateRoundTripMain(): string {
  return `
final class StateProvider: CompileStateCompound {
    let large = BridgeState<Int64>(9_007_199_254_740_993)
    let initialDate = BridgeState(Date(timeIntervalSince1970: 1_709_528_767.890))
    let payload = BridgeState(Data([0, 1, 2, 254, 255]))
    let negativeZero = BridgeState<Double>(-0.0)
    let positiveZero = BridgeState<Double>(0.0)
    let emptyObject = BridgeState(EmptyObject())
    let emptyRecord = BridgeState<[String: String]>([:])
    let emptyArray = BridgeState<[String]>([])
    let collections = BridgeState(Collections(object: CollectionsObject(), record: [:], array: []))
    let profile: BridgeState<Profile>
    init(_ value: Profile) { self.profile = BridgeState(value) }
}

final class StateCaller: OutboundCaller {
    let wire: Any?
    init(_ wire: Any?) { self.wire = wire }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { nil }
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { nil }
    func fire(member: String, payload: [String: Any?]?) {}
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        AsyncThrowingStream { cont in cont.finish() }
    }
    func state(member: String) -> AsyncStream<BridgeValue<Any?>> {
        AsyncStream { cont in
            cont.yield(.available(wire))
            cont.finish()
        }
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\\n").data(using: .utf8)!)
    Foundation.exit(1)
}

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fail(message) }
}

func requireDate(_ value: Any?, millis: Int64, _ label: String) {
    if let number = value as? NSNumber {
        require(number.int64Value == millis, "\\(label) expected epoch millis \\(millis), got \\(number)")
    } else if let int = value as? Int64 {
        require(int == millis, "\\(label) expected epoch millis \\(millis), got \\(int)")
    } else if let int = value as? Int {
        require(Int64(int) == millis, "\\(label) expected epoch millis \\(millis), got \\(int)")
    } else {
        fail("\\(label) expected numeric epoch millis, got \\(String(describing: value))")
    }
}

func requireProfileEqual(_ actual: Profile, _ expected: Profile) {
    require(actual.id == expected.id, "decoded id mismatch")
    require(actual.tags == expected.tags, "decoded tags mismatch")
    require(actual.updatedAt == expected.updatedAt, "decoded updatedAt mismatch")
    switch (actual.status, expected.status) {
    case (.active(let actualValue), .active(let expectedValue)):
        require(actualValue.since == expectedValue.since, "decoded union date mismatch")
    default:
        fail("decoded union variant mismatch")
    }
}

func firstValue<T>(_ stream: AsyncStream<BridgeValue<T>>) async -> BridgeValue<T>? {
    for await value in stream { return value }
    return nil
}

@main
struct StateRoundTripMain {
    static func main() async {
        let expected = Profile(
            id: "round-trip",
            tags: ["alpha", "beta"],
            updatedAt: Date(timeIntervalSince1970: 1709528767),
            status: .active(ProfileStatusActive(since: Date(timeIntervalSince1970: 1709618828)))
        )
        let adapter = CompileStateCompoundContract().inbound(StateProvider(expected))
        let initials = adapter.stateInitials

        let largeClient = CompileStateCompoundContract().outbound(StateCaller(initials["large"] ?? nil))
        guard case .available(let large)? = await firstValue(largeClient.large) else {
            fail("int64 stateInitials value did not decode")
        }
        require(large == 9_007_199_254_740_993, "int64 stateInitials mismatch")

        let dateClient = CompileStateCompoundContract().outbound(StateCaller(initials["initialDate"] ?? nil))
        guard case .available(let date)? = await firstValue(dateClient.initialDate) else {
            fail("date stateInitials value became unavailable")
        }
        require(date.timeIntervalSince1970 == 1_709_528_767.890, "date stateInitials epoch mismatch")

        let binaryClient = CompileStateCompoundContract().outbound(StateCaller(initials["payload"] ?? nil))
        guard case .available(let payload)? = await firstValue(binaryClient.payload) else {
            fail("binary stateInitials value did not decode")
        }
        require(payload == Data([0, 1, 2, 254, 255]), "binary stateInitials bytes mismatch")

        let negativeZeroClient = CompileStateCompoundContract().outbound(StateCaller(initials["negativeZero"] ?? nil))
        guard case .available(let negativeZero)? = await firstValue(negativeZeroClient.negativeZero) else {
            fail("negative-zero stateInitials value did not decode")
        }
        require(1.0 / negativeZero == -Double.infinity, "negative-zero stateInitials sign mismatch")
        let positiveZeroClient = CompileStateCompoundContract().outbound(StateCaller(initials["positiveZero"] ?? nil))
        guard case .available(let positiveZero)? = await firstValue(positiveZeroClient.positiveZero) else {
            fail("positive-zero stateInitials value did not decode")
        }
        require(1.0 / positiveZero == Double.infinity, "positive-zero stateInitials sign mismatch")

        let emptyObjectClient = CompileStateCompoundContract().outbound(StateCaller(initials["emptyObject"] ?? nil))
        guard case .available(_)? = await firstValue(emptyObjectClient.emptyObject) else {
            fail("empty object stateInitials value did not decode")
        }
        let emptyRecordClient = CompileStateCompoundContract().outbound(StateCaller(initials["emptyRecord"] ?? nil))
        guard case .available(let emptyRecord)? = await firstValue(emptyRecordClient.emptyRecord) else {
            fail("empty record stateInitials value did not decode")
        }
        require(emptyRecord.isEmpty, "empty record stateInitials mismatch")
        let emptyArrayClient = CompileStateCompoundContract().outbound(StateCaller(initials["emptyArray"] ?? nil))
        guard case .available(let emptyArray)? = await firstValue(emptyArrayClient.emptyArray) else {
            fail("empty array stateInitials value did not decode")
        }
        require(emptyArray.isEmpty, "empty array stateInitials mismatch")
        let collectionsClient = CompileStateCompoundContract().outbound(StateCaller(initials["collections"] ?? nil))
        guard case .available(let collections)? = await firstValue(collectionsClient.collections) else {
            fail("nested collection stateInitials value did not decode")
        }
        require(collections.record.isEmpty && collections.array.isEmpty, "nested collection stateInitials mismatch")
        guard let source = adapter.stateSources()["profile"] else { fail("missing profile state source") }

        // attach() delivers the value the provider holds right now, synchronously.
        var wire: Any? = nil
        let token = source.attach { wire = $0 }
        defer { token.cancel() }

        guard let wireMap = wire as? [String: Any?] else {
            fail("state provider must encode compound values to a wire dictionary, got \\(String(describing: wire))")
        }
        require(wireMap["id"] as? String == expected.id, "encoded id mismatch")
        require(wireMap["tags"] as? [String] == expected.tags, "encoded tags mismatch")
        requireDate(wireMap["updatedAt"] ?? nil, millis: 1709528767000, "encoded updatedAt")
        guard let statusMap = wireMap["status"] as? [String: Any?] else { fail("encoded union is not a dictionary") }
        require(statusMap["kind"] as? String == "active", "encoded union discriminant mismatch")
        requireDate(statusMap["since"] ?? nil, millis: 1709618828000, "encoded union date")

        let client = CompileStateCompoundContract().outbound(StateCaller(wireMap))
        var decoded: BridgeValue<Profile>? = nil
        for await value in client.profile {
            decoded = value
            break
        }
        guard case .available(let actual)? = decoded else { fail("decoded state was not available") }
        requireProfileEqual(actual, expected)
    }
}
`;
}

// B-02: JS encodes an explicit null, which reaches generated Swift decoders as a
// present key holding nil, as NSNull (seam NSDictionary), or as an absent key.
// All three must decode as nil at every nesting level the codec walker handles.
function swiftNestedNullMain(): string {
  return `
final class EchoProvider: CompileNestedNull {
    var received: EchoParams? = nil
    func echo(_ params: EchoParams) async throws -> EchoResult {
        received = params
        let variant: EchoResultVariant
        switch params.variant {
        case .filled(let v): variant = .filled(EchoResultVariantFilled(label: v.label))
        }
        return EchoResult(
            top: params.top,
            opt: params.opt,
            inner: EchoResultInner(name: params.inner.name),
            list: params.list,
            dict: params.dict,
            pair: EchoResultPair(v0: params.pair.v0, v1: params.pair.v1),
            variant: variant
        )
    }
}

final class EchoCaller: OutboundCaller {
    let wire: Any?
    init(_ wire: Any?) { self.wire = wire }
    func invoke(member: String, payload: [String: Any?]?) async throws -> Any? { wire }
    func invokeSync(member: String, payload: [String: Any?]?) throws -> Any? { wire }
    func fire(member: String, payload: [String: Any?]?) {}
    func stream(member: String, payload: [String: Any?]?) -> AsyncThrowingStream<Any?, Error> {
        AsyncThrowingStream { cont in cont.finish() }
    }
    func state(member: String) -> AsyncStream<BridgeValue<Any?>> {
        AsyncStream { cont in cont.finish() }
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\\n").data(using: .utf8)!)
    Foundation.exit(1)
}

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fail(message) }
}

func requireAllNil(
    top: String?, opt: String?, name: String?, list: [String?], dict: [String: Double?],
    v0: String?, v1: Double, label: String?, _ context: String
) {
    require(top == nil, "\\(context): top must decode as nil")
    require(opt == nil, "\\(context): opt must decode as nil")
    require(name == nil, "\\(context): inner.name must decode as nil")
    require(list == ["a", nil], "\\(context): list must be [a, nil], got \\(list)")
    require(dict.count == 2 && dict.keys.contains("x") && dict["x"]! == nil, "\\(context): dict.x must be a present nil, got \\(dict)")
    require(dict["y"]! == 1.0, "\\(context): dict.y must be 1, got \\(dict)")
    require(v0 == nil && v1 == 2.0, "\\(context): pair must be (nil, 2), got (\\(String(describing: v0)), \\(v1))")
    require(label == nil, "\\(context): variant.label must decode as nil")
}

func requireEncodedNestedNil(_ wire: Any?, _ context: String) {
    guard let map = wire as? [String: Any?] else { fail("\\(context): result is not a dictionary") }
    guard let list = map["list"] as? [Any?], list.count == 2, list[1] == nil else {
        fail("\\(context): encoded list must keep a nil slot, got \\(String(describing: map["list"]))")
    }
    guard let dict = map["dict"] as? [String: Any?], dict.keys.contains("x"), dict["x"]! == nil else {
        fail("\\(context): encoded dict must keep a present nil, got \\(String(describing: map["dict"]))")
    }
    guard let pair = map["pair"] as? [Any?], pair.count == 2, pair[0] == nil else {
        fail("\\(context): encoded tuple must keep a nil slot, got \\(String(describing: map["pair"]))")
    }
    guard let variant = map["variant"] as? [String: Any?], variant.keys.contains("label"), variant["label"]! == nil else {
        fail("\\(context): encoded union must keep a present nil field, got \\(String(describing: map["variant"]))")
    }
}

func explicitNil() -> [String: Any?] { [
    "top": nil,
    "opt": nil,
    "inner": ["name": nil] as [String: Any?],
    "list": ["a", nil] as [Any?],
    "dict": ["x": nil, "y": 1.0] as [String: Any?],
    "pair": [nil, 2.0] as [Any?],
    "variant": ["kind": "filled", "label": nil] as [String: Any?],
] }

func nsNull() -> [String: Any?] { [
    "top": NSNull(),
    "opt": NSNull(),
    "inner": ["name": NSNull()] as [String: Any?],
    "list": ["a", NSNull()] as [Any?],
    "dict": ["x": NSNull(), "y": 1.0] as [String: Any?],
    "pair": [NSNull(), 2.0] as [Any?],
    "variant": ["kind": "filled", "label": NSNull()] as [String: Any?],
] }

func absentKeys() -> [String: Any?] { [
    "inner": [:] as [String: Any?],
    "list": ["a", nil] as [Any?],
    "dict": ["x": nil, "y": 1.0] as [String: Any?],
    "pair": [nil, 2.0] as [Any?],
    "variant": ["kind": "filled"] as [String: Any?],
] }

func foundationPayload() -> [String: Any?] {
    let json = #"{"top":null,"opt":null,"inner":{"name":null},"list":["a",null],"dict":{"x":null,"y":1},"pair":[null,2],"variant":{"kind":"filled","label":null}}"#
    guard let object = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else {
        fail("fixture JSON did not parse")
    }
    return object.mapValues { Optional($0) }
}

@main
struct NestedNullMain {
    static func main() async {
        let cases: [(String, [String: Any?])] = [
            ("explicit nil", explicitNil()),
            ("NSNull", nsNull()),
            ("absent keys", absentKeys()),
            ("Foundation JSON", foundationPayload()),
        ]
        for (context, payload) in cases {
            let provider = EchoProvider()
            let adapter = CompileNestedNullContract().inbound(provider)
            let wire: Any?
            do {
                wire = try await adapter.invoke(member: "echo", payload: payload)
            } catch {
                fail("\\(context): inbound decode threw \\(error)")
            }
            guard let p = provider.received else { fail("\\(context): provider was not called") }
            guard case .filled(let pv) = p.variant else { fail("\\(context): wrong variant") }
            requireAllNil(
                top: p.top, opt: p.opt, name: p.inner.name, list: p.list, dict: p.dict,
                v0: p.pair.v0, v1: p.pair.v1, label: pv.label, context
            )
            requireEncodedNestedNil(wire, context)

            let client = CompileNestedNullContract().outbound(EchoCaller(payload))
            let params = EchoParams(
                inner: EchoParamsInner(), list: [], dict: [:],
                pair: EchoParamsPair(v0: nil, v1: 0), variant: .filled(EchoParamsVariantFilled())
            )
            let r: EchoResult
            do {
                r = try await client.echo(params)
            } catch {
                fail("\\(context): outbound result decode threw \\(error)")
            }
            guard case .filled(let rv) = r.variant else { fail("\\(context): wrong result variant") }
            requireAllNil(
                top: r.top, opt: r.opt, name: r.inner.name, list: r.list, dict: r.dict,
                v0: r.pair.v0, v1: r.pair.v1, label: rv.label, "\\(context) (result)"
            )
        }
    }
}
`;
}

// BridgeState provider: the value held at provide() is what the engine sees
// first, every later assignment reaches the engine sink synchronously and in
// order, and a cancelled sink receives nothing more.
function swiftBridgeStateRunMain(): string {
  return `
final class SessionProvider: CompileStateRun {
    let session = BridgeState(Session(user: "initial", count: 0))
    let ready = BridgeState(false)
    var pingOnMain: [Bool] = []
    func ping() { pingOnMain.append(Thread.isMainThread) }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\\n").data(using: .utf8)!)
    Foundation.exit(1)
}

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fail(message) }
}

final class Wires {
    var all: [Any?] = []
}

/// Engine stand-in: calls the adapter from a nonisolated context with the
/// dispatch the engine would set for the binding.
final class Pinger: @unchecked Sendable {
    let adapter: any InboundContractAdapter
    init(_ adapter: any InboundContractAdapter) { self.adapter = adapter }
    nonisolated func ping(_ dispatch: BridgeDispatch) async throws {
        _ = try await BridgeDispatchContext.$current.withValue(dispatch) {
            try await adapter.invoke(member: "ping", payload: nil)
        }
    }
}

func user(_ wire: Any?) -> String? { (wire as? [String: Any?])?["user"] as? String }

@main
struct StateRunMain {
    static func main() async {
        let provider = SessionProvider()
        provider.session.value = Session(user: "before-provide", count: 1)

        let adapter = CompileStateRunContract().inbound(provider)
        guard let session = adapter.stateSources()["session"] else { fail("missing session source") }
        guard let ready = adapter.stateSources()["ready"] else { fail("missing ready source") }

        let wires = Wires()
        let token = session.attach { wires.all.append($0) }
        require(wires.all.count == 1, "attach must deliver the current value synchronously")
        require(user(wires.all[0]) == "before-provide", "an assignment before provide() was lost")

        provider.session.update { $0.count += 1; $0.user = "updated" }
        provider.session.value = Session(user: "last", count: 9)
        require(wires.all.count == 3, "assignments must reach the sink inside the setter")
        require(user(wires.all[1]) == "updated" && user(wires.all[2]) == "last", "out of order")
        require((wires.all[2] as? [String: Any?])?["count"] as? Double == 9
            || (wires.all[2] as? [String: Any?])?["count"] as? Int == 9, "count not encoded")

        let flags = Wires()
        let readyToken = ready.attach { flags.all.append($0) }
        provider.ready.value = false
        provider.ready.value = true
        require(flags.all.map { $0 as? Bool } == [false, true], "Equatable values conflate equal assignments")
        readyToken.cancel()

        token.cancel()
        provider.session.value = Session(user: "after-cancel", count: 0)
        require(wires.all.count == 3, "a cancelled sink must not receive values")

        // Generated fire calls go through bridgeKitDispatch: inline for .engine,
        // on the main thread when the engine marks the call as .main.
        do {
            let pinger = Pinger(adapter)
            try await pinger.ping(.engine)
            try await pinger.ping(.main)
        } catch {
            fail("ping threw \\(error)")
        }
        require(provider.pingOnMain == [false, true], "fire dispatch: got \\(provider.pingOnMain)")

        var iterator = provider.session.values.makeAsyncIterator()
        let current = await iterator.next()
        require(current?.user == "after-cancel", "values must start with the current value")
    }
}
`;
}

describeOnMac('Swift real compiler harness', () => {
  it('proves a deliberately malformed baseline fails swiftc for a compiler reason', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'bridgekit-known-bad-swift-'));
    const badFile = path.join(workspace, 'KnownBad.swift');
    writeFileSync(
      badFile,
      'import BridgeKit\nfunc knownBad() { let value: String = 42 }\n',
      'utf8',
    );

    try {
      const result = swiftcTypecheck(badFile);

      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain('cannot convert value of type');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('typechecks a known-good fixture with the committed BridgeKit simulator framework', () => {
    const outDir = generateSwift(
      {
        'known-good.contract.ts': `import { defineContract, t } from '@gamitolab/bridgekit/contract';\nexport const KnownGood = defineContract('compile.known-good', { methods: { greet: t.query(t.object({ name: t.string() }), t.string()) } });\n`,
      },
      'known-good',
    );

    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();

    expectSwift5AndSwift6MainActor(swiftFile as string);
  });

  it('typechecks CLI-01 Swift enum result boundary decode', () => {
    const enumFixture = readFileSync(path.join(fixturesDir, 'schema-kinds.fixture.ts'), 'utf8');
    const outDir = generateSwift({ 'schema-kinds.contract.ts': enumFixture }, 'schema-kinds');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();

    const result = swiftcTypecheck(swiftFile as string);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output.trim()).toBe('');
  });

  it('executes CLI-02 Swift state provider encode and caller decode round-trip', () => {
    const stateFixture = readFileSync(path.join(fixturesDir, 'state-compound.fixture.ts'), 'utf8');
    const outDir = generateSwift({ 'state-compound.contract.ts': stateFixture }, 'state-compound');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();

    const workspace = makeWorkspace('state-round-trip-runtime');
    const programPath = path.join(workspace, 'StateRoundTrip.swift');
    const binPath = path.join(workspace, 'StateRoundTrip');
    const generatedSource = readFileSync(swiftFile as string, 'utf8').replace(
      /^import BridgeKit\n/m,
      '',
    );
    writeFileSync(
      programPath,
      [swiftBridgeKitStubs(), generatedSource, swiftStateRoundTripMain()].join('\n'),
      'utf8',
    );

    const compile = swiftcExecutable(programPath, binPath);
    expect(compile.status).toBe(0);

    const run = spawnSync(binPath, [], { cwd: workspace, encoding: 'utf8' });
    if (run.status !== 0) {
      throw new Error(
        `Swift state round-trip runtime gate failed (${run.status}):\n${run.stdout}\n${run.stderr}`,
      );
    }
    expect(run.status).toBe(0);
    expect(`${run.stdout}\n${run.stderr}`.trim()).toBe('');
  });

  it('typechecks CLI-03 Swift params collision with suffixed caller types', () => {
    const collisionFixture = readFileSync(path.join(fixturesDir, 'collision.fixture.ts'), 'utf8');
    const outDir = generateSwift({ 'collision.contract.ts': collisionFixture }, 'collision');
    const swiftFiles = generatedSwiftFiles(outDir);

    const dashFile = swiftFiles.find((fileName) => fileName.includes('CompileCollisionName'));
    expect(dashFile).toBeDefined();

    const source = readFileSync(dashFile as string, 'utf8');
    const suffixedParamsMatch = source.match(/struct (FooBarParams_[A-Za-z0-9_]+)/);
    expect(suffixedParamsMatch).not.toBeNull();
    const suffixedParams = suffixedParamsMatch?.[1] as string;
    expect(source).toContain(`func fooBar(_ params: ${suffixedParams}) async throws -> String`);
    expect(source).toContain(`decode${suffixedParams}(payload ?? [:])`);
    expect(source).toContain(`encode${suffixedParams}(params)`);

    const results = swiftFiles.map((swiftFile) => swiftcTypecheck(swiftFile));
    for (const result of results) {
      expect(result.status).toBe(0);
      expect(`${result.stdout}\n${result.stderr}`.trim()).toBe('');
    }
  });

  it('typechecks an N0c ping/dismiss/state contract in Swift 5 and Swift 6 + MainActor', () => {
    const outDir = generateSwift(
      {
        'n0c.contract.ts': `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const N0c = defineContract('compile.n0c', {
  methods: {
    ping: t.query(t.object({ nonce: t.string() }), t.object({ nonce: t.string() })),
    dismiss: t.fire(t.object({ id: t.string() })),
  },
  state: {
    ready: t.state(t.boolean(), false),
  },
});
`,
      },
      'n0c',
    );

    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    const source = readFileSync(swiftFile as string, 'utf8');
    expect(source).toContain('#if swift(>=6.0)');
    expect(source).toContain('nonisolated');
    expect(source).not.toContain('#if compiler');
    expect(source).toContain('struct PingParams: Sendable');

    expectSwift5AndSwift6MainActor(swiftFile as string);
  });

  it('executes a BridgeState provider in Swift 5 and Swift 6 and passes the Swift 6 + MainActor gate', () => {
    const outDir = generateSwift(
      {
        'state-run.contract.ts': `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const StateRun = defineContract('compile.state-run', {
  methods: { ping: t.fire() },
  state: {
    session: t.state(t.object({ user: t.string(), count: t.number() }), { user: 'declared', count: 0 }),
    ready: t.state(t.boolean(), false),
  },
});
`,
      },
      'state-run',
    );
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();
    const source = readFileSync(swiftFile as string, 'utf8');
    expect(source).toContain('var session: BridgeState<Session> { get }');
    expect(source).toContain('var ready: BridgeState<Bool> { get }');
    expect(source).not.toContain('stateStreams');
    expect(source).not.toMatch(/BridgeStateSource\([^\n]*Task/);

    const gateWorkspace = makeWorkspace('state-run-swift6-mainactor');
    const combined = path.join(gateWorkspace, 'GeneratedWithStubs.swift');
    writeGeneratedWithRuntimeStubs(swiftFile as string, combined);
    const gate = swiftcCompileSwift6MainActor(combined);
    if (gate.status !== 0) {
      throw new Error(
        `Swift 6 + MainActor compile failed (${gate.status}):\n${gate.stdout}\n${gate.stderr}`,
      );
    }

    const workspace = makeWorkspace('state-run-runtime');
    const programPath = path.join(workspace, 'StateRun.swift');
    const generatedSource = source.replace(/^import BridgeKit\n/m, '');
    writeFileSync(
      programPath,
      [swiftBridgeKitStubs(), generatedSource, swiftBridgeStateRunMain()].join('\n'),
      'utf8',
    );
    for (const swiftVersion of ['5', '6']) {
      const bin = path.join(workspace, `StateRun-swift${swiftVersion}`);
      const compile = spawnSync(
        '/usr/bin/swiftc',
        ['-parse-as-library', '-swift-version', swiftVersion, programPath, '-o', bin],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      if (compile.status !== 0) {
        throw new Error(
          `Swift ${swiftVersion} BridgeState program failed to compile:\n${compile.stderr}`,
        );
      }
      const run = spawnSync(bin, [], { cwd: workspace, encoding: 'utf8' });
      if (run.status !== 0) {
        throw new Error(
          `Swift ${swiftVersion} BridgeState runtime gate failed (${run.status}):\n${run.stdout}\n${run.stderr}`,
        );
      }
      expect(`${run.stdout}\n${run.stderr}`.trim()).toBe('');
    }
  });

  it('typechecks CLI-04 Swift keyword and literal escaping fixture', () => {
    const keywordsFixture = readFileSync(path.join(fixturesDir, 'keywords.fixture.ts'), 'utf8');
    const outDir = generateSwift({ 'keywords.contract.ts': keywordsFixture }, 'keywords');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();

    const result = swiftcTypecheck(swiftFile as string);

    expect(result.status).toBe(0);
  });

  it('executes B-02 Swift decode of nested null as present nil, NSNull and absent key', () => {
    const fixture = readFileSync(path.join(fixturesDir, 'nested-null.fixture.ts'), 'utf8');
    const outDir = generateSwift({ 'nested-null.contract.ts': fixture }, 'nested-null');
    const [swiftFile] = generatedSwiftFiles(outDir);
    expect(swiftFile).toBeDefined();

    // The new decode helper must stay valid under the Swift 6 MainActor gate.
    expectSwift5AndSwift6MainActor(swiftFile as string);

    const workspace = makeWorkspace('nested-null-runtime');
    const programPath = path.join(workspace, 'NestedNull.swift');
    const binPath = path.join(workspace, 'NestedNull');
    const generatedSource = readFileSync(swiftFile as string, 'utf8').replace(
      /^import BridgeKit\n/m,
      '',
    );
    writeFileSync(
      programPath,
      [swiftBridgeKitStubs(), generatedSource, swiftNestedNullMain()].join('\n'),
      'utf8',
    );

    // Build and run in both language modes: consumers compile the generated
    // isBridgeNull helper with whatever Swift mode their app uses.
    for (const swiftVersion of ['5', '6']) {
      const versionBin = `${binPath}-swift${swiftVersion}`;
      const compile = spawnSync(
        '/usr/bin/swiftc',
        ['-parse-as-library', '-swift-version', swiftVersion, programPath, '-o', versionBin],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      if (compile.status !== 0) {
        throw new Error(
          `Swift ${swiftVersion} nested-null program failed to compile:\n${compile.stderr}`,
        );
      }

      const run = spawnSync(versionBin, [], { cwd: workspace, encoding: 'utf8' });
      if (run.status !== 0) {
        throw new Error(
          `Swift ${swiftVersion} nested-null runtime gate failed (${run.status}):\n${run.stdout}\n${run.stderr}`,
        );
      }
      expect(`${run.stdout}\n${run.stderr}`.trim()).toBe('');
    }
  });
});
