// The built root entry must make Contract.getState() work in BOTH module formats with no
// extra import, and the contract entry alone must keep loading the runtime lazily where
// `require` exists (CommonJS, like Metro on device). Only pure ESM with just the contract
// entry needs the runtime import, and gets a clear error saying so. The ESM build
// (dist/module) is plain ESM: an unguarded `require(...)` there throws `require is not
// defined`. This suite runs plain `node` child processes against the BUILT dist (like
// contractEntryNodePurity). CI runs `pnpm build` before the Jest projects; locally run
// `corepack pnpm --filter @gamitolab/bridgekit build`.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageRoot = join(__dirname, '..', '..');
const cjsRoot = join(packageRoot, 'dist', 'commonjs', 'index.js');
const esmRoot = join(packageRoot, 'dist', 'module', 'index.js');

interface RootProbeResult {
  ok: boolean;
  error?: string;
  explicit?: { pong: string; count: number; isProvided: boolean };
  ambient?: { pong: string; sameInstance: boolean };
}

function rootProbeSource(entry: string, mode: 'cjs' | 'esm'): string {
  const load =
    mode === 'cjs'
      ? `require(${JSON.stringify(entry)})`
      : `await import(${JSON.stringify(pathToFileURL(entry).href)})`;
  return `
(async () => {
  const out = { ok: false };
  try {
    const m = ${load};
    const C = m.defineContract('esm.probe', {
      methods: { ping: m.Async(m.t.object({ n: m.t.number() }), m.t.string()) },
      state: { count: m.State(m.t.number(), 7) },
    });
    const { bridgekit } = m.createTestBridge();
    bridgekit.provide(C, { ping: async ({ n }) => 'pong:' + n });
    const consumer = C.getState(bridgekit);
    out.explicit = {
      pong: await consumer.ping({ n: 1 }),
      count: consumer.state.count.get(),
      isProvided: consumer.isProvided(),
    };
    // No-arg getState() resolves the default instance registered by the root entry.
    const bk = m.getDefaultBridgeKit();
    bk.provide(C, { ping: async ({ n }) => 'ambient:' + n });
    const ambient = C.getState();
    out.ambient = { pong: await ambient.ping({ n: 2 }), sameInstance: bk === m.getDefaultBridgeKit() };
    out.ok = true;
  } catch (e) {
    out.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write('@@PROBE@@' + JSON.stringify(out));
  process.exit(0);
})();
`;
}

function runRootProbe(entry: string, mode: 'cjs' | 'esm'): RootProbeResult {
  const args = mode === 'esm' ? ['--input-type=module'] : [];
  const res = spawnSync(process.execPath, [...args, '-e', rootProbeSource(entry, mode)], {
    cwd: packageRoot,
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
    timeout: 30_000,
  });
  const marker = res.stdout?.lastIndexOf('@@PROBE@@') ?? -1;
  if (res.status !== 0 || marker < 0) {
    throw new Error(`probe child failed (status ${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  // Dev diagnostics may log to stdout before the result line.
  return JSON.parse(res.stdout.slice(marker + '@@PROBE@@'.length)) as RootProbeResult;
}

function listJs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return listJs(p);
    return p.endsWith('.js') ? [p] : [];
  });
}

describe('built root entry: getState() works in ESM and CommonJS', () => {
  beforeAll(() => {
    for (const entry of [cjsRoot, esmRoot]) {
      if (!existsSync(entry)) {
        throw new Error(
          `Missing built entry ${entry}. Run \`corepack pnpm --filter @gamitolab/bridgekit build\` ` +
            'before the web Jest project (CI builds first).',
        );
      }
    }
  });

  it.each([
    ['module (ESM)', esmRoot, 'esm'],
    ['commonjs', cjsRoot, 'cjs'],
  ] as const)('%s: getState(bridgekit) and no-arg getState() round-trip a method', (_label, entry, mode) => {
    const r = runRootProbe(entry, mode);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.explicit).toEqual({ pong: 'pong:1', count: 7, isProvided: true });
    expect(r.ambient).toEqual({ pong: 'ambient:2', sameInstance: true });
  });

  // The only `require` left in the ESM build is the guarded lazy runtime load
  // (contract/runtimeFallback.js). It never runs under pure ESM: `typeof require` is
  // 'undefined' there and the caller throws the clear error instead.
  it('dist/module: the only require() calls are the two guarded ones in runtimeFallback.js', () => {
    const sites = listJs(join(packageRoot, 'dist', 'module')).flatMap((file) =>
      (readFileSync(file, 'utf8').match(/(^|[^.\w$])require\s*\([^)]*\)/g) ?? []).map(
        (call) => `${file.slice(packageRoot.length)}: ${call.trim()}`,
      ),
    );
    expect(sites).toEqual([
      "/dist/module/contract/runtimeFallback.js: require('../runtime/defaultInstance')",
      "/dist/module/contract/runtimeFallback.js: require('../react/hooks')",
    ]);
    const fallback = readFileSync(
      join(packageRoot, 'dist', 'module', 'contract', 'runtimeFallback.js'),
      'utf8',
    );
    expect(fallback.match(/typeof require !== 'function'/g)).toHaveLength(2);
  });
});

