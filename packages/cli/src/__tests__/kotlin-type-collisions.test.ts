import { existsSync } from 'node:fs';
import path from 'node:path';

import { emitKotlinContract, findKotlinTypeCollisions } from '../emit/kotlin.js';
import type { RawContractToken } from '../load.js';
import {
  captureOutput,
  loadInProcessCli,
  makeTempDir,
  type RunBridgekitCommand,
  removeTempDir,
  writeFile,
} from './helpers/inProcessCli.js';

function token(
  id: string,
  methods: Record<string, unknown>,
  state: Record<string, unknown> = {},
): RawContractToken {
  return {
    hash: '00000000',
    descriptor: { $type: 'com.bridgekit.contract', id, methods, streams: {}, state },
  };
}

const getWithId = {
  kind: 'query',
  params: { kind: 'object', fields: { id: { kind: 'string' } } },
  result: { kind: 'string' },
};

describe('findKotlinTypeCollisions', () => {
  test('reports the same type name declared by two contracts in one package', () => {
    const results = [
      emitKotlinContract(token('app.user', { get: getWithId }), 'com.app.generated', 'AppUser'),
      emitKotlinContract(token('app.order', { get: getWithId }), 'com.app.generated', 'AppOrder'),
    ];
    const { errors } = findKotlinTypeCollisions(results);
    expect(errors).toEqual([
      "Kotlin type 'GetParams' is declared twice in package 'com.app.generated': by contract 'app.order' (methods.get) and by contract 'app.user' (methods.get). Generate one of the contracts with a different --package in its own run, or rename one of the members.",
    ]);
  });

  test('allows the same type name in different packages', () => {
    const results = [
      emitKotlinContract(token('app.user', { get: getWithId }), 'com.app.user', 'AppUser'),
      emitKotlinContract(token('app.order', { get: getWithId }), 'com.app.order', 'AppOrder'),
    ];
    expect(findKotlinTypeCollisions(results)).toEqual({ errors: [], warnings: [] });
  });

  test('reports a contract class name that collides with another contract type', () => {
    const results = [
      emitKotlinContract(token('app.a', {}), 'com.app.generated', 'SaveResult'),
      emitKotlinContract(
        token('app.b', {
          save: { kind: 'query', result: { kind: 'object', fields: { x: { kind: 'string' } } } },
        }),
        'com.app.generated',
        'AppB',
      ),
    ];
    const { errors } = findKotlinTypeCollisions(results);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Kotlin type 'SaveResult'");
    expect(errors[0]).toContain("contract 'app.a' (contract class)");
    expect(errors[0]).toContain("contract 'app.b' (methods.save)");
  });

  test('fails a type that shadows a Kotlin type the generated code uses', () => {
    const results = [
      emitKotlinContract(
        token(
          'app.s',
          {},
          {
            map: {
              kind: 'state',
              value: { kind: 'object', fields: { a: { kind: 'string' } } },
              initial: { a: '' },
            },
          },
        ),
        'com.app.generated',
        'AppS',
      ),
    ];
    const { errors } = findKotlinTypeCollisions(results);
    expect(errors).toEqual([
      "Kotlin type 'Map' generated for contract 'app.s' (state.map) shadows kotlin.collections.Map, which generated code uses. Rename the member.",
    ]);
  });

  test('warns, without failing, about a type that shadows another common Kotlin type', () => {
    const results = [
      emitKotlinContract(
        token(
          'app.e',
          {},
          {
            error: {
              kind: 'state',
              value: { kind: 'object', fields: { a: { kind: 'string' } } },
              initial: { a: '' },
            },
          },
        ),
        'com.app.generated',
        'AppE',
      ),
    ];
    expect(findKotlinTypeCollisions(results)).toEqual({
      errors: [],
      warnings: [
        "Kotlin type 'Error' generated for contract 'app.e' (state.error) shadows kotlin.Error for code in package 'com.app.generated'.",
      ],
    });
  });
});

describe('generate with colliding Kotlin types', () => {
  let run: RunBridgekitCommand;
  let tempDir: string;

  beforeAll(async () => {
    run = await loadInProcessCli();
  });
  beforeEach(() => {
    tempDir = makeTempDir('kotlin-collisions');
    for (const id of ['user', 'order']) {
      writeFile(
        path.join(tempDir, `contracts/${id}.contract.ts`),
        `import { defineContract, t } from '@gamitolab/bridgekit/contract';
export const C = defineContract('app.${id}', { methods: { get: t.query(t.object({ id: t.string() }), t.string()) } });
`,
      );
    }
  });
  afterEach(() => removeTempDir(tempDir));

  const args = (extra: string[]) => [
    'generate',
    '--contracts',
    `${tempDir}/contracts/*.contract.ts`,
    '--out-dir',
    `${tempDir}/out`,
    ...extra,
  ];

  test('fails before writing anything under a shared --package', async () => {
    const outcome = run(args(['--package', 'com.app.generated']));
    await expect(outcome).rejects.toThrow(/Kotlin type 'GetParams' is declared twice/);
    expect(existsSync(path.join(tempDir, 'out'))).toBe(false);
  });

  test('--check fails the same way', async () => {
    await expect(run(args(['--package', 'com.app.generated', '--check']))).rejects.toThrow(
      /declared twice/,
    );
  });

  test('derived per-contract packages still generate (existing behaviour)', async () => {
    const { result } = await captureOutput(() => run(args([])));
    expect(result).toBe(0);
  });
});
