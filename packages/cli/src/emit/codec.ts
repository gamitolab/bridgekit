// emit/codec.ts — unified recursive codec walker for Kotlin codegen (D2, D9).
// One instance per contract. Borrows type names from KotlinTypeEmitter so codec
// fn names always match emitted type names. Composites register on demand.

import {
  type ArrayNode,
  escapeKotlinIdentifier,
  type KotlinTypeEmitter,
  kotlinStringLiteral,
  type NullableNode,
  type ObjectNode,
  type OneOfNode,
  type OptionalNode,
  type RecordNode,
  type SchemaNode,
  type TupleNode,
  toPascalCase,
  type UnionNode,
} from './types.js';

export function schemaNeedsCodec(node: SchemaNode): boolean {
  switch (node.kind) {
    case 'object':
    case 'union':
    case 'literals':
    case 'tuple':
    case 'oneOf':
      return true;
    // C-2: scalar types that require boundary codec transformation.
    // date: epoch-ms Long → Instant (boundaryDecode uses Instant.ofEpochMilli).
    // binary: Base64 String ↔ ByteArray through the generated strict helpers (BASE64_HELPERS).
    // enum: Int wire value → enum class via fromWire() (boundaryDecode already handles).
    // int64: defensive — Long passes through natively but uniform rule + Swift-portable.
    // encodeExpr and boundaryDecode already have correct cases for all four; only
    // the gating (isPlainCast = !schemaNeedsCodec) was bypassing them.
    case 'date':
    case 'binary':
    case 'enum':
    case 'int64':
      return true;
    case 'array':
      return schemaNeedsCodec((node as ArrayNode).item);
    case 'record':
      return schemaNeedsCodec((node as RecordNode).value);
    case 'optional':
    case 'nullable':
      return schemaNeedsCodec((node as OptionalNode | NullableNode).inner);
    default:
      return false;
  }
}

export class CodecWalker {
  private readonly emitter: KotlinTypeEmitter;
  private readonly className: string;
  /** Sink for generated composite codec functions (object/union). */
  private readonly register: (fn: string) => void;
  /** Names of composites already registered — prevents duplicate emission. */
  private readonly registered: Set<string>;

  constructor(
    emitter: KotlinTypeEmitter,
    className: string,
    register: (fn: string) => void,
    registered: Set<string>,
  ) {
    this.emitter = emitter;
    this.className = className;
    this.register = register;
    this.registered = registered;
  }

  /** The exact Kotlin type name the emitter assigns to `node` at `ctxName`. */
  private typeName(node: SchemaNode, ctxName: string): string {
    return this.emitter.emit(node, ctxName).typeName.replace(/\?$/, '');
  }

  // ---- method-boundary idioms --------------------------------------------
  // At a method result boundary the null handling lives on the OUTER return
  // (`if (result == null) null else ...`); the value itself decodes through the
  // same field idiom rooted at "result", so a wrong-typed result is a
  // BridgeKitDecodeException like any field — there is still ONE codec.

  /**
   * Encodes a method result/argument (`expr`, already the bare inner kind) for the
   * wire, registering any composite codec. Wrappers recurse via `encodeExpr`.
   */
  boundaryEncode(expr: string, node: SchemaNode, ctxName: string): string {
    if (
      node.kind === 'object' ||
      node.kind === 'union' ||
      node.kind === 'tuple' ||
      node.kind === 'oneOf'
    ) {
      const typeName = this.registerComposite(node, ctxName);
      return `${this.className}Codecs.encode${typeName}(${expr})`;
    }
    return this.encodeExpr(expr, node, ctxName);
  }

  /**
   * Decodes a non-null method result (`expr`, already the bare inner kind) from the
   * wire, registering any composite codec. Object/union use a bare `as Map<*, *>`;
   * arrays/records/literals reuse the inline walker decode.
   */
  boundaryDecode(expr: string, node: SchemaNode, ctxName: string): string {
    // Failures name the value path from the result root ("result", "result.items[2].id").
    return this.decodeExpr(expr, node, ctxName, '"result"');
  }

  // ---- ENCODE -------------------------------------------------------------

