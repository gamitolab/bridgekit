// ---------------------------------------------------------------------------
// compat.ts — `bridgekit compat <old.lock> <new.lock>`
//
// Compares the lock a published host was built with (`old`) against the lock of
// a new JS bundle (`new`) and classifies every change. Hosts ship through the
// stores while bundles ship over the air, so a bundle must keep working against
// hosts already installed:
//
//   member added      compatible  (older hosts lack it; callers must not rely on it)
//   member removed    breaking    (an older host or a newer bundle hits METHOD_NOT_FOUND)
//   member changed    breaking    (its signature hash changed)
//   contract added    compatible
//   contract removed  breaking
//
// Exit codes: 0 nothing breaking, 1 something breaking, 2 a lock is unreadable.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

import { CliError } from './cliError.js';
import type { LockEntry, LockFile } from './lock.js';
import { dim, ok, warn } from './theme.js';

export type CompatChangeKind =
  | 'contract-added'
  | 'contract-removed'
  | 'contract-changed'
  | 'member-added'
  | 'member-removed'
  | 'member-changed';

export interface CompatChange {
  contract: string;
  /** `methods.x`, `streams.x` or `state.x`; null for a contract-level change. */
  member: string | null;
  change: CompatChangeKind;
  breaking: boolean;
  oldHash: string | null;
  newHash: string | null;
  message: string;
}

export interface CompatReport {
  breaking: boolean;
  summary: { breaking: number; compatible: number };
  /** Notes that do not affect the verdict (platform difference, legacy lock). */
  notes: string[];
  changes: CompatChange[];
}

const NOT_FOUND = 'an older host or a newer bundle will hit METHOD_NOT_FOUND';

function membersOf(entry: LockEntry): Record<string, string> | null {
  return entry.members && typeof entry.members === 'object' ? entry.members : null;
}

export function compareLocks(oldLock: LockFile, newLock: LockFile): CompatReport {
  const changes: CompatChange[] = [];
  const notes: string[] = [];

  if (oldLock.platform && newLock.platform && oldLock.platform !== newLock.platform) {
    notes.push(
      `locks were generated for different platforms (${oldLock.platform} → ${newLock.platform}); member hashes are platform-independent`,
    );
  }

  const ids = [
    ...new Set([...Object.keys(oldLock.contracts), ...Object.keys(newLock.contracts)]),
  ].sort();
  for (const id of ids) {
    const before = oldLock.contracts[id];
    const after = newLock.contracts[id];
    if (!before && after) {
      changes.push({
        contract: id,
        member: null,
        change: 'contract-added',
        breaking: false,
        oldHash: null,
        newHash: after.hash,
        message: 'contract added',
      });
      continue;
    }
    if (before && !after) {
      changes.push({
        contract: id,
        member: null,
        change: 'contract-removed',
        breaking: true,
        oldHash: before.hash,
        newHash: null,
        message: `contract removed — ${NOT_FOUND}`,
      });
      continue;
    }
    if (!before || !after) continue;

    const beforeMembers = membersOf(before);
    const afterMembers = membersOf(after);
    if (!beforeMembers || !afterMembers) {
      if (before.hash !== after.hash) {
        changes.push({
          contract: id,
          member: null,
          change: 'contract-changed',
          breaking: true,
          oldHash: before.hash,
          newHash: after.hash,
          message:
            'contract hash changed and the lock has no member hashes to tell which member (regenerate it with this CLI)',
        });
      }
      continue;
    }

    const memberNames = [
      ...new Set([...Object.keys(beforeMembers), ...Object.keys(afterMembers)]),
    ].sort();
    const memberChanges: CompatChange[] = [];
    for (const member of memberNames) {
      const oldHash = beforeMembers[member];
      const newHash = afterMembers[member];
      if (oldHash === undefined && newHash !== undefined) {
        memberChanges.push({
          contract: id,
          member,
          change: 'member-added',
          breaking: false,
          oldHash: null,
          newHash,
          message: 'added',
        });
      } else if (oldHash !== undefined && newHash === undefined) {
        memberChanges.push({
          contract: id,
          member,
          change: 'member-removed',
          breaking: true,
          oldHash,
          newHash: null,
          message: `removed — ${NOT_FOUND}`,
        });
      } else if (oldHash !== undefined && newHash !== undefined && oldHash !== newHash) {
        memberChanges.push({
          contract: id,
          member,
          change: 'member-changed',
          breaking: true,
          oldHash,
          newHash,
          message: `signature changed (${oldHash} → ${newHash})`,
        });
      }
    }
    changes.push(...memberChanges);
    if (memberChanges.length === 0 && before.hash !== after.hash) {
      changes.push({
        contract: id,
        member: null,
        change: 'contract-changed',
        breaking: true,
        oldHash: before.hash,
        newHash: after.hash,
        message: 'contract hash changed although every member hash matches',
      });
    }
  }

  const breakingCount = changes.filter((c) => c.breaking).length;
  return {
    breaking: breakingCount > 0,
    summary: { breaking: breakingCount, compatible: changes.length - breakingCount },
    notes,
    changes,
  };
}

