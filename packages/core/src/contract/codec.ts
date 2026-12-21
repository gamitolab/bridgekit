// ---------------------------------------------------------------------------
// Codec — encode / decode / validate
//
// encode: walks declared schema, copies only declared fields, strips undefined
//         and functions, sanitizes t.json() deeply.
// decode: symmetric walk, tolerant of extra keys (drops them).
// validate: full type check returning { ok, path, message }.
//
// No imports from react or react-native (purity contract).
// ---------------------------------------------------------------------------

import type {
  AnySchema,
  ArraySchema,
  EnumSchema,
  LiteralsSchema,
  NullableSchema,
  ObjectSchema,
  OneOfSchema,
  OptionalSchema,
  RecordSchema,
  TupleSchema,
  UnionSchema,
} from './schema';

// ---- internal helpers -----------------------------------------------------

// D6: Pure-JS base64 helpers — no Buffer dependency (safe for Hermes/JSC/RN).
// Standard base64 alphabet per RFC 4648.
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Lookup table: charCode → 6-bit value, or -1 for anything outside the alphabet.
const BASE64_DECODE_TABLE = ((): Int8Array => {
  const t = new Int8Array(256).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    t[BASE64_CHARS.charCodeAt(i)] = i;
  }
  return t;
})();

/** Encode a Uint8Array to a base64 string (no line breaks, standard alphabet). */
function uint8ArrayToBase64(bytes: Uint8Array): string {
  // Use charAt() so noUncheckedIndexedAccess doesn't widen the return to string|undefined.
  const c = (idx: number): string => BASE64_CHARS.charAt(idx);
  const len = bytes.length;
  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    out +=
      c(b0 >> 2) +
      c(((b0 & 0x03) << 4) | (b1 >> 4)) +
      c(((b1 & 0x0f) << 2) | (b2 >> 6)) +
      c(b2 & 0x3f);
  }
  if (i + 1 === len) {
    const b0 = bytes[i] ?? 0;
    out += `${c(b0 >> 2) + c((b0 & 0x03) << 4)}==`;
  } else if (i + 2 === len) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    out += `${c(b0 >> 2) + c(((b0 & 0x03) << 4) | (b1 >> 4)) + c((b1 & 0x0f) << 2)}=`;
  }
  return out;
}

function base64Error(reason: 'character' | 'padding' | 'length', detail: string): TypeError {
  return new TypeError(`[bridgekit] binary decode: invalid base64 ${reason} (${detail})`);
}

/**
 * Decode a standard Base64 string (RFC 4648 alphabet) to a Uint8Array.
 * Padded and unpadded input are accepted. Everything else is rejected: any character
 * outside the alphabet (whitespace and the URL-safe `-` `_` included), padding in the
 * middle, a wrong pad count, and a data length of 4n+1. This is the rule decided for
 * all three runtimes (shared cases: __tests__/fixtures/base64-cases.json).
 */
function base64ToUint8Array(str: string): Uint8Array {
  const lookup = (code: number): number => (code < 256 ? (BASE64_DECODE_TABLE[code] ?? -1) : -1);
  const firstPad = str.indexOf('=');
  const dataLen = firstPad === -1 ? str.length : firstPad;
  for (let i = 0; i < dataLen; i++) {
    if (lookup(str.charCodeAt(i)) < 0) {
      throw base64Error('character', `${JSON.stringify(str.charAt(i))} at index ${i}`);
    }
  }
  const padLen = str.length - dataLen;
  for (let i = dataLen; i < str.length; i++) {
    const ch = str.charAt(i);
    if (ch === '=') continue;
    if (lookup(str.charCodeAt(i)) >= 0) {
      throw base64Error('padding', `data after padding at index ${i}`);
    }
    throw base64Error('character', `${JSON.stringify(ch)} at index ${i}`);
  }
  const rem = dataLen % 4;
  if (rem === 1) throw base64Error('length', `${dataLen} data characters`);
  // Padded input completes the last quantum exactly: 2 data chars + "==", 3 + "=".
  if (padLen > 0 && padLen !== (4 - rem) % 4) {
    throw base64Error('padding', `${padLen} pad character(s) after ${dataLen} data characters`);
  }

  const out = new Uint8Array(Math.floor((dataLen * 3) / 4));
  let outIdx = 0;
  let buf = 0;
  let bits = 0;
  for (let i = 0; i < dataLen; i++) {
    buf = ((buf << 6) | lookup(str.charCodeAt(i))) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx++] = (buf >> bits) & 0xff;
    }
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isReservedObjectKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function createNullProtoRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function cycleError(): TypeError {
  return new TypeError('[bridgekit] codec sanitize: cycle detected in json value');
}

