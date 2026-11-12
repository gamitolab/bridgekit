// ---------------------------------------------------------------------------
// t.binary() Base64 parity across runtimes. The cases live in
// fixtures/base64-cases.json so the Swift (and Kotlin) harnesses run the same table:
// emit standard padded Base64; accept padded or unpadded input; reject any
// character outside the alphabet (whitespace included), a wrong pad count,
// padding in the middle, and a data length of 4n+1.
// ---------------------------------------------------------------------------

import { decode, decodeErrorPath, encode, validate } from '../codec';
import { t } from '../schema';
import cases from './fixtures/base64-cases.json';

type DecodeCase = { name: string; input: string; bytes?: number[]; reject?: string };
type EncodeCase = { name: string; bytes: number[]; output: string };

const REASON: Record<string, RegExp> = {
  'invalid-character': /binary decode: invalid base64 character/,
  'invalid-padding': /binary decode: invalid base64 padding/,
  'invalid-length': /binary decode: invalid base64 length/,
};

const decodeCases = cases.decode as DecodeCase[];
const accepted = decodeCases.filter((c) => c.bytes !== undefined);
const rejected = decodeCases.filter((c) => c.reject !== undefined);

describe('base64 decode accepts padded and unpadded standard Base64', () => {
  it.each(accepted)('$name: $input', ({ input, bytes }) => {
    const decoded = decode(t.binary(), input);
    expect(decoded).toStrictEqual(new Uint8Array(bytes ?? []));
    expect(validate(t.binary(), decoded).ok).toBe(true);
  });
});

describe('base64 decode rejects everything else with a decode error', () => {
  it.each(rejected)('$name: $input', ({ input, reject }) => {
    const pattern = REASON[reject ?? ''];
    expect(pattern).toBeDefined();
    expect(() => decode(t.binary(), input)).toThrow(TypeError);
    expect(() => decode(t.binary(), input)).toThrow(pattern as RegExp);
    // The raw wire string is never a valid binary value either.
    expect(validate(t.binary(), input).ok).toBe(false);
  });

  it('reports the path of a rejected nested binary slot', () => {
    const schema = t.object({ files: t.array(t.binary()) });
    let error: unknown;
    try {
      decode(schema, { files: ['AQ==', 'A Q=='] });
    } catch (e) {
      error = e;
    }
    expect(decodeErrorPath(error)).toBe('files[1]');
  });
});

describe('base64 encode emits standard padded Base64', () => {
  it.each(cases.encode as EncodeCase[])('$name', ({ bytes, output }) => {
    expect(encode(t.binary(), new Uint8Array(bytes))).toBe(output);
    expect(decode(t.binary(), output)).toStrictEqual(new Uint8Array(bytes));
  });
});
