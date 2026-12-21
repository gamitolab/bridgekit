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

// ---- The BridgeKit module generated code is compiled against ------------------
//
// Built from the REAL sources, by rule: every Swift file under ios/runtime plus
// the engine files listed below, compiled in Swift 5 language mode (as the
// shipped engine is) into its own `BridgeKit` module. Generated code is then
// typechecked, compiled and linked against it exactly like a host target does:
// only `import BridgeKit`, no implicit Foundation re-export, in Swift 5 or
// Swift 6 mode. Nothing is hand-copied, so a runtime or engine change cannot
// leave a stale stub behind; a new dependency on an engine file that is not
// listed fails the build with a message that names that file.

export const iosRuntimeDir = path.join(repoRoot, 'packages/core/ios/runtime');
export const iosEngineDir = path.join(repoRoot, 'packages/core/ios/engine');

/**
 * Engine files generated code (and the test programs) depend on. Everything
 * else in ios/engine is Router/Nitro plumbing that generated code never sees.
 */
export const ENGINE_FILES_FOR_GENERATED_CODE = [
  'BindingEntry.swift', // InboundContractAdapter, Binding, CloseReason
  'BridgeContractDefinition.swift', // BridgeContractDefinition, OutboundCaller
  'BridgeDispatch.swift', // BridgeDispatch, bridgeKitDispatch
  'BridgeKitDiagnostics.swift', // used by bridgeKitReportDecodeError (runtime)
  'BridgeState.swift', // BridgeState, BridgeStateSource
  'BridgeUnknownMemberError.swift', // unknown-member error thrown by adapters
] as const;

export function bridgeKitModuleSources(): string[] {
  const runtime = readdirSync(iosRuntimeDir)
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join(iosRuntimeDir, f));
  const engine = ENGINE_FILES_FOR_GENERATED_CODE.map((f) => {
    const file = path.join(iosEngineDir, f);
    if (!existsSync(file)) {
      throw new Error(
        `ENGINE_FILES_FOR_GENERATED_CODE lists ${f}, which no longer exists in packages/core/ios/engine`,
      );
    }
    return file;
  });
  return [...runtime, ...engine];
}

/** Engine files that declare `symbol` at top level (for the missing-file message). */
function engineFilesDeclaring(symbol: string): string[] {
  const decl = new RegExp(
    `^(?:public |internal |open |final |@[A-Za-z]+ )*(?:struct|class|enum|protocol|func|typealias|actor|let|var) ${symbol}\\b`,
    'm',
  );
  return readdirSync(iosEngineDir)
    .filter((f) => f.endsWith('.swift'))
    .filter((f) => decl.test(readFileSync(path.join(iosEngineDir, f), 'utf8')));
}

/** Readable explanation when the module does not build. */
export function explainBridgeKitModuleFailure(
  stderr: string,
  compiledSources: string[] = bridgeKitModuleSources(),
): string {
  const compiled = new Set(compiledSources.map((f) => path.basename(f)));
  const missing = [
    ...new Set(
      [...stderr.matchAll(/cannot find (?:type )?'([A-Za-z_][A-Za-z0-9_]*)' in scope/g)].map(
        (m) => m[1] as string,
      ),
    ),
  ];
  const hints = missing.map((symbol) => {
    const files = engineFilesDeclaring(symbol).filter((f) => !compiled.has(f));
    return files.length > 0
      ? `- '${symbol}' is declared in packages/core/ios/engine/${files.join(', ')}, which is not in ENGINE_FILES_FOR_GENERATED_CODE (swift-harness.ts): add it there.`
      : `- '${symbol}' is not declared in any engine file outside ENGINE_FILES_FOR_GENERATED_CODE.`;
  });
  return [
    'The BridgeKit module for generated code (ios/runtime/*.swift + ENGINE_FILES_FOR_GENERATED_CODE) did not build.',
    ...hints,
    '',
    stderr,
  ].join('\n');
}

let bridgeKitModuleDir: string | undefined;

/**
 * Build (once per test file) `libBridgeKit.dylib` and `BridgeKit.swiftmodule`
 * from the real sources, with testing enabled so test programs can reach
 * internal API through `@testable import BridgeKit`. Returns the directory.
 */