/**
 * Deep-sanitize an arbitrary value for t.json():
 * - strips undefined fields from objects
 * - strips function values from objects
 * - recurses into nested objects/arrays
 *
 * Also used as the universal schema-less sanitizer for marker contracts
 * (no schema → deep sanitize all outbound payloads to prevent AnyMap crashes).
 * Exported as sanitizeAny for use by the runtime.
 */
export function sanitizeAny(value: unknown): unknown {
  return sanitizeAnyWithSeen(value, new WeakSet<object>());
}

function sanitizeAnyWithSeen(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'function') return undefined;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value)) {
    if (seen.has(value)) throw cycleError();
    seen.add(value);
    try {
      return value.map((item) => sanitizeAnyWithSeen(item, seen)).filter((v) => v !== undefined);
    } finally {
      seen.delete(value);
    }
  }
  if (value instanceof Map) {
    if (seen.has(value)) throw cycleError();
    seen.add(value);
    try {
      const result = new Map<unknown, unknown>();
      for (const [k, v] of value.entries()) {
        const sanitizedKey = sanitizeAnyWithSeen(k, seen);
        const sanitizedValue = sanitizeAnyWithSeen(v, seen);
        if (sanitizedKey !== undefined && sanitizedValue !== undefined) {
          result.set(sanitizedKey, sanitizedValue);
        }
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }
  if (value instanceof Set) {
    if (seen.has(value)) throw cycleError();
    seen.add(value);
    try {
      const result = new Set<unknown>();
      for (const item of value.values()) {
        const sanitized = sanitizeAnyWithSeen(item, seen);
        if (sanitized !== undefined) {
          result.add(sanitized);
        }
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }
  if (isObject(value)) {
    if (seen.has(value)) throw cycleError();
    seen.add(value);
    const result = createNullProtoRecord();
    try {
      for (const [k, v] of Object.entries(value)) {
        if (isReservedObjectKey(k)) continue;
        if (v === undefined || typeof v === 'function') continue;
        const sanitized = sanitizeAnyWithSeen(v, seen);
        if (sanitized !== undefined) {
          result[k] = sanitized;
        }
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

// sanitizeJson reuses sanitizeAny (same algorithm)
function sanitizeJson(value: unknown): unknown {
  return sanitizeAny(value);
}

function sanitizeDecodePassthrough(value: unknown): unknown {
  if (Array.isArray(value) || isObject(value)) return sanitizeAny(value);
  return value;
}

function isOptionalSchema(schema: AnySchema): schema is OptionalSchema {
  return schema.kind === 'optional';
}

/**
 * Whether a bare wire null is a value of this schema: t.nullable(T), t.json(), or
 * t.optional() of one of those. Agrees with validate(schema, null) except for oneOf,
 * whose null travels inside the `@v` envelope, never bare.
 */
export function admitsBareNull(schema: AnySchema): boolean {
  switch (schema.kind) {
    case 'nullable':
    case 'json':
      return true;
    case 'optional':
      return admitsBareNull((schema as OptionalSchema).inner);
    default:
      return false;
  }
}

/**
 * Read a top-level value that a host may have dropped. The iOS Nitro layer drops a
 * top-level nil key (ios/nitro/NSDict.swift `toMap`), so a provider's nil arrives as
 * a missing value. Missing reads as null when the schema admits a bare null; otherwise
 * it stays undefined for the caller to treat as absent (optional) or as an error.
 */
export function readDroppedTopLevel(schema: AnySchema, value: unknown): unknown {
  return value === undefined && admitsBareNull(schema) ? null : value;
}

function encodeCollectionItem(schema: AnySchema, value: unknown): unknown {
  const encoded = encode(schema, value);
  // Positional null represents both an optional gap and a nullable null, matching
  // native parity: Kotlin List<T?> / Swift [T?] cannot distinguish them in JSON arrays.
  // On decode the slot reads null when the item admits null, undefined otherwise.
  if (encoded === undefined && isOptionalSchema(schema)) return null;
  return encoded;
}

function oneOfEncodeError(message: string): TypeError {
  return new TypeError(`[bridgekit] oneOf encode: ${message}`);
}

function oneOfDecodeError(path: string, message: string): CodecDecodeError {
  return new CodecDecodeError(path, `[bridgekit] oneOf decode: ${message}`);
}

// ---- encode ---------------------------------------------------------------

/**
 * Encode a value according to its schema for transport.
 *
 * - Walks the DECLARED schema only (no unknown keys pass through).
 * - Skips undefined and function values in objects/records.
 * - t.json() values get a deep sanitize (strips undefined/functions).
 * - Output is safe for JSON-shaped transport (no undefined inside objects/arrays).
 */
export function encode(schema: AnySchema, value: unknown): unknown {
  switch (schema.kind) {
    case 'string':
    case 'number':
    case 'boolean':
      return value;

    case 'void':
      return undefined;

    case 'json':
      return sanitizeJson(value);

    case 'literals':
      return value;

    case 'optional': {
      if (value === undefined) return undefined;
      return encode((schema as OptionalSchema).inner, value);
    }

    case 'nullable': {
      if (value === null) return null;
      return encode((schema as NullableSchema).inner, value);
    }

    case 'object': {
      if (!isObject(value)) return value;
      const objectSchema = schema as ObjectSchema;
      const result: Record<string, unknown> = {};
      for (const [key, fieldSchema] of Object.entries(objectSchema.fields)) {
        const fieldValue = (value as Record<string, unknown>)[key];
        if (fieldValue === undefined) continue; // skip missing/undefined fields
        if (typeof fieldValue === 'function') continue; // skip functions
        const encoded = encode(fieldSchema, fieldValue);
        if (encoded !== undefined) {
          result[key] = encoded;
        }
      }
      return result;
    }

    case 'array': {
      if (!Array.isArray(value)) return value;
      const arraySchema = schema as ArraySchema;
      return (value as unknown[])
        .map((item) => encodeCollectionItem(arraySchema.item, item))
        .filter((v) => v !== undefined);
    }

    case 'record': {
      if (!isObject(value)) return value;
      const recordSchema = schema as RecordSchema;
      const result = createNullProtoRecord();
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (isReservedObjectKey(k)) continue;
        if (v === undefined || typeof v === 'function') continue;
        const encoded = encode(recordSchema.value, v);
        if (encoded !== undefined) {
          result[k] = encoded;
        }
      }
      return result;
    }

    case 'union': {
      if (!isObject(value)) return value;
      const unionSchema = schema as UnionSchema;
      const discriminantValue = (value as Record<string, unknown>)[unionSchema.discriminant];
      if (typeof discriminantValue !== 'string') return value;
      const variantSchema = unionSchema.variants[discriminantValue];
      if (!variantSchema) return value;
      const encoded = encode(variantSchema, value) as Record<string, unknown>;
      if (isObject(encoded)) {
        return { [unionSchema.discriminant]: discriminantValue, ...encoded };
      }
      return encoded;
    }

    case 'int64': {
      if (typeof value !== 'bigint') return value;
      return value.toString();
    }

    case 'date': {
      if (!(value instanceof Date) || Number.isNaN((value as Date).getTime())) return value;
      return (value as Date).getTime();
    }

    case 'binary': {
      let bytes: Uint8Array;
      if (value instanceof Uint8Array) {
        bytes = value;
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        return value;
      }
      // D6: inline pure-JS base64 — no Buffer dependency (Hermes/JSC/RN safe)
      return uint8ArrayToBase64(bytes);
    }

    case 'enum': {
      return value; // wire is the numeric value
    }

    case 'tuple': {
      if (!Array.isArray(value)) return value;
      const tupleSchema = schema as TupleSchema;
      return tupleSchema.items.map((itemSchema, i) =>
        encodeCollectionItem(itemSchema, (value as unknown[])[i]),
      );
    }

    case 'oneOf': {
      const oneOfSchema = schema as OneOfSchema;
      for (let i = 0; i < oneOfSchema.options.length; i++) {
        const opt = oneOfSchema.options[i];
        if (opt === undefined) continue;
        const result = validateAt(opt, value, '');
        if (result.ok) {
          return { '@t': oneOfSchema.tags[i], '@v': encode(opt, value) };
        }
      }
      throw oneOfEncodeError(`value did not match any option (got ${typeof value})`);
    }

    default:
      return value;
  }
}

// ---- decode ---------------------------------------------------------------

/**
 * Decode a transport value to its typed form.
 *
 * - Tolerant of extra keys (drops them).
 * - optional/missing → undefined
 * - nullable/null → null
 * - closed sets are strict: a literal, enum value or union variant the schema does not
 *   list throws CodecDecodeError with its path, like the generated Swift and Kotlin
 *   decoders. A newer host sending a value this bundle does not know is a real
 *   incompatibility; it must not reach typed app code.
 */
export function decode(schema: AnySchema, value: unknown): unknown {
  return decodeAt(schema, value, '');
}

/**
 * A decode failure. Still a TypeError (existing callers match on it), plus the
 * path of the failing slot in the same format as validate() (`items[1].id`).
 */
export class CodecDecodeError extends TypeError {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = 'TypeError';
    this.path = path;
  }
}

/** Path of a decode failure thrown by decode(), or undefined for other errors. */
export function decodeErrorPath(error: unknown): string | undefined {
  return error instanceof CodecDecodeError ? error.path : undefined;
}

function decodeAt(schema: AnySchema, value: unknown, path: string): unknown {
  switch (schema.kind) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'void':
      return sanitizeDecodePassthrough(value);

    case 'json':
      return sanitizeJson(value);

    case 'literals': {
      const literalsSchema = schema as LiteralsSchema;
      if (!(literalsSchema.values as readonly unknown[]).includes(value)) {
        throw new CodecDecodeError(
          path,
          `[bridgekit] literals decode: Expected one of literal values [${literalsSchema.values.map(String).join(', ')}], got ${describeValue(value)}`,
        );
      }
      return value;
    }

    case 'optional': {
      if (value === undefined) return undefined;
      const inner = (schema as OptionalSchema).inner;
      // Wire null is the inner schema's own null when it admits a bare null
      // (optional(nullable(T)), optional(json)); otherwise it is an absent value
      // (the positional form of an optional gap in arrays and tuples).
      if (value === null) return admitsBareNull(inner) ? decodeAt(inner, null, path) : undefined;
      return decodeAt(inner, value, path);
    }

    case 'nullable': {
      if (value === null) return null;
      if (value === undefined) return null;
      return decodeAt((schema as NullableSchema).inner, value, path);
    }

    case 'object': {
      if (!isObject(value)) return sanitizeDecodePassthrough(value);
      const objectSchema = schema as ObjectSchema;
      const result: Record<string, unknown> = {};
      for (const [key, fieldSchema] of Object.entries(objectSchema.fields)) {
        const fieldValue = (value as Record<string, unknown>)[key];
        // A present null key stays null when the field admits null (see 'optional').
        const decoded = decodeAt(fieldSchema, fieldValue, appendPath(path, key));
        if (decoded !== undefined) {
          result[key] = decoded;
        }
      }
      return result;
    }

    case 'array': {
      if (!Array.isArray(value)) return sanitizeDecodePassthrough(value);
      const arraySchema = schema as ArraySchema;
      return (value as unknown[]).map((item, i) =>
        decodeAt(arraySchema.item, item, `${path}[${i}]`),
      );
    }

    case 'record': {
      if (!isObject(value)) return sanitizeDecodePassthrough(value);
      const recordSchema = schema as RecordSchema;
      const result = createNullProtoRecord();
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (isReservedObjectKey(k)) continue;
        const decoded = decodeAt(recordSchema.value, v, appendPath(path, k));
        // t.optional(T) value arriving as wire null means absent: drop the key.
        if (decoded !== undefined) result[k] = decoded;
      }
      return result;
    }

    case 'union': {
      if (!isObject(value)) return sanitizeDecodePassthrough(value);
      const unionSchema = schema as UnionSchema;
      const discriminantValue = (value as Record<string, unknown>)[unionSchema.discriminant];
      const discriminantPath = appendPath(path, unionSchema.discriminant);
      if (typeof discriminantValue !== 'string') {
        throw new CodecDecodeError(
          discriminantPath,
          `[bridgekit] union decode: Expected string discriminant "${unionSchema.discriminant}", got ${describeValue(discriminantValue)}`,
        );
      }
      const variantSchema = Object.hasOwn(unionSchema.variants, discriminantValue)
        ? unionSchema.variants[discriminantValue]
        : undefined;
      if (!variantSchema) {
        throw new CodecDecodeError(
          discriminantPath,
          `[bridgekit] union decode: Unknown variant "${discriminantValue}"`,
        );
      }
      const decoded = decodeAt(variantSchema, value, path) as Record<string, unknown>;
      if (isObject(decoded)) {
        return { [unionSchema.discriminant]: discriminantValue, ...decoded };
      }
      return decoded;
    }

    case 'int64': {
      if (typeof value !== 'string') {
        throw new CodecDecodeError(
          path,
          `[bridgekit] int64 decode: expected decimal string, got ${typeof value}`,
        );
      }
      // JD2-003: BigInt('') and whitespace-only strings silently coerce to 0n.
      if (!/^-?\d+$/.test(value)) {
        throw new CodecDecodeError(
          path,
          `[bridgekit] int64 decode: expected decimal string, got ${describeValue(value)}`,
        );
      }
      return BigInt(value);
    }

    case 'date': {
      if (value instanceof Date) return new Date(value.getTime());
      // C-1: Kotlin Long arrives as bigint via Nitro Int64; new Date(bigint) throws TypeError.
      // Handle both bigint (native bridge path) and number (JS self-invoke / older wire).
      const ms = typeof value === 'bigint' ? Number(value) : (value as number);
      return new Date(ms);
    }

    case 'binary': {
      if (value instanceof Uint8Array) return new Uint8Array(value);
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      // JD2-003: a wrong-typed wire value must not silently decode to empty bytes.
      if (typeof value !== 'string') {
        throw new CodecDecodeError(
          path,
          `[bridgekit] binary decode: expected base64 string, Uint8Array, or ArrayBuffer, got ${typeof value}`,
        );
      }
      // D6: wire is base64 string — decode without Buffer (Hermes/JSC/RN safe)
      try {
        return base64ToUint8Array(value);
      } catch (error) {
        throw new CodecDecodeError(path, error instanceof Error ? error.message : String(error));
      }
    }

    case 'enum': {
      // Wire is the numeric member value; one the schema does not list is rejected.
      const enumSchema = schema as EnumSchema;
      if (!enumSchema.members.some((m) => m.value === value)) {
        throw new CodecDecodeError(
          path,
          `[bridgekit] enum decode: Expected one of enum values [${enumSchema.members.map((m) => m.value).join(', ')}], got ${describeValue(value)}`,
        );
      }
      return value;
    }

    case 'tuple': {
      if (!Array.isArray(value)) return sanitizeDecodePassthrough(value);
      const tupleSchema = schema as TupleSchema;
      return tupleSchema.items.map((itemSchema, i) =>
        decodeAt(itemSchema, (value as unknown[])[i], `${path}[${i}]`),
      );
    }

    case 'oneOf': {
      if (!isObject(value)) {
        throw oneOfDecodeError(
          path,
          `expected @t/@v envelope, got ${Array.isArray(value) ? 'array' : typeof value}`,
        );
      }
      const oneOfSchema = schema as OneOfSchema;
      const envelope = value as Record<string, unknown>;
      const rawT = envelope['@t'];
      if (typeof rawT !== 'string') {
        throw new CodecDecodeError(
          path,
          `[bridgekit] oneOf decode: @t must be a string, got ${typeof rawT} (value: ${String(rawT)})`,
        );
      }
      // 5.1: @v must be present (the key must exist)
      if (!('@v' in envelope)) {
        throw new CodecDecodeError(
          path,
          `[bridgekit] oneOf decode: @v is missing from envelope (schema has ${oneOfSchema.options.length} option(s))`,
        );
      }
      const optionIndex = oneOfSchema.tags.indexOf(rawT);
      const opt = optionIndex >= 0 ? oneOfSchema.options[optionIndex] : undefined;
      if (opt === undefined) {
        throw new CodecDecodeError(
          path,
          `[bridgekit] oneOf decode: unknown @t=${rawT} (schema has ${oneOfSchema.options.length} option(s))`,
        );
      }
      const decoded = decodeAt(opt, envelope['@v'], path);
      const result = validateAt(opt, decoded, path);
      if (!result.ok) {
        throw oneOfDecodeError(
          result.path,
          `@v did not match option @t=${rawT}: ${result.message}`,
        );
      }
      return decoded;
    }

    default:
      return sanitizeDecodePassthrough(value);
  }
}

// ---- validate -------------------------------------------------------------

export type ValidationResult = { ok: true } | { ok: false; path: string; message: string };

/**
 * Describe a value for a validation message. Total: never throws, so validate()
 * reports BigInt (JSON.stringify throws on it) and cyclic values as mismatches.
 */
function describeValue(value: unknown): string {
  if (typeof value === 'bigint') return `${value.toString()}n`;
  try {
    const json = JSON.stringify(value, (_key, v: unknown) =>
      typeof v === 'bigint' ? `${v.toString()}n` : v,
    );
    return json === undefined ? String(value) : json;
  } catch {
    return `<${typeof value}>`;
  }
}

function validationError(path: string, message: string): ValidationResult {
  return { ok: false, path, message };
}

function appendPath(base: string, segment: string): string {
  if (!base) return segment;
  return `${base}.${segment}`;
}

function validateAt(schema: AnySchema, value: unknown, path: string): ValidationResult {
  switch (schema.kind) {
    case 'string':
      if (typeof value !== 'string') {
        return validationError(path, `Expected string, got ${typeof value}`);
      }
      return { ok: true };

    case 'number':
      if (typeof value !== 'number') {
        return validationError(path, `Expected number, got ${typeof value}`);
      }
      if (!Number.isFinite(value)) {
        return validationError(path, `Expected finite number, got ${String(value)}`);
      }
      return { ok: true };

    case 'boolean':
      if (typeof value !== 'boolean') {
        return validationError(path, `Expected boolean, got ${typeof value}`);
      }
      return { ok: true };

    case 'void':
      if (value !== undefined) {
        return validationError(path, `Expected undefined (void), got ${typeof value}`);
      }
      return { ok: true };

    case 'json':
      // t.json() is always valid (intentional escape hatch)
      return { ok: true };

    case 'literals': {
      const literalsSchema = schema as LiteralsSchema;
      if (!(literalsSchema.values as readonly unknown[]).includes(value)) {
        return validationError(
          path,
          `Expected one of literal values [${literalsSchema.values.map(String).join(', ')}], got ${describeValue(value)}`,
        );
      }
      return { ok: true };
    }

    case 'optional': {
      if (value === undefined) return { ok: true };
      return validateAt((schema as OptionalSchema).inner, value, path);
    }

    case 'nullable': {
      if (value === null) return { ok: true };
      return validateAt((schema as NullableSchema).inner, value, path);
    }

    case 'object': {
      if (!isObject(value)) {
        return validationError(path, `Expected object, got ${typeof value}`);
      }
      const objectSchema = schema as ObjectSchema;
      for (const [key, fieldSchema] of Object.entries(objectSchema.fields)) {
        const fieldValue = (value as Record<string, unknown>)[key];
        const result = validateAt(fieldSchema, fieldValue, appendPath(path, key));
        if (!result.ok) return result;
      }
      return { ok: true };
    }

    case 'array': {
      if (!Array.isArray(value)) {
        return validationError(path, `Expected array, got ${typeof value}`);
      }
      const arraySchema = schema as ArraySchema;
      for (let i = 0; i < value.length; i++) {
        const result = validateAt(arraySchema.item, value[i], `${path}[${i}]`);
        if (!result.ok) return result;
      }
      return { ok: true };
    }

    case 'record': {
      if (!isObject(value)) {
        return validationError(path, `Expected record (object), got ${typeof value}`);
      }
      const recordSchema = schema as RecordSchema;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const result = validateAt(recordSchema.value, v, appendPath(path, k));
        if (!result.ok) return result;
      }
      return { ok: true };
    }

    case 'union': {
      if (!isObject(value)) {
        return validationError(path, `Expected discriminated union object, got ${typeof value}`);
      }
      const unionSchema = schema as UnionSchema;
      const discriminantValue = (value as Record<string, unknown>)[unionSchema.discriminant];
      if (typeof discriminantValue !== 'string') {
        return validationError(
          appendPath(path, unionSchema.discriminant),
          `Expected string discriminant "${unionSchema.discriminant}"`,
        );
      }
      const variantSchema = unionSchema.variants[discriminantValue];
      if (!variantSchema) {
        return validationError(
          appendPath(path, unionSchema.discriminant),
          `Unknown variant "${discriminantValue}"`,
        );
      }
      return validateAt(variantSchema, value, path);
    }

    case 'int64': {
      if (typeof value !== 'bigint') {
        return validationError(path, `Expected bigint (int64), got ${typeof value}`);
      }
      return { ok: true };
    }

    case 'date': {
      if (!(value instanceof Date) || Number.isNaN((value as Date).getTime())) {
        return validationError(path, `Expected valid Date, got ${typeof value}`);
      }
      return { ok: true };
    }

    case 'binary': {
      if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer)) {
        return validationError(path, `Expected Uint8Array or ArrayBuffer, got ${typeof value}`);
      }
      return { ok: true };
    }

    case 'enum': {
      const enumSchema = schema as EnumSchema;
      if (!enumSchema.members.some((m) => m.value === value)) {
        const validValues = enumSchema.members.map((m) => m.value).join(', ');
        return validationError(
          path,
          `Expected one of enum values [${validValues}], got ${describeValue(value)}`,
        );
      }
      return { ok: true };
    }

    case 'tuple': {
      if (!Array.isArray(value)) {
        return validationError(path, `Expected tuple (array), got ${typeof value}`);
      }
      const tupleSchema = schema as TupleSchema;
      if ((value as unknown[]).length !== tupleSchema.items.length) {
        return validationError(
          path,
          `Expected tuple of arity ${tupleSchema.items.length}, got ${(value as unknown[]).length}`,
        );
      }
      for (let i = 0; i < tupleSchema.items.length; i++) {
        const item = tupleSchema.items[i];
        if (item === undefined) break;
        const result = validateAt(item, (value as unknown[])[i], `${path}[${i}]`);
        if (!result.ok) return result;
      }
      return { ok: true };
    }

    case 'oneOf': {
      const oneOfSchema = schema as OneOfSchema;
      const hasMatch = oneOfSchema.options.some((opt) => validateAt(opt, value, path).ok);
      if (!hasMatch) {
        return validationError(
          path,
          `Value did not match any oneOf option: ${describeValue(value)}`,
        );
      }
      return { ok: true };
    }

    default:
      return { ok: true };
  }
}

/**
 * Validate a value against a schema.
 * Returns `{ ok: true }` or `{ ok: false, path, message }`.
 * This is the dev-only layer (validation adds overhead).
 */
export function validate(schema: AnySchema, value: unknown): ValidationResult {
  return validateAt(schema, value, '');
}