  /**
   * Returns a Kotlin expression that encodes `expr` (a typed Kotlin value at
   * `ctxName`) into its AnyMap wire form. Recurses through wrappers; bottoms out
   * in composite-function calls (which are registered as a side effect).
   */
  encodeExpr(expr: string, node: SchemaNode, ctxName: string): string {
    switch (node.kind) {
      case 'string':
      case 'number':
      case 'boolean':
      case 'json':
        return expr;
      case 'void':
        return 'null';
      case 'literals':
        return `${expr}.wireValue`;

      case 'optional':
      case 'nullable': {
        const inner = (node as OptionalNode | NullableNode).inner;
        return `${expr}?.let { ${this.encodeExpr('it', inner, ctxName)} }`;
      }

      case 'array': {
        const item = (node as ArrayNode).item;
        const itemCtx = `${ctxName}Item`;
        return `${expr}.map { ${this.encodeExpr('it', item, itemCtx)} }`;
      }

      case 'record': {
        const value = (node as RecordNode).value;
        const valueCtx = `${ctxName}Value`;
        return `${expr}.mapValues { ${this.encodeExpr('it.value', value, valueCtx)} }`;
      }

      case 'int64':
        return `${expr}.toString()`;

      case 'date':
        // encode Date → epoch millis (Long)
        return `${expr}.toEpochMilli()`;

      case 'binary': {
        // encode ByteArray → base64 string
        return `${this.base64Helpers()}.encodeBridgeBase64(${expr})`;
      }

      case 'enum': {
        // encode enum → wireValue (Int)
        return `${expr}.wireValue`;
      }

      case 'object':
      case 'union':
      case 'tuple':
      case 'oneOf': {
        const typeName = this.registerComposite(node, ctxName);
        return `${this.className}Codecs.encode${typeName}(${expr})`;
      }

      default:
        return expr;
    }
  }

  // ---- DECODE -------------------------------------------------------------

  /**
   * Returns a Kotlin expression that decodes `raw` (an `Any?` from the wire) into
   * the typed Kotlin value at `ctxName`. Required values fail-fast (W1-5) via
   * BridgeKitDecodeException; optional/nullable wrappers guard null at the wrapper.
   *
   * `pathExpr` is a Kotlin String EXPRESSION naming the value's path (a literal such
   * as `"result"`, or `path`-relative inside a codec function). Every failure throws
   * BridgeKitDecodeException(path, expectedType) so the engine maps it to
   * VALIDATION_FAILED. `depth` keeps nested lambda parameter names distinct.
   */
  decodeExpr(raw: string, node: SchemaNode, ctxName: string, pathExpr: string, depth = 0): string {
    const fail = (expected: string): string =>
      `throw BridgeKitDecodeException(${pathExpr}, ${kotlinStringLiteral(expected)})`;
    switch (node.kind) {
      case 'string':
        return `(${raw} as? String) ?: ${fail('String')}`;
      case 'number':
        return `when (val v = ${raw}) { is Number -> v.toDouble(); else -> ${fail('Double')} }`;
      case 'boolean':
        return `${raw} as? Boolean ?: ${fail('Boolean')}`;
      case 'json':
        return raw;
      case 'void':
        return 'Unit';

      case 'optional':
      case 'nullable': {
        const inner = (node as OptionalNode | NullableNode).inner;
        return `if (${raw} == null) null else ${this.decodeExpr(raw, inner, ctxName, pathExpr, depth)}`;
      }

      case 'literals': {
        const typeName = this.typeName(node, ctxName);
        return `${typeName}.fromWire(${raw} as? String ?: ${fail(typeName)}) ?: ${fail(typeName)}`;
      }

      case 'array': {
        const item = (node as ArrayNode).item;
        const itemCtx = `${ctxName}Item`;
        const i = `i${depth}`;
        const e = `e${depth}`;
        const itemPath = `${pathTerm(pathExpr)} + "[" + ${i} + "]"`;
        return `(${raw} as? List<*>)?.mapIndexed { ${i}, ${e} -> ${this.decodeExpr(e, item, itemCtx, itemPath, depth + 1)} } ?: ${fail('List')}`;
      }

      case 'record': {
        const value = (node as RecordNode).value;
        const valueCtx = `${ctxName}Value`;
        const k = `k${depth}`;
        const v = `v${depth}`;
        const valuePath = `${pathTerm(pathExpr)} + "." + ${k}`;
        return `(${raw} as? Map<*, *>)?.entries?.associate { (${k}, ${v}) -> ${k}.toString() to (${this.decodeExpr(v, value, valueCtx, valuePath, depth + 1)}) } ?: ${fail('Map')}`;
      }

      case 'int64':
        return `when (val v = ${raw}) { is String -> v.toLongOrNull() ?: ${fail('Long')}; else -> ${fail('Long')} }`;

      case 'date':
        return `java.time.Instant.ofEpochMilli(when (val v = ${raw}) { is Number -> v.toLong(); else -> ${fail('Instant')} })`;

      case 'binary':
        return `${this.base64Helpers()}.decodeBridgeBase64(${raw} as? String ?: ${fail('ByteArray')}) ?: ${fail('ByteArray')}`;

      case 'enum': {
        const typeName = this.typeName(node, ctxName);
        return `${typeName}.fromWire(when (val v = ${raw}) { is Number -> v.toInt(); else -> ${fail(typeName)} }) ?: ${fail(typeName)}`;
      }

      case 'object':
      case 'union':
      case 'oneOf': {
        const typeName = this.registerComposite(node, ctxName);
        return `${this.className}Codecs.decode${typeName}(${raw} as? Map<*, *> ?: ${fail(typeName)}, ${pathExpr})`;
      }

      case 'tuple': {
        const typeName = this.registerComposite(node, ctxName);
        return `${this.className}Codecs.decode${typeName}(${raw} as? List<*> ?: ${fail(typeName)}, ${pathExpr})`;
      }

      default:
        return raw;
    }
  }

