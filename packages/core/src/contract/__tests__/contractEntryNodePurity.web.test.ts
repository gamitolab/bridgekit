// The published `@gamitolab/bridgekit/contract` entry is documented as side-effect free and
// safe in plain Node. This suite proves it against the BUILT entry (dist/commonjs and
// dist/module) in a child `node` process where react, react-native and
// react-native-nitro-modules cannot be resolved: importing the entry, defining a contract and
// reading its id/hash/descriptor must not load any runtime module. CI runs `pnpm build`
// before the Jest projects; locally run `corepack pnpm --filter @gamitolab/bridgekit build`.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageRoot = join(__dirname, '..', '..', '..');
const cjsEntry = join(packageRoot, 'dist', 'commonjs', 'contract', 'index.js');
const esmEntry = join(packageRoot, 'dist', 'module', 'contract', 'index.js');

interface ProbeResult {
  ok: boolean;
  error?: string;
  id?: string;
  hash?: string;
  descriptorId?: string;
  dollarDescriptorId?: string;
  dollarContract?: string;
  memberHashKeys?: string[];
  runtimeLoaded: string[];
  blockedAttempts: string[];
  registryPresent: boolean;
  afterGetState?: {
    runtimeLoaded: string[];
    registryPresent: boolean;
    threw: boolean;
    hasIsProvided: boolean;
    code?: string;
    message?: string;
    hookCode?: string;
    hookMessage?: string;
  };
}

// Runs in the child process. registerHooks (node >= 22.15) is in-thread and sees both
// require() and import, so one hook set records every resolved file and blocks the peers.
function probeSource(entry: string, mode: 'cjs' | 'esm', callGetState: boolean): string {
  // ESM mode runs as --input-type=module so the built ESM code cannot see the eval
  // script's CommonJS \`require\` global.
  const header =
    mode === 'esm'
      ? "import { registerHooks } from 'node:module';"
      : "const { registerHooks } = require('node:module');";
  return `
${header}
if (typeof registerHooks !== 'function') {
  throw new Error('module.registerHooks is required (node >= 22.15); running ' + process.version);
}
const loaded = [];
const blocked = [];
const BLOCK = /^(react|react-native|react-native-nitro-modules)(\\/|$)/;
registerHooks({
  resolve(specifier, context, next) {
    if (BLOCK.test(specifier)) {
      blocked.push(specifier);
      throw new Error('blocked peer: ' + specifier);
    }
    const r = next(specifier, context);
    loaded.push(r.url);
    return r;
  },
});
const runtimeLoaded = () => loaded.filter((u) => /\\/dist\\/(commonjs|module)\\/(runtime|react)\\//.test(u));
const registryPresent = () => Symbol.for('com.bridgekit.registry') in globalThis;
(async () => {
  const out = { ok: false, runtimeLoaded: [], blockedAttempts: blocked, registryPresent: false };
  try {
    const m = ${mode === 'cjs' ? `require(${JSON.stringify(entry)})` : `await import(${JSON.stringify(pathToFileURL(entry).href)})`};
    const c = m.defineContract('purity.probe', {
      methods: { ping: m.Async(m.t.object({ n: m.t.number() }), m.t.string()), log: m.Void() },
      state: { count: m.State(m.t.number(), 0) },
    });
    out.id = c.id;
    out.hash = c.hash;
    out.descriptorId = c.descriptor.id;
    out.dollarDescriptorId = c.$descriptor.id;
    out.dollarContract = c.$contract;
    out.memberHashKeys = Object.keys(m.memberHashes(c.descriptor)).sort();
    out.runtimeLoaded = runtimeLoaded();
    out.registryPresent = registryPresent();
    ${
      callGetState
        ? `let thrown;
    let consumer;
    try { consumer = c.getState(); } catch (e) { thrown = e; }
    let hookThrown;
    ${mode === 'esm' ? 'try { c(); } catch (e) { hookThrown = e; }' : '// CJS hook form would lazily load react (blocked here)'}
    out.afterGetState = {
      runtimeLoaded: runtimeLoaded(),
      registryPresent: registryPresent(),
      threw: thrown !== undefined,
      hasIsProvided: !!consumer && typeof consumer.isProvided === 'function',
      code: thrown && thrown.code,
      message: thrown && thrown.message,
      hookCode: hookThrown && hookThrown.code,
      hookMessage: hookThrown && hookThrown.message,
    };`
        : ''
    }
    out.ok = true;
  } catch (e) {
    out.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write(JSON.stringify(out));
})();
`;
}

