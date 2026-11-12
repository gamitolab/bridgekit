// The runtime registers the accessors the contract layer uses (runtimeAccess.ts) when its
// modules load. package.json `sideEffects` must keep those modules out of tree-shaking,
// so every pattern there must match files in the published tarball, and every module
// that registers must be matched (source and both built formats). Uses
// `npm pack --dry-run` (scripts ignored) against the built package; CI builds first,
// locally run `corepack pnpm --filter @gamitolab/bridgekit build`.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const packageRoot = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  sideEffects: unknown;
};

function globToRegExp(glob: string): RegExp {
  const body = glob
    .replace(/^\.\//, '')
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`);
}

function packedFiles(): string[] {
  const res = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: packageRoot,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.status !== 0) throw new Error(`npm pack failed:\n${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as Array<{ files: Array<{ path: string }> }>;
  return parsed[0]?.files.map((f) => f.path) ?? [];
}

function listSrc(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === '__tests__' ? [] : listSrc(p);
    return /\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('package.json sideEffects', () => {
  const patterns = pkg.sideEffects as string[];
  const files = packedFiles();

  it('is a list of patterns', () => {
    expect(Array.isArray(patterns)).toBe(true);
    expect(patterns.length).toBeGreaterThan(0);
  });

  it('every pattern matches at least one file in the published tarball', () => {
    const unmatched = patterns.filter((p) => !files.some((f) => globToRegExp(p).test(f)));
    expect(unmatched).toEqual([]);
  });

  it('every module that registers runtime accessors is covered, as source and in both builds', () => {
    const registering = listSrc(join(packageRoot, 'src'))
      .filter((file) =>
        /^register(AmbientScope|DefaultInstance|ReactBindings)\(/m.test(readFileSync(file, 'utf8')),
      )
      .map((file) => relative(packageRoot, file));
    expect(registering.sort()).toEqual([
      'src/react/hooks.ts',
      'src/runtime/bridgekit.ts',
      'src/runtime/defaultInstance.native.ts',
      'src/runtime/defaultInstance.ts',
    ]);
    const required = registering.flatMap((src) => {
      const base = src.replace(/^src\//, '').replace(/\.tsx?$/, '.js');
      return [src, `dist/commonjs/${base}`, `dist/module/${base}`];
    });
    const uncovered = required.filter(
      (path) => !files.includes(path) || !patterns.some((p) => globToRegExp(p).test(path)),
    );
    expect(uncovered).toEqual([]);
  });
});