  /** Registers the Base64 helpers once and returns the object that holds them. */
  private base64Helpers(): string {
    if (!this.registered.has(BASE64_HELPERS_KEY)) {
      this.registered.add(BASE64_HELPERS_KEY);
      this.register(BASE64_HELPERS);
    }
    return `${this.className}Codecs`;
  }

  // ---- composite registration --------------------------------------------

  /**
   * Ensures the composite (object/union) at `ctxName` has its encode<T>/decode<T>
   * functions emitted into the contract codec list, then returns its type name.
   * Idempotent — a composite reached at the same structural position is emitted once.
   */
  private registerComposite(node: SchemaNode, ctxName: string): string {
    const typeName = this.typeName(node, ctxName);
    if (this.registered.has(typeName)) return typeName;
    // Mark BEFORE recursing so a self-referential shape cannot infinite-loop.
    this.registered.add(typeName);

    let fn: string;
    if (node.kind === 'union') {
      fn = this.emitUnionCodec(typeName, node as UnionNode);
    } else if (node.kind === 'tuple') {
      fn = this.emitTupleCodec(typeName, node as TupleNode);
    } else if (node.kind === 'oneOf') {
      fn = this.emitOneOfCodec(typeName, node as OneOfNode);
    } else {
      fn = this.emitObjectCodec(typeName, node as ObjectNode);
    }
    this.register(fn);
    return typeName;
  }

