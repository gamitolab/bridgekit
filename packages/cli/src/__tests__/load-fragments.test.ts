import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';

import { loadContractsFromFile } from '../load.js';
import { makeTempDir, removeTempDir, writeFile } from './helpers/inProcessCli.js';

const SHARED = `import { t } from '@gamitolab/bridgekit/contract';
import { Id } from './base';
export const Address = t.object({ id: Id, street: t.string() });
`;

const BASE = `import { t } from '@gamitolab/bridgekit/contract';
export const Id = t.string();
`;

function contractImporting(specifier: string, id: string): string {
  return `import { defineContract, t } from '@gamitolab/bridgekit/contract';
import { Address } from '${specifier}';
export const C = defineContract('${id}', {
  methods: { save: t.query(Address, t.boolean()) },
});
`;
}

let workspace: string;
let root: string;

beforeEach(() => {
  workspace = makeTempDir('load-fragments');
  root = path.join(workspace, 'project');
  mkdirSync(root);
});

afterEach(() => removeTempDir(workspace));

describe('shared contract fragments', () => {
  test('two contracts share a pure fragment that imports another pure fragment', async () => {
    writeFile(path.join(root, 'schemas/shared.ts'), SHARED);
    writeFile(path.join(root, 'schemas/base.ts'), BASE);
    writeFile(path.join(root, 'a.contract.ts'), contractImporting('./schemas/shared', 'frag.a'));
    writeFile(path.join(root, 'b.contract.ts'), contractImporting('./schemas/shared.ts', 'frag.b'));

    for (const [file, id] of [
      ['a.contract.ts', 'frag.a'],
      ['b.contract.ts', 'frag.b'],
    ] as const) {
      const tokens = await loadContractsFromFile(path.join(root, file), { projectRoot: root });
      expect(tokens).toHaveLength(1);
      expect(tokens[0]?.descriptor.id).toBe(id);
      expect(tokens[0]?.descriptor.methods.save).toMatchObject({
        params: { kind: 'object', fields: { id: { kind: 'string' }, street: { kind: 'string' } } },
      });
    }
  });

  test('pure fragments that import each other do not loop', async () => {
    writeFile(
      path.join(root, 'shared.ts'),
      `import { t } from '@gamitolab/bridgekit/contract';
import { tag } from './other';
export const Address = t.object({ street: t.string() });
export const label = () => tag;
`,
    );
    writeFile(
      path.join(root, 'other.ts'),
      `import { label } from './shared';
export const tag = 'x';
export const again = () => label;
`,
    );
    writeFile(path.join(root, 'c.contract.ts'), contractImporting('./shared', 'frag.cycle'));
    await expect(
      loadContractsFromFile(path.join(root, 'c.contract.ts'), { projectRoot: root }),
    ).resolves.toHaveLength(1);
  });

  test('an impure fragment is rejected before any code runs', async () => {
    const marker = path.join(workspace, 'ran.txt');
    writeFile(
      path.join(root, 'shared.ts'),
      `import { writeFileSync } from 'node:fs';
import { t } from '@gamitolab/bridgekit/contract';
writeFileSync(${JSON.stringify(marker)}, 'ran');
export const Address = t.object({ street: t.string() });
`,
    );
    writeFile(path.join(root, 'd.contract.ts'), contractImporting('./shared', 'frag.impure'));

    const load = loadContractsFromFile(path.join(root, 'd.contract.ts'), { projectRoot: root });
    await expect(load).rejects.toThrow(/Purity rule violation/);
    await expect(
      loadContractsFromFile(path.join(root, 'd.contract.ts'), { projectRoot: root }),
    ).rejects.toThrow(/shared\.ts:1: purity violation — disallowed import 'node:fs'/);
    expect(existsSync(marker)).toBe(false);
  });

  test('a fragment outside the project root is rejected', async () => {
    writeFile(
      path.join(workspace, 'outside.ts'),
      SHARED.replace("import { Id } from './base';\n", '').replace('id: Id, ', ''),
    );
    writeFile(path.join(root, 'e.contract.ts'), contractImporting('../outside', 'frag.escape'));
    await expect(
      loadContractsFromFile(path.join(root, 'e.contract.ts'), { projectRoot: root }),
    ).rejects.toThrow(/relative import '\.\.\/outside' resolves outside the project root/);
  });

  test('a symlink inside the root that points outside it is rejected', async () => {
    writeFile(path.join(workspace, 'outside.ts'), BASE);
    symlinkSync(path.join(workspace, 'outside.ts'), path.join(root, 'linked.ts'));
    writeFile(
      path.join(root, 'f.contract.ts'),
      `import { defineContract, t } from '@gamitolab/bridgekit/contract';
import { Id } from './linked';
export const C = defineContract('frag.symlink', { methods: { get: t.query(t.object({ id: Id }), t.string()) } });
`,
    );
    await expect(
      loadContractsFromFile(path.join(root, 'f.contract.ts'), { projectRoot: root }),
    ).rejects.toThrow(/resolves outside the project root/);
  });

  test('a fragment under node_modules is rejected', async () => {
    writeFile(path.join(root, 'node_modules/pkg/shared.ts'), SHARED);
    writeFile(
      path.join(root, 'g.contract.ts'),
      contractImporting('./node_modules/pkg/shared', 'frag.nodemodules'),
    );
    await expect(
      loadContractsFromFile(path.join(root, 'g.contract.ts'), { projectRoot: root }),
    ).rejects.toThrow(/node_modules/);
  });

  test('a relative import that does not resolve to an existing .ts file is rejected', async () => {
    writeFile(path.join(root, 'h.contract.ts'), contractImporting('./missing', 'frag.missing'));
    await expect(
      loadContractsFromFile(path.join(root, 'h.contract.ts'), { projectRoot: root }),
    ).rejects.toThrow(/relative import '\.\/missing' does not resolve to a \.ts file/);
  });

  test('the project root defaults to the working directory', async () => {
    writeFile(
      path.join(root, 'shared.ts'),
      SHARED.replace("import { Id } from './base';\n", '').replace('id: Id, ', ''),
    );
    writeFile(path.join(root, 'i.contract.ts'), contractImporting('./shared', 'frag.cwd'));
    // The Jest working directory (packages/cli) contains the workspace.
    await expect(loadContractsFromFile(path.join(root, 'i.contract.ts'))).resolves.toHaveLength(1);
  });
});
