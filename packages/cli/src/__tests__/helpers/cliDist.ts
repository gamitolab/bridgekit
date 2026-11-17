import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Tests that spawn `dist/index.js` exercise whatever was last compiled. After a
 * merge or checkout the sources can be newer than dist, and those tests then fail
 * with symptoms of the OLD generator (for example android.util.Base64 null stubs in
 * the Kotlin runtime gate). Fail fast with the real cause instead.
 */
export function assertCliDistFresh(cliRoot: string): void {
  const entry = path.join(cliRoot, 'dist/index.js');
  if (!existsSync(entry)) {
    throw new Error(
      `CLI dist entry is missing. Run \`pnpm --filter @gamitolab/bridgekit-cli build\` first: ${entry}`,
    );
  }
  const stale: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        if (name !== '__tests__') walk(full);
        continue;
      }
      if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue;
      const rel = path.relative(path.join(cliRoot, 'src'), full);
      const compiled = path.join(cliRoot, 'dist', rel.replace(/\.ts$/, '.js'));
      if (!existsSync(compiled) || statSync(compiled).mtimeMs < statSync(full).mtimeMs) {
        stale.push(path.join('src', rel).split(path.sep).join('/'));
      }
    }
  };
  walk(path.join(cliRoot, 'src'));
  if (stale.length > 0) {
    throw new Error(
      `CLI dist is older than its sources: ${stale.sort().join(', ')}. Run \`pnpm --filter @gamitolab/bridgekit-cli build\` before these tests.`,
    );
  }
}