  /**
   * Emits `encode<T>` + `decode<T>` for an object type. Every field is walked
   * through the same `encodeExpr`/`decodeExpr`, so nested composites recurse and
   * register their own codecs. Public so the top-level emitter can register
   * result/params object codecs through the identical path.
   */
  emitObjectCodec(dataClassName: string, objNode: ObjectNode): string {
    if (!this.registered.has(dataClassName)) this.registered.add(dataClassName);
    const encodeLines: string[] = [];
    const decodeLines: string[] = [];

    encodeLines.push(`fun encode${dataClassName}(value: ${dataClassName}): Map<String, Any?> {`);
    encodeLines.push(`    val map = mutableMapOf<String, Any?>()`);
    for (const [fieldName, fieldSchema] of Object.entries(objNode.fields)) {
      const isNullable = fieldSchema.kind === 'optional' || fieldSchema.kind === 'nullable';
      const inner = isNullable ? (fieldSchema as OptionalNode | NullableNode).inner : fieldSchema;
      const fieldCtx = dataClassName + toPascalCase(fieldName);
      const escapedAccess = `value.${escapeKotlinIdentifier(fieldName)}`;
      if (isNullable) {
        encodeLines.push(
          `    ${escapedAccess}?.let { map[${kotlinStringLiteral(fieldName)}] = ${this.encodeExpr('it', inner, fieldCtx)} }`,
        );
      } else {
        encodeLines.push(
          `    map[${kotlinStringLiteral(fieldName)}] = ${this.encodeExpr(escapedAccess, inner, fieldCtx)}`,
        );
      }
    }
    encodeLines.push(`    return map`);
    encodeLines.push(`}`);

    decodeLines.push(
      `fun decode${dataClassName}(raw: Map<*, *>, path: String = ""): ${dataClassName} = ${dataClassName}(`,
    );
    for (const [fieldName, fieldSchema] of Object.entries(objNode.fields)) {
      const isNullable = fieldSchema.kind === 'optional' || fieldSchema.kind === 'nullable';
      const inner = isNullable ? (fieldSchema as OptionalNode | NullableNode).inner : fieldSchema;
      const fieldCtx = dataClassName + toPascalCase(fieldName);
      const rawExpr = `raw[${kotlinStringLiteral(fieldName)}]`;
      const escapedParamName = escapeKotlinIdentifier(fieldName);
      const fieldPath = memberPath(fieldName);
      const decodeCall = isNullable
        ? `if (${rawExpr} == null) null else ${this.decodeExpr(rawExpr, inner, fieldCtx, fieldPath)}`
        : this.decodeExpr(rawExpr, inner, fieldCtx, fieldPath);
      decodeLines.push(`    ${escapedParamName} = ${decodeCall},`);
    }
    decodeLines.push(`)`);

    return [...encodeLines, '', ...decodeLines].join('\n');
  }

  /**
   * Emits `encode<T>` + `decode<T>` for a discriminated union (sealed class).
   * Variant fields walk through `encodeExpr`/`decodeExpr`, so a variant field that
   * is itself composite recurses correctly (the legacy emitUnionCodec called
   * encodeFieldValue here, which silently dropped composites — D2 bug).
   */
  emitUnionCodec(sealedName: string, node: UnionNode): string {
    if (!this.registered.has(sealedName)) this.registered.add(sealedName);
    const encodeLines: string[] = [];
    const decodeLines: string[] = [];

    encodeLines.push(
      `fun encode${sealedName}(value: ${sealedName}): Map<String, Any?> = when (value) {`,
    );
    for (const [variantName, variantSchema] of Object.entries(node.variants)) {
      const variantClass = `${sealedName}.${toPascalCase(variantName)}`;
      const fieldEntries = [
        `${kotlinStringLiteral(node.discriminant)} to ${kotlinStringLiteral(variantName)}`,
        ...Object.entries(variantSchema.fields).map(([f, fs]) => {
          const isNullable = fs.kind === 'optional' || fs.kind === 'nullable';
          const inner = isNullable ? (fs as OptionalNode | NullableNode).inner : fs;
          const fieldCtx = sealedName + toPascalCase(variantName) + toPascalCase(f);
          return `${kotlinStringLiteral(f)} to ${this.encodeExpr(`value.${escapeKotlinIdentifier(f)}`, inner, fieldCtx)}`;
        }),
      ];
      encodeLines.push(`    is ${variantClass} -> mapOf(${fieldEntries.join(', ')})`);
    }
    encodeLines.push(`}`);

    decodeLines.push(`fun decode${sealedName}(raw: Map<*, *>, path: String = ""): ${sealedName} {`);
    decodeLines.push(
      `    val disc = raw[${kotlinStringLiteral(node.discriminant)}] as? String ?: ""`,
    );
    decodeLines.push(`    return when (disc) {`);
    for (const [variantName, variantSchema] of Object.entries(node.variants)) {
      const variantClass = `${sealedName}.${toPascalCase(variantName)}`;
      const fieldArgs = Object.entries(variantSchema.fields).map(([f, fs]) => {
        const isNullable = fs.kind === 'optional' || fs.kind === 'nullable';
        const inner = isNullable ? (fs as OptionalNode | NullableNode).inner : fs;
        const fieldCtx = sealedName + toPascalCase(variantName) + toPascalCase(f);
        const rawExpr = `raw[${kotlinStringLiteral(f)}]`;
        const fieldPath = memberPath(f);
        const decodeCall = isNullable
          ? `if (${rawExpr} == null) null else ${this.decodeExpr(rawExpr, inner, fieldCtx, fieldPath)}`
          : this.decodeExpr(rawExpr, inner, fieldCtx, fieldPath);
        return `${escapeKotlinIdentifier(f)} = ${decodeCall}`;
      });
      decodeLines.push(
        `        ${kotlinStringLiteral(variantName)} -> ${variantClass}(${fieldArgs.join(', ')})`,
      );
    }
    decodeLines.push(
      `        else -> throw BridgeKitDecodeException(${memberPath(node.discriminant)}, "${sealedName}")`,
    );
    decodeLines.push(`    }`);
    decodeLines.push(`}`);

    return [...encodeLines, '', ...decodeLines].join('\n');
  }

