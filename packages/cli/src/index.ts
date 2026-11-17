#!/usr/bin/env node
// ---------------------------------------------------------------------------
// src/index.ts — `bridgekit` entry point
// ---------------------------------------------------------------------------

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { glob } from 'node:fs/promises';
import path from 'node:path';
import { checkDrift, listPrunableGeneratedOrphans } from './check.js';
import { CliError } from './cliError.js';
import { runCompat } from './compat.js';
import type { EmitResult } from './emit/assemble.js';
import { resolveContractNames } from './emit/assemble.js';
import {
  contractIdToPackage,
  emitKotlinContract,
  findKotlinTypeCollisions,
  type KotlinEmitResult,
} from './emit/kotlin.js';
import {
  emitSwiftContract,
  findSwiftNameCollisions,
  formatSwiftNameCollisions,
} from './emit/swift.js';
import type { RawContractToken } from './load.js';
import { loadContractsFromFile } from './load.js';
import { bridgekitCliVersion, buildLock, type LockFile, readLock, writeLock } from './lock.js';
import { dim, ok, warn } from './theme.js';

// ---- help ------------------------------------------------------------------

function printHelp(): void {
  process.stdout.write(
    [
      '',
      'Usage',
      '  bridgekit <subcommand> [options]',
      '',
      'Subcommands',
      '  generate    Emit Kotlin/Swift files from contract definitions',
      '  compat      Compare two bridgekit.lock files and classify each change',
      '',
      'Options (generate)',
      '  --contracts <glob>    Glob for contract files (default: **/*.contract.ts)',
      '  --out-dir <path>      Output directory (default: bridgekit/generated)',
      '  --package <pkg>       Kotlin package override (default: derived from contract id)',
      '  --check               Diff against out-dir (and the --into mirror) instead of writing; exit 1 on drift',
      '  --into <path>         Mirror output to this path after generating',
      '  --platform <k|s>      Target platform: kotlin (default) or swift',
      '  --module <Name>       Swift import module (default: BridgeKit)',
      '  --swift-access <lvl>  Swift access level: internal (default), public or package',
      '  --header <text|@file> Text placed right after the generated marker line of every file',
      '  --footer <text|@file> Text placed after the last line of every file',
      '',
      'Usage (compat)',
      '  bridgekit compat <old.lock> <new.lock> [--json]',
      '  Exit 0: no breaking change. Exit 1: something is breaking. Exit 2: unreadable lock.',
      '',
      'Examples',
      '  bridgekit generate',
      '  bridgekit generate --contracts "src/**/*.contract.ts" --out-dir android/bridgekit',
      '  bridgekit generate --check',
      '  bridgekit generate --platform swift --out-dir ios/bridgekit',
      '  bridgekit generate --into ../Android.Application/features/lia/bridgekit',
      '  bridgekit compat host-1.4.0/bridgekit.lock android/bridgekit/bridgekit.lock',
      '',
    ].join('\n'),
  );
}

// ---- option parsing --------------------------------------------------------

interface BridgekitOptions {
  contracts: string;
  outDir: string;
  kotlinPackage?: string;
  check: boolean;
  into?: string;
  platform: 'kotlin' | 'swift';
  moduleName: string;
  swiftAccess?: SwiftAccessOption;
  header?: string;
  footer?: string;
}

type SwiftAccessOption = 'internal' | 'public' | 'package';
const SWIFT_ACCESS_LEVELS: readonly SwiftAccessOption[] = ['internal', 'public', 'package'];

/** `--header`/`--footer` value: literal text, or `@path` read relative to cwd (final newline dropped). */
function readTextOption(value: string, option: string, cwd: string): string {
  if (!value.startsWith('@')) return value;
  const filePath = path.resolve(cwd, value.slice(1));
  if (!existsSync(filePath)) {
    throw new CliError(`${option} file not found: ${filePath}`);
  }
  return readFileSync(filePath, 'utf8').replace(/\r?\n$/, '');
}

function parseArgs(args: string[], cwd: string): BridgekitOptions {
  const opts: BridgekitOptions = {
    contracts: '**/*.contract.ts',
    outDir: 'bridgekit/generated',
    check: false,
    platform: 'kotlin',
    moduleName: 'BridgeKit',
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    switch (arg) {
      case '--contracts':
        opts.contracts = readOptionValue(args, i, '--contracts');
        i++;
        break;
      case '--out-dir':
        opts.outDir = readOptionValue(args, i, '--out-dir');
        i++;
        break;
      case '--package':
        opts.kotlinPackage = readOptionValue(args, i, '--package');
        i++;
        break;
      case '--check':
        opts.check = true;
        break;
      case '--into':
        opts.into = readOptionValue(args, i, '--into');
        i++;
        break;
      case '--platform': {
        const p = readOptionValue(args, i, '--platform');
        i++;
        if (p !== 'kotlin' && p !== 'swift') {
          throw new CliError(`--platform must be 'kotlin' or 'swift', got: ${p}`);
        }
        opts.platform = p;
        break;
      }
      case '--module':
        opts.moduleName = readOptionValue(args, i, '--module');
        i++;
        break;
      case '--swift-access': {
        const level = readOptionValue(args, i, '--swift-access');
        i++;
        if (!(SWIFT_ACCESS_LEVELS as readonly string[]).includes(level)) {
          throw new CliError(
            `--swift-access must be 'internal', 'public' or 'package', got: ${level}`,
          );
        }
        opts.swiftAccess = level as SwiftAccessOption;
        break;
      }
      case '--header':
        opts.header = readTextOption(readOptionValue(args, i, '--header'), '--header', cwd);
        i++;
        break;
      case '--footer':
        opts.footer = readTextOption(readOptionValue(args, i, '--footer'), '--footer', cwd);
        i++;
        break;
      default:
        throw new CliError(`Unknown option: ${arg}`);
    }
  }

  if (opts.swiftAccess !== undefined && opts.platform !== 'swift') {
    throw new CliError('--swift-access applies only to --platform swift');
  }
  return opts;
}

function readOptionValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value === '' || value.startsWith('-')) {
    throw new CliError(`${option} requires a value`);
  }
  return value;
}

// ---- glob with exclusions --------------------------------------------------

async function findContractFiles(pattern: string, cwd: string): Promise<string[]> {
  const files: string[] = [];

  // Use native fs.glob available throughout the supported Node range.
  for await (const entry of glob(pattern, {
    cwd,
    exclude: (f) => {
      const normalized = f.replace(/\\/g, '/');
      return normalized.includes('node_modules') || normalized.includes('/dist/');
    },
  })) {
    files.push(path.resolve(cwd, entry));
  }

  return files.sort();
}

// ---- generate --------------------------------------------------------------

function generatedFileNamesFromLock(
  lock: LockFile | null,
  platform: 'kotlin' | 'swift',
): Set<string> {
  if (!lock) return new Set();

  try {
    const contractIds = Object.keys(lock.contracts).sort();
    const contractNames = resolveContractNames(contractIds);
    const extension = (lock.platform ?? platform) === 'swift' ? 'swift' : 'kt';
    return new Set(
      contractIds.map((contractId) => `${contractNames.get(contractId)}Contract.${extension}`),
    );
  } catch {
    return new Set();
  }
}

function pruneGeneratedOrphans(
  directory: string,
  previousGeneratedFiles: ReadonlySet<string>,
  currentGeneratedFiles: ReadonlySet<string>,
): string[] {
  const removed: string[] = [];
  for (const fileName of listPrunableGeneratedOrphans(
    directory,
    previousGeneratedFiles,
    currentGeneratedFiles,
  )) {
    rmSync(path.join(directory, fileName));
    removed.push(fileName);
  }
  return removed;
}

/**
 * Emit Kotlin for every contract and fail before anything is written (or checked)
 * when two generated types share a name in one package or shadow a Kotlin type the
 * generated code uses (B-30). Existing names are never changed.
 */
function emitKotlinWithCollisionCheck(
  tokens: RawContractToken[],
  contractNames: Map<string, string>,
  opts: BridgekitOptions,
): KotlinEmitResult[] {
  const results = tokens.map((token) =>
    emitKotlinContract(
      token,
      contractIdToPackage(token.descriptor.id, opts.kotlinPackage),
      contractNames.get(token.descriptor.id),
      { header: opts.header, footer: opts.footer },
    ),
  );
  const report = findKotlinTypeCollisions(results);
  for (const warning of report.warnings) {
    process.stderr.write(warn(`Warning: ${warning}\n`));
  }
  if (report.errors.length > 0) {
    throw new CliError(
      `Generated Kotlin type names collide:\n${report.errors.map((e) => `  ${e}`).join('\n')}`,
    );
  }
  return results;
}

/**
 * Swift counterpart of emitKotlinWithCollisionCheck: every contract written to one
 * Swift output is checked together, with the same class names the emitter gets,
 * and generation fails before anything is written or checked.
 */
function emitSwiftWithCollisionCheck(
  tokens: RawContractToken[],
  contractNames: Map<string, string>,
  opts: BridgekitOptions,
): EmitResult[] {
  const collisions = findSwiftNameCollisions(
    tokens.map((token) => ({ token, className: contractNames.get(token.descriptor.id) })),
  );
  if (collisions.length > 0) {
    throw new CliError(formatSwiftNameCollisions(collisions));
  }
  return tokens.map((token) =>
    emitSwiftContract(
      token,
      contractIdToPackage(token.descriptor.id, opts.kotlinPackage),
      contractNames.get(token.descriptor.id),
      opts.moduleName,
      {
        accessLevel: opts.swiftAccess,
        header: opts.header,
        footer: opts.footer,
        generatorVersion: bridgekitCliVersion(),
      },
    ),
  );
}

