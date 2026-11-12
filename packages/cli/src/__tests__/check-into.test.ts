import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  captureOutput,
  loadInProcessCli,
  makeTempDir,
  type RunBridgekitCommand,
  removeTempDir,
  writeFile,
} from './helpers/inProcessCli.js';

const CONTRACT = `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const Demo = defineContract('demo.mirror', {
  methods: { ping: t.query(t.object({ value: t.string() }), t.string()) },
});
`;

let run: RunBridgekitCommand;
let tempDir: string;

function args(extra: string[]): string[] {
  return [
    'generate',
    '--contracts',
    `${tempDir}/contracts/*.contract.ts`,
    '--out-dir',
    `${tempDir}/out`,
    '--package',
    'com.bridgekit.generated',
    ...extra,
  ];
}

beforeAll(async () => {
  run = await loadInProcessCli();
});

beforeEach(async () => {
  tempDir = makeTempDir('check-into');
  writeFile(path.join(tempDir, 'contracts/demo.contract.ts'), CONTRACT);
  mkdirSync(path.join(tempDir, 'mirror'));
  const { result } = await captureOutput(() => run(args(['--into', `${tempDir}/mirror`])));
  expect(result).toBe(0);
});

afterEach(() => removeTempDir(tempDir));

describe('generate --check --into', () => {
  test('passes when out-dir and the mirror are both current', async () => {
    const { result } = await captureOutput(() =>
      run(args(['--check', '--into', `${tempDir}/mirror`])),
    );
    expect(result).toBe(0);
  });

  test('fails when only the mirrored copy is stale', async () => {
    const mirrored = path.join(tempDir, 'mirror/DemoMirrorContract.kt');
    writeFileSync(mirrored, `${readFileSync(mirrored, 'utf8')}\n// stale\n`);

    const { result, stderr } = await captureOutput(() =>
      run(args(['--check', '--into', `${tempDir}/mirror`])),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `${path.join(tempDir, 'mirror')}: DemoMirrorContract.kt: content differs`,
    );
    expect(stderr).not.toMatch(/^ {2}DemoMirrorContract\.kt: content differs/m);
  });

  test('fails when the mirror lost its lock', async () => {
    rmSync(path.join(tempDir, 'mirror/bridgekit.lock'));
    const { result, stderr } = await captureOutput(() =>
      run(args(['--check', '--into', `${tempDir}/mirror`])),
    );
    expect(result).toBe(1);
    expect(stderr).toContain('bridgekit.lock: lock file missing');
  });

  test('--check without --into still ignores the mirror (existing behaviour)', async () => {
    rmSync(path.join(tempDir, 'mirror/bridgekit.lock'));
    const { result } = await captureOutput(() => run(args(['--check'])));
    expect(result).toBe(0);
  });

  test('--check still reports out-dir drift with the unprefixed format (existing behaviour)', async () => {
    const generated = path.join(tempDir, 'out/DemoMirrorContract.kt');
    writeFileSync(generated, `${readFileSync(generated, 'utf8')}\n// stale\n`);
    const { result, stderr } = await captureOutput(() =>
      run(args(['--check', '--into', `${tempDir}/mirror`])),
    );
    expect(result).toBe(1);
    expect(stderr).toMatch(/^ {2}DemoMirrorContract\.kt: content differs/m);
  });
});