function runProbe(entry: string, mode: 'cjs' | 'esm', callGetState = false): ProbeResult {
  const args = mode === 'esm' ? ['--input-type=module'] : [];
  const res = spawnSync(process.execPath, [...args, '-e', probeSource(entry, mode, callGetState)], {
    cwd: packageRoot,
    encoding: 'utf8',
    // NODE_PATH empty: no fallback resolution root for the blocked peers.
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    timeout: 30_000,
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error(`probe child failed (status ${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  return JSON.parse(res.stdout) as ProbeResult;
}

describe('@gamitolab/bridgekit/contract built entry is side-effect free in plain Node', () => {
  beforeAll(() => {
    for (const entry of [cjsEntry, esmEntry]) {
      if (!existsSync(entry)) {
        throw new Error(
          `Missing built entry ${entry}. Run \`corepack pnpm --filter @gamitolab/bridgekit build\` ` +
            'before the web Jest project (CI builds first).',
        );
      }
    }
  });

  it.each([
    ['commonjs', cjsEntry, 'cjs'],
    ['module (ESM)', esmEntry, 'esm'],
  ] as const)('%s: import + defineContract + id/hash/descriptor load no runtime module', (_label, entry, mode) => {
    const r = runProbe(entry, mode);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.id).toBe('purity.probe');
    expect(r.descriptorId).toBe('purity.probe');
    expect(r.dollarDescriptorId).toBe('purity.probe');
    expect(r.dollarContract).toBe('com.bridgekit.contract');
    expect(r.hash).toMatch(/^[0-9a-f]{8}$/);
    expect(r.memberHashKeys).toEqual(['methods.log', 'methods.ping', 'state.count']);
    expect(r.runtimeLoaded).toEqual([]);
    expect(r.blockedAttempts).toEqual([]);
    expect(r.registryPresent).toBe(false);
  });

  it('commonjs and ESM entries compute the same contract hash', () => {
    expect(runProbe(cjsEntry, 'cjs').hash).toBe(runProbe(esmEntry, 'esm').hash);
  });

  // Contract-entry-only apps keep working where `require` exists: getState() loads the
  // runtime lazily on first call (never at import), never react / react-native / nitro on
  // the web entry. This is the path the React Native app relies on (Metro has `require`).
  it('commonjs: getState() loads the runtime only when called', () => {
    const r = runProbe(cjsEntry, 'cjs', true);
    expect(r.error).toBeUndefined();
    expect(r.runtimeLoaded).toEqual([]);
    expect(r.registryPresent).toBe(false);
    expect(r.afterGetState?.threw).toBe(false);
    expect(r.afterGetState?.hasIsProvided).toBe(true);
    expect(r.afterGetState?.registryPresent).toBe(true);
    expect(
      r.afterGetState?.runtimeLoaded.some((u) => u.endsWith('/runtime/defaultInstance.js')),
    ).toBe(true);
    expect(r.blockedAttempts).toEqual([]);
  });

  // Pure ESM has no `require` to load the runtime lazily: the only environment that needs
  // the extra import. getState() and the hook form throw a clear BridgeError naming it.
  it('module (ESM): getState() and the hook form without the runtime entry throw a clear error', () => {
    const r = runProbe(esmEntry, 'esm', true);
    expect(r.error).toBeUndefined();
    expect(r.afterGetState?.threw).toBe(true);
    expect(r.afterGetState?.code).toBe('BRIDGE_NOT_READY');
    expect(r.afterGetState?.message).toContain('purity.probe');
    expect(r.afterGetState?.message).toContain("import '@gamitolab/bridgekit'");
    expect(r.afterGetState?.message).not.toMatch(/require is not defined/);
    expect(r.afterGetState?.hookCode).toBe('BRIDGE_NOT_READY');
    expect(r.afterGetState?.hookMessage).toContain("import '@gamitolab/bridgekit'");
    expect(r.afterGetState?.runtimeLoaded).toEqual([]);
    expect(r.afterGetState?.registryPresent).toBe(false);
    expect(r.blockedAttempts).toEqual([]);
  });
});