  /**
   * Emits `encode<T>` + `decode<T>` for a tuple type (positional data class, List wire).
   * encode: value → listOf(encode(v0), encode(v1), ...)
   * decode: List<*> → T(decode(raw[0], item0), decode(raw[1], item1), ...)
   */
  emitTupleCodec(typeName: string, node: TupleNode): string {
    if (!this.registered.has(typeName)) this.registered.add(typeName);
    const encodeLines: string[] = [];
    const decodeLines: string[] = [];

    encodeLines.push(`fun encode${typeName}(value: ${typeName}): List<Any?> {`);
    const encodeItems = node.items.map((item, i) => {
      const itemCtx = `${typeName}V${i}`;
      return `    ${this.encodeExpr(`value.v${i}`, item, itemCtx)}`;
    });
    encodeLines.push(`    return listOf(`);
    for (const item of encodeItems) encodeLines.push(`${item},`);
    encodeLines.push(`    )`);
    encodeLines.push(`}`);

    decodeLines.push(`fun decode${typeName}(raw: List<*>, path: String = ""): ${typeName} {`);
    decodeLines.push(
      `    if (raw.size < ${node.items.length}) throw BridgeKitDecodeException(if (path.isEmpty()) "tuple" else path, "${typeName}")`,
    );
    const ctorArgs = node.items.map((item, i) => {
      const itemCtx = `${typeName}V${i}`;
      const itemPath = `(if (path.isEmpty()) "[${i}]" else path + "[${i}]")`;
      return `    val v${i} = ${this.decodeExpr(`raw[${i}]`, item, itemCtx, itemPath)}`;
    });
    for (const arg of ctorArgs) decodeLines.push(arg);
    const argList = node.items.map((_, i) => `v${i} = v${i}`).join(', ');
    decodeLines.push(`    return ${typeName}(${argList})`);
    decodeLines.push(`}`);

    return [...encodeLines, '', ...decodeLines].join('\n');
  }

  /**
   * Emits `encode<T>` + `decode<T>` for a oneOf (primitive union, sealed class, @t/@v envelope).
   * encode: when (value) { is T.Opt0 -> mapOf("@t" to "<stableTag>", "@v" to ...) }
   * decode: when (raw["@t"] as String) { "<stableTag>" -> T.Opt0(...) }
   */
  emitOneOfCodec(typeName: string, node: OneOfNode): string {
    if (!this.registered.has(typeName)) this.registered.add(typeName);
    const encodeLines: string[] = [];
    const decodeLines: string[] = [];
    const tags = node.tags;
    if (tags === undefined || tags.length !== node.options.length) {
      throw new Error(`[bridgekit] oneOf ${typeName} is missing stable option tags.`);
    }
    // oneOf tags are `<kind>:<hash8hex>` ASCII-safe values, so string-literal
    // escaping is byte-inert here; helpers stay for uniform defensive emission
    // and direct unit coverage in emit-escaping.test.ts.

    encodeLines.push(
      `fun encode${typeName}(value: ${typeName}): Map<String, Any?> = when (value) {`,
    );
    for (let i = 0; i < node.options.length; i++) {
      const opt = node.options[i];
      const optCtx = `${typeName}Opt${i}`;
      const encodeV = this.encodeExpr('value.value', opt, optCtx);
      encodeLines.push(
        `    is ${typeName}.Opt${i} -> mapOf("@t" to ${kotlinStringLiteral(tags[i])}, "@v" to ${encodeV})`,
      );
    }
    encodeLines.push(`}`);

    decodeLines.push(`fun decode${typeName}(raw: Map<*, *>, path: String = ""): ${typeName} {`);
    decodeLines.push(
      `    val tag = raw["@t"] as? String ?: throw BridgeKitDecodeException(${memberPath('@t')}, "${typeName}")`,
    );
    decodeLines.push(`    val v = raw["@v"]`);
    decodeLines.push(`    return when (tag) {`);
    for (let i = 0; i < node.options.length; i++) {
      const opt = node.options[i];
      const optCtx = `${typeName}Opt${i}`;
      const decodeV = this.decodeExpr('v', opt, optCtx, memberPath(`opt${i}`));
      decodeLines.push(
        `        ${kotlinStringLiteral(tags[i])} -> ${typeName}.Opt${i}(${decodeV})`,
      );
    }
    decodeLines.push(
      `        else -> throw BridgeKitDecodeException(${memberPath('@t')} + "=" + tag, "${typeName}")`,
    );
    decodeLines.push(`    }`);
    decodeLines.push(`}`);

    return [...encodeLines, '', ...decodeLines].join('\n');
  }
}

