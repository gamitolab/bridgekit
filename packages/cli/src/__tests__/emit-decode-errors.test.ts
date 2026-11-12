import { readFileSync } from 'node:fs';
import path from 'node:path';

import { emitKotlinContract } from '../emit/kotlin.js';
import { loadContractsFromFile } from '../load.js';
import { makeTempDir, removeTempDir, writeFile } from './helpers/inProcessCli.js';

let kotlin: string;

beforeAll(async () => {
  const dir = makeTempDir('emit-decode-errors');
  try {
    const file = path.join(dir, 'decode-errors.contract.ts');
    writeFile(
      file,
      readFileSync(path.join(__dirname, 'fixtures/decode-errors.fixture.ts'), 'utf8'),
    );
    const [token] = await loadContractsFromFile(file);
    kotlin = emitKotlinContract(
      token as NonNullable<typeof token>,
      'com.bridgekit.generated.fixtures',
      undefined,
      { generatorVersion: 'test' },
    ).content;
  } finally {
    removeTempDir(dir);
  }
});

describe('Kotlin decode failures', () => {
  test('never throw IllegalStateException or IllegalArgumentException from a decoder', () => {
    expect(kotlin).not.toContain('IllegalStateException');
    expect(kotlin).not.toMatch(/IllegalArgumentException\("Unknown \w+ discriminant/);
    const illegalArgs = kotlin.match(/IllegalArgumentException\([^)]*\)/g) ?? [];
    expect(illegalArgs).toEqual([
      'IllegalArgumentException("Unknown member: $member")',
      'IllegalArgumentException("Unknown sync member: $member")',
      'IllegalArgumentException("Unknown stream: $member")',
    ]);
  });

  test('never call a throwing String.toLong() on wire input', () => {
    expect(kotlin).not.toMatch(/is String -> v\.toLong\(\)/);
    expect(kotlin).toContain('v.toLongOrNull()');
  });

  test('decode Base64 through the strict helper, so malformed input is a decode failure', () => {
    expect(kotlin).not.toContain('android.util.Base64');
    expect(kotlin).toContain('Codecs.decodeBridgeBase64(raw["blob"] as? String ?: throw');
    expect(kotlin).toContain('"ByteArray")) ?: throw BridgeKitDecodeException(');
  });

  test('codec decoders thread the value path', () => {
    expect(kotlin).toContain('fun decodeSaveParams(raw: Map<*, *>, path: String = ""): SaveParams');
    expect(kotlin).toMatch(/mapIndexed \{ i0, e0 ->/);
    expect(kotlin).toContain(
      'items = (raw["items"] as? List<*>)?.mapIndexed { i0, e0 -> CompileDecodeErrorsCodecs.decodeSaveParamsItemsItem(e0 as? Map<*, *> ?: throw BridgeKitDecodeException((if (path.isEmpty()) "items" else path + ".items") + "[" + i0 + "]", "SaveParamsItemsItem"), (if (path.isEmpty()) "items" else path + ".items") + "[" + i0 + "]") }',
    );
    expect(kotlin).toContain('+ "[" + i0 + "]") + "[" + i1 + "]"');
    expect(kotlin).toContain('"Unknown member: $member"');
  });

  test('the unknown-member signal stays byte-identical (existing behaviour)', () => {
    expect(kotlin).toContain(
      '                    else -> throw IllegalArgumentException("Unknown member: $member")',
    );
  });

  test('plain-cast results fail as decode errors with the result path', () => {
    expect(kotlin).not.toContain('Unexpected null result');
    expect(kotlin).toContain('throw BridgeKitDecodeException("result", "Double")');
    expect(kotlin).toContain('import com.bridgekit.runtime.BridgeKitDecodeException');
  });
});