// ---- Contract-entry-only consumers -------------------------------------------------

const cjsContract = join(packageRoot, 'dist', 'commonjs', 'contract', 'index.js');
const esmContract = join(packageRoot, 'dist', 'module', 'contract', 'index.js');

interface ContractOnlyResult {
  ok: boolean;
  error?: string;
  pong?: string;
  code?: string;
  message?: string;
}

type ContractOnlyMode = 'cjs' | 'esm' | 'esm+runtime';

function contractOnlySource(mode: ContractOnlyMode): string {
  const url = (p: string) => JSON.stringify(pathToFileURL(p).href);
  // How the harness reaches the default instance AFTER getState() to provide the contract.
  // In 'cjs' nothing but the contract entry is loaded before getState().
  const load =
    mode === 'cjs'
      ? `const m = require(${JSON.stringify(cjsContract)});
    const defaultBk = () => require(${JSON.stringify(join(packageRoot, 'dist', 'commonjs', 'runtime', 'defaultInstance.js'))}).getDefaultBridgeKit();`
      : mode === 'esm+runtime'
        ? `const rootEntry = await import(${url(esmRoot)});
    const m = await import(${url(esmContract)});
    const defaultBk = () => rootEntry.getDefaultBridgeKit();`
        : `const m = await import(${url(esmContract)});
    const defaultBk = () => { throw new Error('unreachable'); };`;
  return `
(async () => {
  const out = { ok: false };
  try {
    ${load}
    const C = m.defineContract('contract-only.probe', {
      methods: { ping: m.Async(m.t.object({ n: m.t.number() }), m.t.string()) },
    });
    let consumer;
    try {
      consumer = C.getState();
    } catch (e) {
      out.code = e && e.code;
      out.message = e && e.message;
    }
    if (consumer) {
      defaultBk().provide(C, { ping: async ({ n }) => 'pong:' + n });
      out.pong = await consumer.ping({ n: 3 });
    }
    out.ok = true;
  } catch (e) {
    out.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write('@@PROBE@@' + JSON.stringify(out));
  process.exit(0);
})();
`;
}

function runContractOnly(mode: ContractOnlyMode): ContractOnlyResult {
  const args = mode === 'cjs' ? [] : ['--input-type=module'];
  const res = spawnSync(process.execPath, [...args, '-e', contractOnlySource(mode)], {
    cwd: packageRoot,
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
    timeout: 30_000,
  });
  const marker = res.stdout?.lastIndexOf('@@PROBE@@') ?? -1;
  if (res.status !== 0 || marker < 0) {
    throw new Error(`probe child failed (status ${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  return JSON.parse(res.stdout.slice(marker + '@@PROBE@@'.length)) as ContractOnlyResult;
}

describe('built contract entry alone: getState()', () => {
  it('commonjs: loads the runtime lazily and a method round-trips (as on React Native)', () => {
    const r = runContractOnly('cjs');
    expect(r.error).toBeUndefined();
    expect(r.code).toBeUndefined();
    expect(r.pong).toBe('pong:3');
  });

  it('module (ESM) with the runtime entry imported: a method round-trips', () => {
    const r = runContractOnly('esm+runtime');
    expect(r.error).toBeUndefined();
    expect(r.code).toBeUndefined();
    expect(r.pong).toBe('pong:3');
  });

  it('module (ESM) without the runtime entry: a clear BRIDGE_NOT_READY error naming the import', () => {
    const r = runContractOnly('esm');
    expect(r.error).toBeUndefined();
    expect(r.pong).toBeUndefined();
    expect(r.code).toBe('BRIDGE_NOT_READY');
    expect(r.message).toContain('contract-only.probe');
    expect(r.message).toContain("import '@gamitolab/bridgekit'");
  });
});
