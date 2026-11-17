// ---------------------------------------------------------------------------
// load.ts — Load *.contract.ts files by spawning a child ESM process.
//
// The CLI binary compiles to CJS. Dynamic import() of .ts files from CJS
// gets compiled by babel to require(), which never hits the ESM loader.
//
// Solution: write a tiny ESM loader script to a temp file and spawn it
// with --experimental-strip-types. The script registers hooks for
// extensionless .ts imports, imports the contract file, collects tokens
// by duck-typing, and writes token JSON to fd 3.
//
// Purity check (DESIGN §2.3) runs in the parent before spawning.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { CliError } from './cliError.js';
import {
  decodeLoaderPayload,
  loaderEncoderWorkerSource,
  MAX_LOADER_SPAWN_BUFFER_BYTES,
} from './loaderCodec.js';

// ---- duck-typed contract shape (never import bridgekit classes) -------------

export interface RawContractToken {
  descriptor: {
    $type: 'com.bridgekit.contract';
    id: string;
    methods: Record<string, unknown>;
    streams: Record<string, unknown>;
    state: Record<string, unknown>;
  };
  hash: string;
}

// ---- purity check -----------------------------------------------------------

const ALLOWED_SPECIFIER_REGEX = /^@gamitolab\/bridgekit\/contract/;

/**
 * Loader threat model:
 * - CLI-08: accidental contract stdout/stderr noise cannot corrupt codegen because
 *   token JSON travels on out-of-band fd 3, not stdout.
 * - CLI-09: side-effecting local imports are blocked before worker execution. A
 *   contract file may import only '@gamitolab/bridgekit/contract' and relative
 *   *fragments*: `.ts` files that obey the same rule, recursively. Every relative
 *   specifier (import, export-from, dynamic import(), require()) must resolve,
 *   after symlinks, to an existing `.ts` file inside the project root (the
 *   directory `generate` runs from) and outside node_modules; anything else
 *   (packages, node: builtins, `.js` specifiers, directories, escapes through
 *   `..` or symlinks) is rejected before any contract code runs. This lets two
 *   contracts share a schema fragment without letting a contract pull in app code.
 * - Non-goal: maliciously-authored contract files. This loader executes the
 *   contract with import(), so contract code is arbitrary code. A malicious
 *   contract can reach raw file descriptors through Node internals (for example
 *   process.binding('fs')) and forge fd-3 output without any import/require token.
 *   Defending that boundary requires a real worker sandbox and is future work.
 */

/**
 * Resolve a relative specifier the way the loader worker does: an explicit `.ts`
 * path, or an extensionless path that names an existing `.ts` file.
 */
function resolveFragment(fromFile: string, specifier: string): string | null {
  if (/\.(?:js|mjs|cjs|json)$/.test(specifier)) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidate = specifier.endsWith('.ts') ? base : `${base}.ts`;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function isInside(root: string, filePath: string): boolean {
  const rel = relative(root, filePath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Check a contract file and every relative fragment it reaches. Returns violation
 * messages in file:line format; an empty list means the whole import graph is pure.
 */
function checkContractPurity(contractFile: string, projectRoot: string): string[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(projectRoot);
  } catch {
    return [`${projectRoot}: project root does not exist`];
  }
  const violations: string[] = [];
  const visited = new Set<string>();
  const pending = [contractFile];
  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (visited.has(file)) continue;
    visited.add(file);
    violations.push(...checkFilePurity(file, realRoot, pending));
  }
  return violations;
}

/**
 * Scan import statements in a .ts file and fail if any import is not
 * '@gamitolab/bridgekit/contract' or a pure relative fragment. Resolved fragments
 * are pushed onto `pending` so the caller checks them too.
 */
function checkFilePurity(filePath: string, realRoot: string, pending: string[]): string[] {
  const violations: string[] = [];
  let source: string;
  try {
    source = readFileSync(filePath, 'utf8');
  } catch {
    return [`${filePath}: cannot read file`];
  }

  for (const match of findImportSpecifiers(source)) {
    const line = lineNumberForOffset(source, match.index);
    const at = `${filePath}:${line}: purity violation —`;
    if (match.specifier.startsWith('.')) {
      const resolved = resolveFragment(filePath, match.specifier);
      if (resolved === null) {
        violations.push(
          `${at} relative import '${match.specifier}' does not resolve to a .ts file (use an extensionless or .ts specifier)`,
        );
        continue;
      }
      let real: string;
      try {
        real = realpathSync(resolved);
      } catch {
        violations.push(`${at} relative import '${match.specifier}' cannot be resolved`);
        continue;
      }
      if (!isInside(realRoot, real)) {
        violations.push(
          `${at} relative import '${match.specifier}' resolves outside the project root ${realRoot}`,
        );
      } else if (real.split(sep).includes('node_modules')) {
        violations.push(`${at} relative import '${match.specifier}' resolves into node_modules`);
      } else {
        pending.push(real);
      }
    } else if (!ALLOWED_SPECIFIER_REGEX.test(match.specifier)) {
      violations.push(`${at} disallowed import '${match.specifier}'`);
    }
  }

  return violations;
}

function findImportSpecifiers(source: string): Array<{ specifier: string; index: number }> {
  const matches: Array<{ specifier: string; index: number }> = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s+(?:type\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier) {
        matches.push({ specifier, index: match.index ?? 0 });
      }
    }
  }

  return matches;
}