export function buildBridgeKitModule(): string {
  if (bridgeKitModuleDir !== undefined) return bridgeKitModuleDir;
  const workspace = makeWorkspace('bridgekit-module');
  const build = compileBridgeKitModule(bridgeKitModuleSources(), workspace);
  if (build.status !== 0) throw new Error(explainBridgeKitModuleFailure(build.stderr));
  bridgeKitModuleDir = workspace;
  return workspace;
}

/** Compile `sources` into libBridgeKit.dylib + BridgeKit.swiftmodule in `outDir`. */
export function compileBridgeKitModule(sources: string[], outDir: string) {
  return spawnSync(
    '/usr/bin/swiftc',
    [
      '-emit-library',
      '-emit-module',
      '-parse-as-library',
      '-enable-testing',
      '-module-name',
      'BridgeKit',
      '-swift-version',
      '5',
      ...sources,
      '-emit-module-path',
      path.join(outDir, 'BridgeKit.swiftmodule'),
      '-Xlinker',
      '-install_name',
      '-Xlinker',
      '@rpath/libBridgeKit.dylib',
      '-o',
      path.join(outDir, 'libBridgeKit.dylib'),
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
}

/** Kept for existing call sites: the module directory to pass as `-I`. */
export function buildHostLikeStubModule(): string {
  return buildBridgeKitModule();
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
  const modulesDir = buildBridgeKitModule();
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

/**
 * Swift 6 + complete concurrency + MainActor default isolation, compiled to an
 * object (region-isolation diagnostics are SIL-only, so `-typecheck` would be a
 * false negative), against the BridgeKit module.
 */
export function swiftcCompileSwift6MainActor(filePath: string) {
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
      '-I',
      buildBridgeKitModule(),
      filePath,
      '-o',
      objectPath,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
}

// Default gate: host-like Swift 5 + Swift 6, then the Swift 6 + MainActor
// region-isolation compile. The committed facade is opt-in.
export function expectSwift5AndSwift6MainActor(generatedPath: string): void {
  expectHostLikeTypecheck(generatedPath);
  const swift6 = swiftcCompileSwift6MainActor(generatedPath);
  if (swift6.status !== 0) {
    throw new Error(
      `Swift 6 + MainActor compile failed (${swift6.status}):\n${swift6.stdout}\n${swift6.stderr}`,
    );
  }
  expect(swift6.status).toBe(0);
}

/**
 * Compile generated Swift files together with a `@main` program against the
 * BridgeKit module (linked), then run it, in each Swift language mode. The
 * program may use internal BridgeKit API (`@testable import`). It reports
 * failures on stderr with a non-zero exit.
 */
export function expectGeneratedProgramRuns(
  name: string,
  generatedFiles: string[],
  mainSource: string,
  swiftVersions: Array<'5' | '6'> = ['5', '6'],
): void {
  const moduleDir = buildBridgeKitModule();
  const workspace = makeWorkspace(`${name}-runtime`);
  const programPath = path.join(workspace, `${name}.swift`);
  const generated = generatedFiles.map((file) =>
    readFileSync(file, 'utf8')
      .replace(/^import BridgeKit\n/m, '')
      .replace(/^import Foundation\n/m, ''),
  );
  writeFileSync(
    programPath,
    ['@testable import BridgeKit', 'import Foundation', ...generated, mainSource].join('\n'),
    'utf8',
  );
  for (const swiftVersion of swiftVersions) {
    const bin = path.join(workspace, `${name}-swift${swiftVersion}`);
    const compile = spawnSync(
      '/usr/bin/swiftc',
      [
        '-parse-as-library',
        '-swift-version',
        swiftVersion,
        '-I',
        moduleDir,
        '-L',
        moduleDir,
        '-lBridgeKit',
        '-Xlinker',
        '-rpath',
        '-Xlinker',
        moduleDir,
        programPath,
        '-o',
        bin,
      ],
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
    expect(`${run.stdout}\n${run.stderr}`.trim()).toBe('');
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