/**
 * Kotlin expression for `<path>.<name>` inside a codec function whose `path`
 * parameter is "" at the root (mirrors the Swift decoders).
 */
function memberPath(name: string): string {
  const lit = kotlinStringLiteral(name);
  const dotted = kotlinStringLiteral(`.${name}`);
  return `(if (path.isEmpty()) ${lit} else path + ${dotted})`;
}

/** Parenthesise a path expression unless it is a bare identifier or string literal. */
function pathTerm(expr: string): string {
  const simple = /^(?:[A-Za-z_][A-Za-z0-9_]*|"(?:[^"\\]|\\.)*")$/;
  const member = /^\(if \(path\.isEmpty\(\)\) "(?:[^"\\]|\\.)*" else path \+ "(?:[^"\\]|\\.)*"\)$/;
  return simple.test(expr) || member.test(expr) ? expr : `(${expr})`;
}

/**
 * t.binary() travels as standard Base64 (RFC 4648 alphabet). Every runtime emits it
 * padded and accepts it padded or unpadded; everything else is a decode failure:
 * any character outside the alphabet (whitespace included), a wrong pad count,
 * padding in the middle, a length of 4n+1. android.util.Base64 is not used: it
 * skips characters outside the alphabet, and it is a null-returning stub in JVM
 * unit tests, so the rule is implemented here and runs the same everywhere.
 */
const BASE64_HELPERS_KEY = '#bridgeBase64';
const BASE64_HELPERS = `private const val BRIDGE_BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** Standard padded Base64. */
fun encodeBridgeBase64(bytes: ByteArray): String {
    val out = StringBuilder((bytes.size + 2) / 3 * 4)
    var i = 0
    while (i < bytes.size) {
        val b0 = bytes[i].toInt() and 0xff
        val b1 = if (i + 1 < bytes.size) bytes[i + 1].toInt() and 0xff else 0
        val b2 = if (i + 2 < bytes.size) bytes[i + 2].toInt() and 0xff else 0
        val n = (b0 shl 16) or (b1 shl 8) or b2
        out.append(BRIDGE_BASE64_ALPHABET[(n shr 18) and 63])
        out.append(BRIDGE_BASE64_ALPHABET[(n shr 12) and 63])
        out.append(if (i + 1 < bytes.size) BRIDGE_BASE64_ALPHABET[(n shr 6) and 63] else '=')
        out.append(if (i + 2 < bytes.size) BRIDGE_BASE64_ALPHABET[n and 63] else '=')
        i += 3
    }
    return out.toString()
}

/** Standard Base64, padded or unpadded; null for anything else. */
fun decodeBridgeBase64(value: String): ByteArray? {
    var end = value.length
    var pad = 0
    while (pad < 2 && end > 0 && value[end - 1] == '=') {
        end--
        pad++
    }
    val rem = end % 4
    if (rem == 1) return null
    if (pad > 0 && (value.length % 4 != 0 || pad != 4 - rem)) return null
    val out = ByteArray(end / 4 * 3 + (if (rem == 0) 0 else rem - 1))
    var acc = 0
    var bits = 0
    var o = 0
    for (i in 0 until end) {
        val d = BRIDGE_BASE64_ALPHABET.indexOf(value[i])
        if (d < 0) return null
        acc = (acc shl 6) or d
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out[o++] = (acc shr bits).toByte()
            acc = acc and ((1 shl bits) - 1)
        }
    }
    return out
}`;