function lineNumberForOffset(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

// ---- ESM worker script (written to temp file, never compiled by babel) ------
// The tagged fd-3 protocol is CLI-owned process transport. It intentionally stays
// separate from the core schema wire codec, which cannot encode a descriptor before
// the contract has crossed this worker boundary. loaderEncoderWorkerSource() embeds
// function source; keep its dependencies limited to embedded declarations and Node globals.

const WORKER_SCRIPT = `
import { createRequire } from 'node:module';
import { existsSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

${loaderEncoderWorkerSource()}

// Pre-resolve @gamitolab/bridgekit/contract to its CJS dist using the file being
// loaded as the resolution base, so that --experimental-strip-types is not
// applied to node_modules (which supported Node versions refuse to do).
// This is looked up lazily on first resolution so the worker doesn't fail if
// the package is not installed in the caller's project (codegen inside the
// monorepo itself falls back normally).
let _bridgekitContractCjsUrl = null;
function getBridgekitContractUrl(contractFilePath) {
  if (_bridgekitContractCjsUrl !== null) return _bridgekitContractCjsUrl;
  try {
    const req = createRequire(contractFilePath);
    const resolved = req.resolve('@gamitolab/bridgekit/contract');
    _bridgekitContractCjsUrl = pathToFileURL(resolved).href;
  } catch {
    _bridgekitContractCjsUrl = undefined;
  }
  return _bridgekitContractCjsUrl;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Redirect @gamitolab/bridgekit/contract to the pre-built CJS dist so that
    // --experimental-strip-types is not applied to the .ts source under node_modules.
    if (specifier === '@gamitolab/bridgekit/contract') {
      const contractFilePath = process.argv[2];
      const url = getBridgekitContractUrl(contractFilePath);
      if (url) return { url, shortCircuit: true };
    }

    if (
      typeof specifier === 'string' &&
      specifier.startsWith('.') &&
      !specifier.endsWith('.ts') &&
      !specifier.endsWith('.js') &&
      !specifier.endsWith('.mjs') &&
      !specifier.endsWith('.cjs') &&
      !specifier.endsWith('.json')
    ) {
      const parentPath = context.parentURL
        ? new URL(context.parentURL).pathname
        : process.cwd() + '/';
      const parentDir = dirname(parentPath);
      const candidate = resolve(parentDir, specifier + '.ts');
      if (existsSync(candidate)) {
        return nextResolve(specifier + '.ts', context);
      }
    }
    return nextResolve(specifier, context);
  }
});

const filePath = process.argv[2];
if (!filePath) {
  process.stderr.write('loader-worker: missing file path\\n');
  process.exit(1);
}

const fileUrl = pathToFileURL(filePath).href;
let mod;
try {
  mod = await import(fileUrl);
} catch(err) {
  process.stderr.write('loader-worker: import failed: ' + err.message + '\\n');
  process.exit(1);
}

function isToken(value) {
  // DX-1: defineContract returns a frozen callable (typeof === 'function') that
  // carries descriptor + hash as own properties. Accept both objects and functions.
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  if (typeof value.hash !== 'string') return false;
  const d = value.descriptor;
  if (d === null || typeof d !== 'object') return false;
  return d.$type === 'com.bridgekit.contract' && typeof d.id === 'string';
}

const tokens = [];
for (const [, value] of Object.entries(mod)) {
  if (isToken(value)) {
    tokens.push({ descriptor: value.descriptor, hash: value.hash });
  }
}

try {
  writeSync(3, encodeLoaderPayloadForWorker(tokens));
} catch (err) {
  process.stderr.write('loader-worker: value encode failed: ' + err.message + '\\n');
  process.exit(1);
}
`;

// ---- load contracts from a file --------------------------------------------

/**
 * Load all BridgeContract tokens from a .ts contract file.
 * Enforces the purity rule before loading.
 */
export interface LoadContractsOptions {
  /** Relative fragments must resolve inside this directory. Defaults to process.cwd(). */
  projectRoot?: string;
}

export async function loadContractsFromFile(
  filePath: string,
  options: LoadContractsOptions = {},
): Promise<RawContractToken[]> {
  if (!isAbsolute(filePath)) {
    filePath = resolve(process.cwd(), filePath);
  }
  if (!existsSync(filePath)) {
    throw new CliError(`Contract file not found: ${filePath}`);
  }

  // Purity check over the whole relative import graph (runs in parent, no import needed)
  const violations = checkContractPurity(filePath, options.projectRoot ?? process.cwd());
  if (violations.length > 0) {
    throw new CliError(
      `Purity rule violation in contract file(s):\n${violations.map((v) => `  ${v}`).join('\n')}`,
      1,
    );
  }

  // Write ESM worker to temp file
  const tmpDir = mkdtempSync(join(tmpdir(), 'bridgekit-loader-'));
  const workerPath = join(tmpDir, 'worker.mjs');
  try {
    writeFileSync(workerPath, WORKER_SCRIPT, 'utf8');

    // Spawn worker with TS stripping enabled. fd 3 is the out-of-band token channel;
    // user contract stdout stays on fd 1 and cannot corrupt the protocol payload.
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', workerPath, filePath],
      {
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: MAX_LOADER_SPAWN_BUFFER_BYTES,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      },
    );

    if (result.error) {
      if ((result.error as NodeJS.ErrnoException).code === 'ENOBUFS') {
        throw new CliError(
          `Contract loader exceeded its ${MAX_LOADER_SPAWN_BUFFER_BYTES}-byte process output buffer`,
        );
      }
      throw new CliError(`Failed to spawn contract loader: ${result.error.message}`);
    }

    if (result.status !== 0) {
      const stderr = result.stderr?.trim() ?? '';
      throw new CliError(`Failed to load contract file ${filePath}:\n${stderr}`);
    }

    const tokenPayload = result.output[3];
    if (typeof tokenPayload !== 'string' || tokenPayload.length === 0) {
      throw new CliError(
        `Contract loader returned no protocol payload for ${filePath}: ${result.stdout.substring(0, 200)}`,
      );
    }

    let tokens: unknown[];
    try {
      tokens = decodeLoaderPayload(tokenPayload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError(`Invalid contract loader payload for ${filePath}: ${message}`);
    }
    const malformedIndex = tokens.findIndex((token) => !isBridgeContractToken(token));
    if (malformedIndex !== -1) {
      throw new CliError(
        `Contract loader returned malformed contract token at index ${malformedIndex}`,
      );
    }
    return tokens as RawContractToken[];
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

function isBridgeContractToken(value: unknown): value is RawContractToken {
  if (value === null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.hash !== 'string') return false;
  const desc = obj.descriptor;
  if (desc === null || typeof desc !== 'object') return false;
  const d = desc as Record<string, unknown>;
  return d.$type === 'com.bridgekit.contract' && typeof d.id === 'string';
}
