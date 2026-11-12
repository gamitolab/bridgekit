// ---------------------------------------------------------------------------
// lock.ts — Generate and verify bridgekit.lock
// ---------------------------------------------------------------------------

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ContractDescriptor } from '@gamitolab/bridgekit/contract';
import { memberHashes } from '@gamitolab/bridgekit/contract';

import type { RawContractToken } from './load.js';

export interface LockEntry {
  hash: string;
  members: Record<string, string>;
}

/**
 * bridgekit.lock layout.
 *
 * - `lockVersion` 2 adds `lockVersion` and `generator`. Locks written before it
 *   (no `lockVersion`, no `generator`, sometimes no `platform`) still read.
 * - `generator` is the CLI version that wrote the lock. It is metadata: `--check`
 *   never compares it, so a lock written by another CLI version passes as long
 *   as its contract hashes, member hashes and platform match.
 */
export interface LockFile {
  lockVersion?: number;
  generator?: string;
  platform?: 'kotlin' | 'swift';
  contracts: Record<string, LockEntry>;
}

export const LOCK_FORMAT_VERSION = 2;

const CLI_PACKAGE_NAME = '@gamitolab/bridgekit-cli';
let cachedCliVersion: string | undefined;

/**
 * Version of the running CLI, read from its package.json. The dist build is ESM
 * (no __dirname) and the Jest build is CJS (no import.meta), so the lookup walks
 * up from __dirname when it exists, else from the real path of the bin entry.
 */
export function bridgekitCliVersion(): string {
  if (cachedCliVersion !== undefined) return cachedCliVersion;
  const starts: string[] = [];
  if (typeof __dirname === 'string') starts.push(__dirname);
  const entry = process.argv[1];
  if (entry) {
    try {
      starts.push(dirname(realpathSync(entry)));
    } catch {
      /* entry may not exist (REPL, eval) */
    }
  }
  for (const start of starts) {
    let dir = start;
    for (;;) {
      const manifest = join(dir, 'package.json');
      if (existsSync(manifest)) {
        try {
          const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
            name?: string;
            version?: string;
          };
          if (pkg.name === CLI_PACKAGE_NAME && typeof pkg.version === 'string') {
            cachedCliVersion = pkg.version;
            return pkg.version;
          }
        } catch {
          /* keep walking */
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  cachedCliVersion = '0.0.0-unknown';
  return cachedCliVersion;
}

// ---- build lock from tokens ------------------------------------------------

export function buildLock(tokens: RawContractToken[], platform?: 'kotlin' | 'swift'): LockFile {
  const contracts: Record<string, LockEntry> = {};

  for (const token of tokens) {
    const id = token.descriptor.id;
    contracts[id] = {
      hash: token.hash,
      members: memberHashes(token.descriptor as ContractDescriptor),
    };
  }

  // Sort contract keys
  const sortedContracts: Record<string, LockEntry> = {};
  for (const key of Object.keys(contracts).sort()) {
    const entry = contracts[key];
    if (!entry) continue;
    sortedContracts[key] = {
      hash: entry.hash,
      members: Object.keys(entry.members)
        .sort()
        .reduce<Record<string, string>>((acc, k) => {
          const v = entry.members[k];
          if (v !== undefined) acc[k] = v;
          return acc;
        }, {}),
    };
  }

  return {
    lockVersion: LOCK_FORMAT_VERSION,
    generator: bridgekitCliVersion(),
    ...(platform ? { platform } : {}),
    contracts: sortedContracts,
  };
}

// ---- write lock file -------------------------------------------------------

export function writeLock(outDir: string, lock: LockFile): void {
  const lockPath = join(outDir, 'bridgekit.lock');
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
}

// ---- read existing lock ----------------------------------------------------

export function readLock(outDir: string): LockFile | null {
  const lockPath = join(outDir, 'bridgekit.lock');
  try {
    return JSON.parse(readFileSync(lockPath, 'utf8')) as LockFile;
  } catch {
    return null;
  }
}

// ---- diff two locks --------------------------------------------------------

export interface LockDiff {
  contract: string;
  reason: string;
}

/**
 * Compare the lock the sources produce (`expected`) with the one on disk.
 * Compares contract hashes, per-member hashes and platform. `generator` and
 * `lockVersion` are metadata and never compared. Fields an old lock lacks
 * (`platform`, an entry's `members`) are skipped rather than reported.
 */
export function diffLocks(expected: LockFile, actual: LockFile | null): LockDiff[] {
  if (!actual) {
    return [{ contract: '*', reason: 'bridgekit.lock is missing' }];
  }

  const diffs: LockDiff[] = [];

  if (expected.platform && actual.platform && expected.platform !== actual.platform) {
    diffs.push({
      contract: '*',
      reason: `platform mismatch — expected '${expected.platform}', got '${actual.platform}'`,
    });
  }

  for (const [id, expectedEntry] of Object.entries(expected.contracts)) {
    const actualEntry = actual.contracts[id];
    if (!actualEntry) {
      diffs.push({ contract: id, reason: 'missing from lock' });
      continue;
    }
    if (actualEntry.hash !== expectedEntry.hash) {
      diffs.push({
        contract: id,
        reason: `hash mismatch — expected ${expectedEntry.hash}, got ${actualEntry.hash}`,
      });
    }
    diffs.push(...diffMembers(id, expectedEntry.members, actualEntry.members));
  }

  // Contracts in actual but not expected
  for (const id of Object.keys(actual.contracts)) {
    if (!expected.contracts[id]) {
      diffs.push({ contract: id, reason: 'extra contract in lock not in source' });
    }
  }

  return diffs;
}

function diffMembers(
  contract: string,
  expected: Record<string, string>,
  actual: Record<string, string> | undefined,
): LockDiff[] {
  if (!actual || typeof actual !== 'object') return [];
  const diffs: LockDiff[] = [];
  for (const [member, hash] of Object.entries(expected)) {
    const actualHash = actual[member];
    if (actualHash === undefined) {
      diffs.push({ contract, reason: `member '${member}' missing from lock` });
    } else if (actualHash !== hash) {
      diffs.push({
        contract,
        reason: `member '${member}' hash mismatch — expected ${hash}, got ${actualHash}`,
      });
    }
  }
  for (const member of Object.keys(actual)) {
    if (!(member in expected)) {
      diffs.push({ contract, reason: `extra member '${member}' in lock not in source` });
    }
  }
  return diffs;
}
