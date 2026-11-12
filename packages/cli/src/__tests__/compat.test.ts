import path from 'node:path';

import { CliError } from '../cliError.js';
import { compareLocks } from '../compat.js';
import type { LockFile } from '../lock.js';
import {
  captureOutput,
  loadInProcessCli,
  makeTempDir,
  type RunBridgekitCommand,
  removeTempDir,
  writeFile,
} from './helpers/inProcessCli.js';

const OLD: LockFile = {
  contracts: {
    'app.profile': {
      hash: 'aaaa0001',
      members: {
        'methods.get': '11111111',
        'methods.remove': '22222222',
        'streams.updates': '33333333',
      },
    },
    'app.legacy': { hash: 'bbbb0001', members: { 'methods.ping': '44444444' } },
  },
  platform: 'kotlin',
};

const NEW: LockFile = {
  lockVersion: 2,
  generator: '0.3.0',
  platform: 'kotlin',
  contracts: {
    'app.profile': {
      hash: 'aaaa0002',
      members: {
        'methods.get': '1111aaaa',
        'methods.create': '55555555',
        'streams.updates': '33333333',
      },
    },
    'app.cart': { hash: 'cccc0001', members: { 'state.total': '66666666' } },
  },
};

const ADDITIVE: LockFile = {
  contracts: {
    'app.profile': {
      hash: 'aaaa0003',
      members: { ...OLD.contracts['app.profile']?.members, 'methods.create': '55555555' },
    },
    'app.legacy': OLD.contracts['app.legacy'] as LockFile['contracts'][string],
  },
};

describe('compareLocks', () => {
  test('classifies every member and contract change', () => {
    const report = compareLocks(OLD, NEW);
    expect(report.breaking).toBe(true);
    expect(report.changes.map((c) => [c.contract, c.member, c.change, c.breaking])).toEqual([
      ['app.cart', null, 'contract-added', false],
      ['app.legacy', null, 'contract-removed', true],
      ['app.profile', 'methods.create', 'member-added', false],
      ['app.profile', 'methods.get', 'member-changed', true],
      ['app.profile', 'methods.remove', 'member-removed', true],
    ]);
    const changed = report.changes.find((c) => c.member === 'methods.get');
    expect(changed).toMatchObject({ oldHash: '11111111', newHash: '1111aaaa' });
    expect(report.summary).toEqual({ breaking: 3, compatible: 2 });
  });

  test('additive changes only are not breaking', () => {
    const report = compareLocks(OLD, ADDITIVE);
    expect(report.breaking).toBe(false);
    expect(report.changes.map((c) => c.change)).toEqual(['member-added']);
  });

  test('identical locks produce no changes', () => {
    expect(compareLocks(OLD, OLD)).toMatchObject({ breaking: false, changes: [] });
  });

  test('falls back to the contract hash when a legacy lock has no member hashes', () => {
    const legacy = {
      contracts: { 'app.legacy': { hash: 'bbbb0001' } },
    } as unknown as LockFile;
    const changed: LockFile = {
      contracts: { 'app.legacy': { hash: 'bbbb0002', members: { 'methods.ping': '1' } } },
    };
    const report = compareLocks(legacy, changed);
    expect(report.changes.map((c) => [c.contract, c.member, c.change, c.breaking])).toEqual([
      ['app.legacy', null, 'contract-changed', true],
    ]);
  });
});

describe('bridgekit compat', () => {
  let run: RunBridgekitCommand;
  let tempDir: string;
  let oldPath: string;
  let newPath: string;
  let additivePath: string;

  beforeAll(async () => {
    run = await loadInProcessCli();
  });

  beforeEach(() => {
    tempDir = makeTempDir('compat');
    oldPath = path.join(tempDir, 'old.lock');
    newPath = path.join(tempDir, 'new.lock');
    additivePath = path.join(tempDir, 'additive.lock');
    writeFile(oldPath, JSON.stringify(OLD));
    writeFile(newPath, JSON.stringify(NEW));
    writeFile(additivePath, JSON.stringify(ADDITIVE));
  });

  afterEach(() => removeTempDir(tempDir));

  test('exits 1 with a readable report when something is breaking', async () => {
    const { result, stdout } = await captureOutput(() => run(['compat', oldPath, newPath]));
    expect(result).toBe(1);
    expect(stdout).toContain('app.profile');
    expect(stdout).toContain('methods.remove');
    expect(stdout).toContain('METHOD_NOT_FOUND');
    expect(stdout).toContain('signature changed (11111111 → 1111aaaa)');
    expect(stdout).toContain('3 breaking, 2 compatible');
  });

  test('exits 0 when every change is compatible', async () => {
    const { result, stdout } = await captureOutput(() => run(['compat', oldPath, additivePath]));
    expect(result).toBe(0);
    expect(stdout).toContain('0 breaking, 1 compatible');
  });

  test('--json prints only the JSON report on stdout', async () => {
    const { result, stdout } = await captureOutput(() =>
      run(['compat', oldPath, newPath, '--json']),
    );
    expect(result).toBe(1);
    const parsed = JSON.parse(stdout) as { breaking: boolean; changes: unknown[] };
    expect(parsed.breaking).toBe(true);
    expect(parsed.changes).toHaveLength(5);
  });

  test('a malformed lock is a usage error (exit 2), not a breaking result', async () => {
    writeFile(newPath, '{ not json');
    await expect(run(['compat', oldPath, newPath])).rejects.toMatchObject({
      name: 'CliError',
      exitCode: 2,
    });
    await expect(run(['compat', oldPath, newPath])).rejects.toThrow(/not valid JSON/);
  });

  test('a missing lock or a lock without contracts is a usage error', async () => {
    await expect(run(['compat', oldPath, path.join(tempDir, 'nope.lock')])).rejects.toBeInstanceOf(
      CliError,
    );
    writeFile(newPath, '{"platform":"kotlin"}');
    await expect(run(['compat', oldPath, newPath])).rejects.toThrow(/no "contracts" object/);
  });

  test('requires exactly two lock paths', async () => {
    await expect(run(['compat', oldPath])).rejects.toThrow(/expects two lock files/);
    await expect(run(['compat', oldPath, newPath, '--nope'])).rejects.toThrow(/Unknown option/);
  });

  test('generate still rejects unknown subcommands (existing behaviour)', async () => {
    await expect(run(['compare'])).rejects.toThrow('Unknown bridgekit subcommand: compare');
  });
});
