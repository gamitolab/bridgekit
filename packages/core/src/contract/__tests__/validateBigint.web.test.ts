// B-25: validate() must report a mismatch, never throw, when the value holds a BigInt
// (JSON.stringify throws TypeError on BigInt). Covers literals, enum and oneOf.

import { describe, expect, it } from '@jest/globals';
import { validate } from '../codec';
import { t } from '../schema';

describe('validate with BigInt input', () => {
  it('literals returns ok:false for a BigInt', () => {
    const result = validate(t.literals('a', 'b'), BigInt(1));
    expect(result).toMatchObject({ ok: false, path: '' });
    expect(result.ok === false && result.message).toContain('1n');
  });

  it('enum returns ok:false for a BigInt', () => {
    expect(validate(t.enum({ A: 1, B: 2 }), BigInt(1))).toMatchObject({ ok: false });
  });

  it('oneOf returns ok:false for a BigInt', () => {
    expect(validate(t.oneOf([t.string(), t.number()]), BigInt(1))).toMatchObject({ ok: false });
  });

  it('oneOf returns ok:false for an object holding a nested BigInt', () => {
    expect(validate(t.oneOf([t.string(), t.number()]), { n: BigInt(7) })).toMatchObject({
      ok: false,
    });
  });

  it('literals returns ok:false for a cyclic object instead of throwing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(validate(t.literals('a'), cyclic)).toMatchObject({ ok: false });
  });

  it('valid values still pass (unchanged)', () => {
    expect(validate(t.literals('a', 'b'), 'a')).toEqual({ ok: true });
    expect(validate(t.enum({ A: 1 }), 1)).toEqual({ ok: true });
    expect(validate(t.oneOf([t.string(), t.int64()]), BigInt(1))).toEqual({ ok: true });
  });
});

describe('array with a hole', () => {
  it('validate rejects [1, undefined, 3] for t.array(t.number())', () => {
    expect(validate(t.array(t.number()), [1, undefined, 3])).toMatchObject({
      ok: false,
      path: '[1]',
    });
  });
});
