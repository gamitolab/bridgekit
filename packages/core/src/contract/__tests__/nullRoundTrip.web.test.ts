// ---------------------------------------------------------------------------
// Explicit null round trip, table-driven: one row per (position x wrapper x input).
//
// Rule: a schema "admits a bare wire null" when it is t.nullable(T), t.json(), or
// t.optional() of one of those. There, an explicit null encodes to null and decodes
// back to null at every position. For t.optional(T) where T does not admit null,
// validate() rejects null (so it never leaves JS) and an inbound wire null means
// "absent": a dropped key in objects/records/union variants, an undefined slot in
// arrays/tuples. undefined stays absent wherever the schema is optional.
//
// Unavoidable collapse: arrays and tuples have no absent slot on the wire (an
// optional gap travels as null, matching Kotlin List<T?> / Swift [T?]), so where the
// item admits null an undefined item comes back as null.
// ---------------------------------------------------------------------------

import { decode, encode, validate } from '../codec';
import { type AnySchema, t } from '../schema';

type Position = 'top' | 'object' | 'array' | 'record' | 'tuple' | 'union';
type Wrapper = 'optional' | 'nullable' | 'optional(nullable)' | 'json' | 'optional(json)';
type Input = 'null' | 'undefined';
/** What the decoded container holds at the probed position. */
type Outcome = 'null' | 'absent';

const POSITIONS: readonly Position[] = ['top', 'object', 'array', 'record', 'tuple', 'union'];

function wrap(wrapper: Wrapper): AnySchema {
  switch (wrapper) {
    case 'optional':
      return t.optional(t.string());
    case 'nullable':
      return t.nullable(t.string());
    case 'optional(nullable)':
      return t.optional(t.nullable(t.string()));
    case 'json':
      return t.json();
    case 'optional(json)':
      return t.optional(t.json());
  }
}

function place(position: Position, inner: AnySchema): AnySchema {
  switch (position) {
    case 'top':
      return inner;
    case 'object':
      return t.object({ id: t.string(), v: inner });
    case 'array':
      return t.array(inner);
    case 'record':
      return t.record(inner);
    case 'tuple':
      return t.tuple([t.string(), inner] as const);
    case 'union':
      return t.union('type', { a: t.object({ v: inner }) });
  }
}

/** The JS value with `x` at the probed position (undefined = absent key / empty slot). */
function valueAt(position: Position, x: unknown): unknown {
  switch (position) {
    case 'top':
      return x;
    case 'object':
      return x === undefined ? { id: 'k' } : { id: 'k', v: x };
    case 'array':
      return [x];
    case 'record':
      // Records decode to null-prototype objects.
      return Object.assign(Object.create(null), x === undefined ? {} : { k: x });
    case 'tuple':
      return ['t', x];
    case 'union':
      return x === undefined ? { type: 'a' } : { type: 'a', v: x };
  }
}

/** Expected decoded value for an outcome at a position. */
function decodedAt(position: Position, outcome: Outcome): unknown {
  return valueAt(position, outcome === 'null' ? null : undefined);
}

/** Expected wire form: keys vanish when absent, slots carry null, top level is bare. */
function wireAt(position: Position, input: Input): unknown {
  const x = input === 'null' ? null : undefined;
  if (position === 'array' || position === 'tuple') return valueAt(position, null);
  return valueAt(position, x);
}

type Row = {
  wrapper: Wrapper;
  input: Input;
  /** validate() of the JS value; false means it never leaves JS. */
  valid: boolean;
  /** Decoded outcome at keyed positions (top, object, record, union). */
  keyed: Outcome;
  /** Decoded outcome at slot positions (array, tuple). */
  slot: Outcome;
};

const ROWS: readonly Row[] = [
  // optional(T): null is not a value of the schema; wire null inbound means absent.
  { wrapper: 'optional', input: 'null', valid: false, keyed: 'absent', slot: 'absent' },
  { wrapper: 'optional', input: 'undefined', valid: true, keyed: 'absent', slot: 'absent' },
  { wrapper: 'nullable', input: 'null', valid: true, keyed: 'null', slot: 'null' },
  // nullable(T) is not optional: undefined is invalid; an absent inbound value reads null.
  { wrapper: 'nullable', input: 'undefined', valid: false, keyed: 'null', slot: 'null' },
  { wrapper: 'optional(nullable)', input: 'null', valid: true, keyed: 'null', slot: 'null' },
  { wrapper: 'optional(nullable)', input: 'undefined', valid: true, keyed: 'absent', slot: 'null' },
  { wrapper: 'json', input: 'null', valid: true, keyed: 'null', slot: 'null' },
  { wrapper: 'optional(json)', input: 'null', valid: true, keyed: 'null', slot: 'null' },
  { wrapper: 'optional(json)', input: 'undefined', valid: true, keyed: 'absent', slot: 'null' },
];

const CASES = ROWS.flatMap((row) => POSITIONS.map((position) => ({ ...row, position })));

describe('explicit null round trip (codec encode -> decode)', () => {
  it.each(CASES)('$wrapper @ $position, input $input', (row) => {
    const schema = place(row.position, wrap(row.wrapper));
    const value = valueAt(row.position, row.input === 'null' ? null : undefined);
    // A record has no declared keys: an absent key is an empty (valid) record and stays
    // absent whatever the value schema.
    const emptyRecord = row.position === 'record' && row.input === 'undefined';
    const valid = emptyRecord ? true : row.valid;
    const outcome = emptyRecord
      ? 'absent'
      : row.position === 'array' || row.position === 'tuple'
        ? row.slot
        : row.keyed;
    const expected = decodedAt(row.position, outcome);

    expect(validate(schema, value).ok).toBe(valid);
    // Top-level undefined never crosses: the invoke layer sends no payload instead.
    if (row.position === 'top' && row.input === 'undefined') {
      expect(decode(schema, undefined)).toStrictEqual(expected);
      return;
    }

    if (valid) {
      const wire = encode(schema, value);
      expect(wire).toStrictEqual(wireAt(row.position, row.input));
      const decoded = decode(schema, wire);
      expect(decoded).toStrictEqual(expected);
      expect(validate(schema, decoded).ok).toBe(true);
    } else {
      // Inbound wire form native may legitimately send for this slot.
      const wire = wireAt(row.position, row.input);
      expect(decode(schema, wire)).toStrictEqual(expected);
    }
  });

  it('every row that decodes to null agrees with validate(schema, null)', () => {
    for (const row of ROWS) {
      if (row.input !== 'null') continue;
      expect(validate(wrap(row.wrapper), null).ok).toBe(row.keyed === 'null');
    }
  });

  it('nested json keeps nulls inside an optional(json) value', () => {
    const schema = t.object({ blob: t.optional(t.json()) });
    const wire = encode(schema, { blob: { a: null, list: [null, 1] } });
    expect(wire).toEqual({ blob: { a: null, list: [null, 1] } });
    expect(decode(schema, wire)).toEqual({ blob: { a: null, list: [null, 1] } });
  });
});
