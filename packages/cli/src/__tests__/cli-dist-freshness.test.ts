import { utimesSync } from 'node:fs';
import path from 'node:path';

import { assertCliDistFresh } from './helpers/cliDist.js';
import { makeTempDir, removeTempDir, writeFile } from './helpers/inProcessCli.js';

let root: string;
const at = (file: string, seconds: number) => utimesSync(path.join(root, file), seconds, seconds);

beforeEach(() => {
  root = makeTempDir('cli-dist-freshness');
  writeFile(path.join(root, 'src/index.ts'), 'export {};\n');
  writeFile(path.join(root, 'src/emit/codec.ts'), 'export {};\n');
  writeFile(path.join(root, 'src/__tests__/x.test.ts'), 'export {};\n');
  writeFile(path.join(root, 'dist/index.js'), 'export {};\n');
  writeFile(path.join(root, 'dist/emit/codec.js'), 'export {};\n');
  for (const f of ['src/index.ts', 'src/emit/codec.ts', 'src/__tests__/x.test.ts']) at(f, 1_000);
  for (const f of ['dist/index.js', 'dist/emit/codec.js']) at(f, 2_000);
});
afterEach(() => removeTempDir(root));

describe('assertCliDistFresh', () => {
  test('accepts a dist built after its sources (test files are ignored)', () => {
    at('src/__tests__/x.test.ts', 9_000);
    expect(() => assertCliDistFresh(root)).not.toThrow();
  });

  test('rejects a dist built before a source changed, naming the file', () => {
    at('src/emit/codec.ts', 3_000);
    expect(() => assertCliDistFresh(root)).toThrow(
      /CLI dist is older than its sources: src\/emit\/codec\.ts\. Run `pnpm --filter @gamitolab\/bridgekit-cli build`/,
    );
  });

  test('rejects a source with no compiled counterpart', () => {
    writeFile(path.join(root, 'src/emit/new.ts'), 'export {};\n');
    expect(() => assertCliDistFresh(root)).toThrow(/src\/emit\/new\.ts/);
  });

  test('rejects a missing dist entry', () => {
    removeTempDir(path.join(root, 'dist'));
    expect(() => assertCliDistFresh(root)).toThrow(/CLI dist entry is missing/);
  });
});
