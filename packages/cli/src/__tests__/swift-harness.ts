// swift-harness.ts — shared helpers for the Swift real-compiler tests.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const describeOnMac = process.platform === 'darwin' ? describe : describe.skip;

export const cliRoot = process.cwd();
export const repoRoot = path.resolve(cliRoot, '../..');
export const cliEntry = path.join(cliRoot, 'dist/index.js');
export const swiftFrameworkDir = path.join(
  repoRoot,
  'packages/core/ios-facade/ios-arm64_x86_64-simulator',
);
export const fixturesDir = path.join(cliRoot, 'src/__tests__/fixtures');

export function ensureBuiltCli(): void {
  if (!existsSync(cliEntry)) {
    throw new Error(
      `CLI dist entry is missing. Run pnpm --filter @gamitolab/bridgekit-cli build before compiler harness tests: ${cliEntry}`,
    );
  }
}

export function makeWorkspace(name: string): string {
  const parent = path.join(cliRoot, 'build/compile-swift');
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(path.join(parent, `${name}-`));
}

export function generateSwift(contractFiles: Record<string, string>, name: string): string {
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

export function generatedSwiftFiles(outDir: string): string[] {
  return readdirSync(outDir)
    .filter((fileName) => fileName.endsWith('.swift'))
    .map((fileName) => path.join(outDir, fileName));
}

export function simulatorSdkPath(): string {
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
export function swiftcTypecheck(filePath: string) {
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

export function swiftcCompileSwift6MainActor(filePath: string) {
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

export function writeGeneratedWithRuntimeStubs(generatedPath: string, destPath: string): void {
  const generated = readFileSync(generatedPath, 'utf8').replace(/^import BridgeKit\n/m, '');
  writeFileSync(destPath, `${swiftBridgeKitStubs()}\n${generated}`, 'utf8');
}

// Host-like typecheck. The committed facade re-exports Foundation (its umbrella
// header imports it with `export *`) and the stub files start with
// `import Foundation`, so both hid a generated file that used NSNull without
// importing Foundation. A host on the SPM BridgeKit module gets no implicit
// Foundation: build the stubs as a separate `BridgeKit` module (no re-export)
// and typecheck the generated file against it, as a host target compiles it.
export function buildHostLikeStubModule(): string {
  const workspace = makeWorkspace('host-like');
  const stubsPath = path.join(workspace, 'BridgeKit.swift');
  writeFileSync(stubsPath, swiftBridgeKitStubs(), 'utf8');
  const emit = spawnSync(
    '/usr/bin/swiftc',
    [
      '-emit-module',
      '-parse-as-library',
      '-module-name',
      'BridgeKit',
      '-swift-version',
      '5',
      stubsPath,
      '-emit-module-path',
      path.join(workspace, 'BridgeKit.swiftmodule'),
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (emit.status !== 0) {
    throw new Error(`stub BridgeKit module failed to build:\n${emit.stderr}`);
  }
  return workspace;
}

export function hostLikeTypecheck(modulesDir: string, filePath: string, swiftVersion: '5' | '6') {
  const args = ['-typecheck', '-swift-version', swiftVersion];
  if (swiftVersion === '6') args.push('-strict-concurrency=complete');
  args.push('-I', modulesDir, filePath);
  return spawnSync('/usr/bin/swiftc', args, { cwd: repoRoot, encoding: 'utf8' });
}

/** Typechecks like a host target; returns each mode's compiler output. */
export function expectHostLikeTypecheck(
  generatedPath: string,
  swiftVersions: Array<'5' | '6'> = ['5', '6'],
): Record<string, string> {
  const modulesDir = buildHostLikeStubModule();
  const outputs: Record<string, string> = {};
  for (const swiftVersion of swiftVersions) {
    const check = hostLikeTypecheck(modulesDir, generatedPath, swiftVersion);
    if (check.status !== 0) {
      throw new Error(
        `Host-like Swift ${swiftVersion} typecheck failed (${check.status}):\n${check.stdout}\n${check.stderr}`,
      );
    }
    outputs[swiftVersion] = `${check.stdout}\n${check.stderr}`.trim();
  }
  return outputs;
}

// Default gate: host-like Swift 5 + Swift 6, then the Swift 6 + MainActor
// region-isolation compile. The committed facade is opt-in (see below).
export function expectSwift5AndSwift6MainActor(generatedPath: string): void {
  expectHostLikeTypecheck(generatedPath);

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

export function swiftcExecutable(sourcePath: string, outputPath: string) {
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
export const decodeErrorSourcePath = path.join(
  repoRoot,
  'packages/core/ios/runtime/BridgeKitDecodeError.swift',
);

// The real engine BridgeState holder, inlined like BridgeKitDecodeError above:
// generated provider protocols declare `BridgeState<T>` and inbound adapters
// build `BridgeStateSource`, so the harness must run the shipped semantics.
export const bridgeStateSourcePath = path.join(
  repoRoot,
  'packages/core/ios/engine/BridgeState.swift',
);

export const bridgeDispatchSourcePath = path.join(
  repoRoot,
  'packages/core/ios/engine/BridgeDispatch.swift',
);

export function swift6NonisolatedBridgeDispatch(src: string): string {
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

export function swift6NonisolatedBridgeState(src: string): string {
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

export function swift6NonisolatedRuntimeHelpers(src: string): string {
  return src
    .replaceAll(
      'public struct BridgeKitDecodeError',
      'nonisolated public struct BridgeKitDecodeError',
    )
    .replaceAll('@inline(__always)\npublic func ', '@inline(__always)\nnonisolated public func ')
    .replaceAll('\npublic func ', '\nnonisolated public func ');
}

// The real engine BridgeKitError (the error generated adapters throw for an
// unknown member), sliced out of the engine file it lives in.
const bridgeKitErrorSourcePath = path.join(
  repoRoot,
  'packages/core/ios/engine/OutboundCallerImpl.swift',
);

function bridgeKitErrorSource(): string {
  const file = readFileSync(bridgeKitErrorSourcePath, 'utf8');
  const start = file.indexOf('public struct BridgeKitError');
  const end = file.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error('BridgeKitError not found in OutboundCallerImpl.swift');
  return file.slice(start, end + 3);
}

export function swiftBridgeKitStubs(): string {
  const decodeErrorSource = readFileSync(decodeErrorSourcePath, 'utf8');
  const errorSource = bridgeKitErrorSource();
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
nonisolated ${errorSource}
#else
${decodeErrorSource}
${errorSource}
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

/**
 * Compile generated Swift files together with the runtime stubs and a `@main`
 * program, then run it, in each Swift language mode. The program reports
 * failures on stderr with a non-zero exit.
 */
export function expectGeneratedProgramRuns(
  name: string,
  generatedFiles: string[],
  mainSource: string,
  swiftVersions: Array<'5' | '6'> = ['5', '6'],
): void {
  const workspace = makeWorkspace(`${name}-runtime`);
  const programPath = path.join(workspace, `${name}.swift`);
  const generated = generatedFiles.map((file) =>
    readFileSync(file, 'utf8')
      .replace(/^import BridgeKit\n/m, '')
      .replace(/^import Foundation\n/m, ''),
  );
  writeFileSync(programPath, [swiftBridgeKitStubs(), ...generated, mainSource].join('\n'), 'utf8');
  for (const swiftVersion of swiftVersions) {
    const bin = path.join(workspace, `${name}-swift${swiftVersion}`);
    const compile = spawnSync(
      '/usr/bin/swiftc',
      ['-parse-as-library', '-swift-version', swiftVersion, programPath, '-o', bin],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    if (compile.status !== 0) {
      throw new Error(
        `Swift ${swiftVersion} ${name} program failed to compile:\n${compile.stderr}`,
      );
    }
    // A hung program (an AsyncStream that never finishes) fails instead of blocking.
    const run = spawnSync(bin, [], { cwd: workspace, encoding: 'utf8', timeout: 60_000 });
    if (run.status !== 0) {
      throw new Error(
        `Swift ${swiftVersion} ${name} program failed (${run.status}):\n${run.stdout}\n${run.stderr}`,
      );
    }
  }
}

/** Shared Swift test-program prelude: fail/require helpers. */
export const SWIFT_PROGRAM_PRELUDE = `
func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\\n").data(using: .utf8)!)
    Foundation.exit(1)
}

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fail(message) }
}
`;