async function runGenerate(opts: BridgekitOptions, cwd: string): Promise<number> {
  // Validate --into if provided
  if (opts.into !== undefined) {
    const intoPath = path.resolve(cwd, opts.into);
    if (!existsSync(intoPath)) {
      throw new CliError(`--into path does not exist: ${intoPath}. Create the directory first.`);
    }
  }

  // Find contract files
  const contractFiles = await findContractFiles(opts.contracts, cwd);
  if (contractFiles.length === 0) {
    if (opts.check) {
      process.stderr.write(warn(`Contracts glob matched zero contract files: ${opts.contracts}\n`));
      return 1;
    }
    process.stderr.write(warn(`No contract files found matching: ${opts.contracts}\n`));
    return 0;
  }

  // Load contracts via runtime import (schema-first path)
  const tokens: RawContractToken[] = [];

  for (const file of contractFiles) {
    const fileTokens = await loadContractsFromFile(file, { projectRoot: cwd });
    tokens.push(...fileTokens);
  }

  if (tokens.length === 0) {
    process.stderr.write(
      warn(
        `No contracts generated: matched contract files exported zero BridgeContract tokens. ` +
          `Ensure at least one matched file exports a contract created by defineContract().\n`,
      ),
    );
    if (opts.check) return 1;
    return 0;
  }

  // Emit contracts (Kotlin or Swift)
  const contractNames = resolveContractNames(tokens.map((token) => token.descriptor.id));
  const emitResults =
    opts.platform === 'swift'
      ? emitSwiftWithCollisionCheck(tokens, contractNames, opts)
      : emitKotlinWithCollisionCheck(tokens, contractNames, opts);

  // Build lock
  const lock = buildLock(tokens, opts.platform);
  const outDir = path.resolve(cwd, opts.outDir);
  const previousLock = readLock(outDir);
  const previousGeneratedFiles = generatedFileNamesFromLock(previousLock, opts.platform);

  // --check mode: diff and exit. With --into, the mirror is verified too: it is
  // what the host app actually compiles, so a stale mirror is drift.
  if (opts.check) {
    const diffs = checkDrift(emitResults, lock, outDir);
    if (opts.into !== undefined) {
      const intoPath = path.resolve(cwd, opts.into);
      for (const d of checkDrift(emitResults, lock, intoPath)) {
        diffs.push({ file: `${intoPath}: ${d.file}`, reason: d.reason });
      }
    }
    if (diffs.length === 0) {
      process.stdout.write(ok('No drift detected. Contract bindings are up to date.\n'));
      return 0;
    }
    const langLabel = opts.platform === 'swift' ? 'Swift' : 'Kotlin';
    process.stderr.write(warn(`Drift detected in generated ${langLabel} bindings:\n`));
    for (const d of diffs) {
      process.stderr.write(`  ${d.file}: ${d.reason}\n`);
    }
    process.stderr.write(dim('\nRun `bridgekit generate` to regenerate and commit the result.\n'));
    return 1;
  }

  // Write mode
  mkdirSync(outDir, { recursive: true });

  for (const result of emitResults) {
    const outPath = path.join(outDir, result.fileName);
    writeFileSync(outPath, result.content, 'utf8');
    process.stdout.write(ok(`  ✔ ${result.fileName}\n`));
  }

  const expectedFiles = new Set(emitResults.map((result) => result.fileName));
  for (const fileName of pruneGeneratedOrphans(outDir, previousGeneratedFiles, expectedFiles)) {
    process.stdout.write(ok(`  ✔ removed orphan ${fileName}\n`));
  }

  writeLock(outDir, lock);
  process.stdout.write(ok(`  ✔ bridgekit.lock\n`));

  process.stdout.write(`\nGenerated ${emitResults.length} contract file(s) to ${dim(outDir)}\n`);

  // --into: mirror
  if (opts.into !== undefined) {
    const intoPath = path.resolve(cwd, opts.into);
    const files = readdirSync(outDir);
    for (const f of files) {
      cpSync(path.join(outDir, f), path.join(intoPath, f));
    }
    for (const fileName of pruneGeneratedOrphans(intoPath, previousGeneratedFiles, expectedFiles)) {
      process.stdout.write(ok(`  ✔ removed mirror orphan ${fileName}\n`));
    }
    process.stdout.write(ok(`Mirrored ${files.length} file(s) to ${dim(intoPath)}\n`));
  }

  return 0;
}

// ---- entry point -----------------------------------------------------------

export async function runBridgekitCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printHelp();
    return 0;
  }

  // Catch bare flags (not subcommands) passed as first arg
  if (subcommand.startsWith('-') && subcommand !== '--help' && subcommand !== '-h') {
    throw new CliError(`Unknown option: ${subcommand}`);
  }

  if (subcommand === 'generate') {
    const hasHelp = rest.includes('--help') || rest.includes('-h');
    if (hasHelp) {
      printHelp();
      return 0;
    }
    const opts = parseArgs(rest, process.cwd());
    return runGenerate(opts, process.cwd());
  }

  if (subcommand === 'compat') {
    if (rest.includes('--help') || rest.includes('-h')) {
      printHelp();
      return 0;
    }
    return runCompat(rest);
  }

  throw new CliError(`Unknown bridgekit subcommand: ${subcommand}`);
}

// Run when executed directly
const args = process.argv.slice(2);
runBridgekitCommand(args).then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof CliError) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(err.exitCode);
    }
    process.stderr.write(`Unexpected error: ${String(err)}\n`);
    process.exit(1);
  },
);
