import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { RawContractToken } from '../load.js';
import {
  bridgekitCliVersion,
  buildLock,
  diffLocks,
  LOCK_FORMAT_VERSION,
  type LockFile,
} from '../lock.js';

const cliPackageVersion = (
  JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string }
).version;

const token: RawContractToken = {
  hash: 'aaaa0001',
  descriptor: {
    $type: 'com.bridgekit.contract',
    id: 'fixture.lock',
    methods: {
      get: {
        kind: 'query',
        params: { kind: 'object', fields: { id: { kind: 'string' } } },
        result: { kind: 'string' },
      },
    },
    streams: {},
    state: {},
  },
};

function lockWith(members: Record<string, string>, extra: Partial<LockFile> = {}): LockFile {
  return { contracts: { 'fixture.lock': { hash: 'aaaa0001', members } }, ...extra };
}

describe('lock format', () => {
  test('resolves the CLI version from the package manifest', () => {
    expect(bridgekitCliVersion()).toBe(cliPackageVersion);
  });

  test('buildLock records the lock format version and the generator version', () => {
    const lock = buildLock([token], 'kotlin');
    expect(lock.lockVersion).toBe(LOCK_FORMAT_VERSION);
    expect(LOCK_FORMAT_VERSION).toBe(2);
    expect(lock.generator).toBe(cliPackageVersion);
    expect(lock.platform).toBe('kotlin');
  });

  test('buildLock keeps per-member hashes keyed by member path (existing behaviour)', () => {
    const lock = buildLock([token]);
    expect(Object.keys(lock.contracts['fixture.lock']?.members ?? {})).toEqual(['methods.get']);
  });
});

describe('diffLocks', () => {
  const expected = buildLock([token], 'kotlin');
  const memberHash = expected.contracts['fixture.lock']?.members['methods.get'] as string;

  test('still reports a contract hash mismatch (existing behaviour)', () => {
    const actual: LockFile = {
      contracts: { 'fixture.lock': { hash: 'bbbb0002', members: { 'methods.get': memberHash } } },
    };
    expect(diffLocks(expected, actual).map((d) => d.reason)).toEqual([
      'hash mismatch — expected aaaa0001, got bbbb0002',
    ]);
  });

  test('reports a changed member hash even when the contract hash matches', () => {
    const diffs = diffLocks(expected, lockWith({ 'methods.get': 'deadbeef' }));
    expect(diffs).toEqual([
      {
        contract: 'fixture.lock',
        reason: `member 'methods.get' hash mismatch — expected ${memberHash}, got deadbeef`,
      },
    ]);
  });

  test('reports members missing from and extra in the lock', () => {
    const diffs = diffLocks(expected, lockWith({ 'methods.old': '00000000' }));
    expect(diffs.map((d) => d.reason)).toEqual([
      "member 'methods.get' missing from lock",
      "extra member 'methods.old' in lock not in source",
    ]);
  });

  test('reports a platform mismatch', () => {
    const diffs = diffLocks(
      expected,
      lockWith({ 'methods.get': memberHash }, { platform: 'swift' }),
    );
    expect(diffs).toEqual([
      { contract: '*', reason: "platform mismatch — expected 'kotlin', got 'swift'" },
    ]);
  });

  test('accepts an old-format lock without generator, lockVersion or platform', () => {
    expect(diffLocks(expected, lockWith({ 'methods.get': memberHash }))).toEqual([]);
  });

  test('ignores generator and lockVersion differences', () => {
    const actual = lockWith(
      { 'methods.get': memberHash },
      { platform: 'kotlin', generator: '0.0.1', lockVersion: 1 },
    );
    expect(diffLocks(expected, actual)).toEqual([]);
  });

  test('skips member comparison for a legacy entry that has no members map', () => {
    const actual = {
      contracts: { 'fixture.lock': { hash: 'aaaa0001' } },
    } as unknown as LockFile;
    expect(diffLocks(expected, actual)).toEqual([]);
  });
});