/** Read a lock for comparison. Any failure is a usage error (exit 2), never "breaking". */
export function readLockForCompat(filePath: string): LockFile {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(`Cannot read lock file ${filePath}: ${reason}`, 2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`Lock file ${filePath} is not valid JSON`, 2);
  }
  const contracts = (parsed as { contracts?: unknown } | null)?.contracts;
  if (contracts === null || typeof contracts !== 'object' || Array.isArray(contracts)) {
    throw new CliError(`Lock file ${filePath} has no "contracts" object`, 2);
  }
  for (const [id, entry] of Object.entries(contracts as Record<string, unknown>)) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof (entry as LockEntry).hash !== 'string'
    ) {
      throw new CliError(`Lock file ${filePath}: contract '${id}' has no string "hash"`, 2);
    }
  }
  return parsed as LockFile;
}

export function formatCompatReport(report: CompatReport, oldPath: string, newPath: string): string {
  const lines: string[] = [`bridgekit compat ${dim(oldPath)} → ${dim(newPath)}`, ''];
  if (report.changes.length === 0) {
    lines.push(ok('No contract changes.'));
  }
  let current = '';
  for (const c of report.changes) {
    const verdict = c.breaking ? warn('breaking  ') : ok('compatible');
    if (c.member === null) {
      lines.push(`  ${verdict}  ${c.contract}: ${c.message}`);
      continue;
    }
    if (c.contract !== current) {
      lines.push(`  ${c.contract}`);
      current = c.contract;
    }
    lines.push(`    ${verdict}  ${c.member}: ${c.message}`);
  }
  for (const note of report.notes) lines.push(dim(`  note: ${note}`));
  lines.push('');
  lines.push(
    `${report.summary.breaking} breaking, ${report.summary.compatible} compatible change(s).`,
  );
  return `${lines.join('\n')}\n`;
}

export function runCompat(args: string[]): number {
  let json = false;
  const paths: string[] = [];
  for (const arg of args) {
    if (arg === '--json') json = true;
    else if (arg.startsWith('-')) throw new CliError(`Unknown option: ${arg}`, 2);
    else paths.push(arg);
  }
  if (paths.length !== 2) {
    throw new CliError(
      'bridgekit compat expects two lock files: bridgekit compat <old.lock> <new.lock> [--json]',
      2,
    );
  }
  const [oldPath, newPath] = paths as [string, string];
  const report = compareLocks(readLockForCompat(oldPath), readLockForCompat(newPath));
  process.stdout.write(
    json ? `${JSON.stringify(report, null, 2)}\n` : formatCompatReport(report, oldPath, newPath),
  );
  return report.breaking ? 1 : 0;
}
