// emit/swift-types.ts — Swift type emitter.
// Kept < 500 LOC per D9 split rule.

import { prepareStateInitial } from './state-initial.js';
import {
  type ArrayNode,
  type EnumNode,
  hashMember,
  type LiteralsNode,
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

// ---- Swift reserved keywords requiring backtick escaping --------------------

export const SWIFT_HARD_KEYWORDS = new Set([
  'Any',
  'as',
  'associatedtype',
  'break',
  'case',
  'catch',
  'class',
  'continue',
  'default',
  'defer',
  'deinit',
  'do',
  'else',
  'enum',
  'extension',
  'fallthrough',
  'false',
  'fileprivate',
  'for',
  'func',
  'guard',
  'if',
  'import',
  'in',
  'init',
  'inout',
  'internal',
  'is',
  'let',
  'nil',
  'open',
  'operator',
  'precedencegroup',
  'private',
  'protocol',
  'public',
  'repeat',
  'rethrows',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'subscript',
  'super',
  'switch',
  'throw',
  'throws',
  'true',
  'try',
  'typealias',
  'Type',
  'var',
  'where',
  'while',
]);

export function escapeSwiftIdentifier(name: string): string {
  return SWIFT_HARD_KEYWORDS.has(name) ? `\`${name}\`` : name;
}

export function swiftMemberAccess(name: string): string {
  return `.${escapeSwiftIdentifier(name)}`;
}

export function swiftStringLiteral(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    switch (char) {
      case '"':
        out += '\\"';
        break;
      case '\\':
        out += '\\\\';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\0':
        out += '\\u{0}';
        break;
      default:
        if (code < 0x20 || code === 0x7f) {
          out += `\\u{${code.toString(16).toUpperCase()}}`;
        } else {
          out += char;
        }
    }
  }
  return `${out}"`;
}

// ---- Enum constant: convert string literal to a valid Swift enum case name --

function toSwiftEnumCase(value: string): string {
  // camelCase from the value string (same rules as Kotlin toEnumConstant but lowercase)
  return value
    .replace(/[-.\s_]+(.)/g, (_, c: string) => (c as string).toUpperCase())
    .replace(/^[A-Z]/, (c) => c.toLowerCase());
}

function validateLiteralsCollisions(values: string[], contextName: string): void {
  const seen = new Map<string, string>();
  for (const v of values) {
    const caseName = toSwiftEnumCase(v);
    if (seen.has(caseName)) {
      throw new Error(
        `Literal collision in ${contextName}: values '${seen.get(caseName)}' and '${v}' ` +
          `both mangle to '${caseName}'. Rename one of them.`,
      );
    }
    seen.set(caseName, v);
  }
}

interface TypeResult {
  typeName: string;
  declarations: string[];
  nullable: boolean;
  /**
   * Whether the Swift type is Equatable. Generated value types conform to
   * Equatable (synthesised `==`) only when every member is Equatable, so a
   * `BridgeState` holding one conflates equal assignments like a Kotlin data
   * class in a `MutableStateFlow`. `t.json()` maps to `Any?`, which has no
   * correct `==`: types containing it, transitively, stay non-Equatable and a
   * `BridgeState` holding them publishes every assignment. No `==` is ever
   * hand-written.
   */
  equatable: boolean;
  /**
   * False when the Swift type holds a raw `Any?` (`t.json()`, possibly inside an
   * array, dictionary or optional). A generated type storing such a member is
   * declared `@unchecked Sendable`: JSON values reach it decoded from the bridge
   * (strings, numbers, arrays, dictionaries, NSNull), which are not mutated
   * after decoding, and plain `Sendable` is an error in Swift 6 (B-32). Generated
   * types themselves are always Sendable, so the flag does not propagate past them.
   */
  sendable?: boolean;
}

/**
 * Join a type declaration. A `@unchecked Sendable` type is also `nonisolated` in
 * Swift 6: with a MainActor default isolation, an unchecked-Sendable type would
 * otherwise be inferred MainActor-isolated and unusable from the nonisolated
 * generated adapters. Swift 5 keeps the plain declaration.
 */
function typeDecl(lines: string[]): string {
  const decl = lines.join('\n');
  if (!lines[0]?.includes('@unchecked Sendable')) return decl;
  return ['#if swift(>=6.0)', `nonisolated ${decl}`, '#else', decl, '#endif'].join('\n');
}

/** Access level applied to generated declarations (G-08). */
export type SwiftAccessLevel = 'internal' | 'public' | 'package';

interface FieldSpec {
  name: string;
  typeName: string;
  nullable: boolean;
}

function conformances(equatable: boolean, sendable = true): string {
  if (!sendable) return '@unchecked Sendable';
  return equatable ? 'Sendable, Equatable' : 'Sendable';
}

export class SwiftTypeEmitter {
  private readonly className: string;
  private readonly declarations: Map<string, string> = new Map();
  private readonly nameOrigins: Map<string, SchemaNode> = new Map();
  /** Contract member (e.g. "methods.get") each declaration was first emitted for. */
  private readonly declMember: Map<string, string> = new Map();
  private currentMember = '';
  /** Equatability of each emitted declaration, for repeated references to it. */
  private readonly equatableDecls: Map<string, boolean> = new Map();

  /** `public ` / `package ` / `` (internal): prefix for every generated declaration. */
  private readonly access: string;

  constructor(className: string, accessLevel: SwiftAccessLevel = 'internal') {
    this.className = className;
    this.access = accessLevel === 'internal' ? '' : `${accessLevel} `;
  }

  /**
   * Return the final declaration name for `node` at `candidateName`.
   * Same shape → same name. Different shape → append 4-char structural-hash suffix.
   */
  /**
   * A struct declaration. Non-internal structs also get an explicit memberwise
   * init with the same labels, order and nil defaults, because Swift's
   * synthesised memberwise init is internal and hosts must be able to build them.
   */
  private structDecl(name: string, conformance: string, fields: FieldSpec[]): string {
    const lines = [`${this.access}struct ${name}: ${conformance} {`];
    for (const f of fields) {
      lines.push(`    ${this.access}var ${f.name}: ${f.typeName}${f.nullable ? ' = nil' : ''}`);
    }
    if (this.access !== '') {
      // nonisolated in Swift 6 only: under a MainActor default isolation an
      // explicit init would be MainActor-isolated (the synthesised one is not),
      // and older Swift 5 compilers reject nonisolated outside actors.
      const params = fields.map((f) => `${f.name}: ${f.typeName}${f.nullable ? ' = nil' : ''}`);
      const body = fields.map((f) => `        self.${f.name} = ${f.name}`);
      const signature = `${this.access}init(${params.join(', ')}) {`;
      lines.push('#if swift(>=6.0)', `    nonisolated ${signature}`, ...body, '    }');
      lines.push('#else', `    ${signature}`, ...body, '    }', '#endif');
    }
    lines.push('}');
    return typeDecl(lines);
  }

  /** Set the contract member whose schema is emitted next (for diagnostics). */
  setMember(member: string): void {
    this.currentMember = member;
  }

  /**
   * Every top-level type this emitter declares (structs and enums, including
   * union variant structs), with the contract member it came from.
   */
  getDeclaredTypes(): Array<{ name: string; member: string }> {
    const out: Array<{ name: string; member: string }> = [];
    for (const [key, decl] of this.declarations) {
      const member = this.declMember.get(key) ?? '';
      for (const m of decl.matchAll(
        /^(?:nonisolated )?(?:public |package )?(?:struct|enum) ([A-Za-z_][A-Za-z0-9_]*)/gm,
      )) {
        if (!out.some((t) => t.name === m[1])) out.push({ name: m[1] as string, member });
      }
    }
    return out;
  }

  private allocateName(candidateName: string, node: SchemaNode): string {
    const allocated = this.allocateNameInner(candidateName, node);
    if (!this.declMember.has(allocated)) this.declMember.set(allocated, this.currentMember);
    return allocated;
  }

  private allocateNameInner(candidateName: string, node: SchemaNode): string {
    const prior = this.nameOrigins.get(candidateName);
    if (prior === undefined) {
      this.nameOrigins.set(candidateName, node);
      return candidateName;
    }
    if (hashMember(prior) === hashMember(node)) {
      return candidateName;
    }
    const suffix = hashMember(node).slice(0, 4);
    const suffixed = `${candidateName}_${suffix}`;
    if (!this.nameOrigins.has(suffixed)) {
      this.nameOrigins.set(suffixed, node);
    }
    return suffixed;
  }

  emit(node: SchemaNode, contextName: string, nullable = false): TypeResult {
    switch (node.kind) {
      case 'string':
        return {
          typeName: nullable ? 'String?' : 'String',
          declarations: [],
          nullable,
          equatable: true,
        };
      case 'number':
        return {
          typeName: nullable ? 'Double?' : 'Double',
          declarations: [],
          nullable,
          equatable: true,
        };
      case 'boolean':
        return {
          typeName: nullable ? 'Bool?' : 'Bool',
          declarations: [],
          nullable,
          equatable: true,
        };
      case 'void':
        return { typeName: 'Void', declarations: [], nullable: false, equatable: false };
      case 'json':
        return {
          typeName: 'Any?',
          declarations: [],
          nullable: true,
          equatable: false,
          sendable: false,
        };

      case 'optional': {
        const inner = this.emit((node as OptionalNode).inner, contextName, true);
        return {
          typeName: inner.typeName.endsWith('?') ? inner.typeName : `${inner.typeName}?`,
          declarations: inner.declarations,
          nullable: true,
          equatable: inner.equatable,
          sendable: inner.sendable,
        };
      }

      case 'nullable': {
        const inner = this.emit((node as NullableNode).inner, contextName, true);
        return {
          typeName: inner.typeName.endsWith('?') ? inner.typeName : `${inner.typeName}?`,
          declarations: inner.declarations,
          nullable: true,
          equatable: inner.equatable,
          sendable: inner.sendable,
        };
      }

      case 'array': {
        const item = this.emit((node as ArrayNode).item, `${contextName}Item`);
        return {
          typeName: `[${item.typeName}]`,
          declarations: item.declarations,
          nullable,
          equatable: item.equatable,
          sendable: item.sendable,
        };
      }

      case 'record': {
        const value = this.emit((node as RecordNode).value, `${contextName}Value`);
        return {
          typeName: `[String: ${value.typeName}]`,
          declarations: value.declarations,
          nullable,
          equatable: value.equatable,
          sendable: value.sendable,
        };
      }

      case 'int64':
        return {
          typeName: nullable ? 'Int64?' : 'Int64',
          declarations: [],
          nullable,
          equatable: true,
        };

      case 'date':
        return {
          typeName: nullable ? 'Date?' : 'Date',
          declarations: [],
          nullable,
          equatable: true,
        };

      case 'binary':
        return {
          typeName: nullable ? 'Data?' : 'Data',
          declarations: [],
          nullable,
          equatable: true,
        };

      case 'literals':
        return this.emitLiteralsNode(node as LiteralsNode, contextName, nullable);

      case 'enum':
        return this.emitEnumNode(node as EnumNode, contextName, nullable);

      case 'object':
        return this.emitObjectNode(node as ObjectNode, contextName, nullable);

      case 'union':
        return this.emitUnionNode(node as UnionNode, contextName, nullable);

      case 'tuple':
        return this.emitTupleNode(node as TupleNode, contextName, nullable);

      case 'oneOf':
        return this.emitOneOfNode(node as OneOfNode, contextName, nullable);

      default:
        return {
          typeName: 'Any?',
          declarations: [],
          nullable: true,
          equatable: false,
          sendable: false,
        };
    }
  }

  private emitLiteralsNode(lits: LiteralsNode, contextName: string, nullable: boolean): TypeResult {
    const enumName = this.allocateName(toPascalCase(contextName), lits);
    validateLiteralsCollisions(lits.values, `${this.className}.${contextName}`);
    if (!this.declarations.has(enumName)) {
      const cases = lits.values
        .map(
          (v) => `    case ${escapeSwiftIdentifier(toSwiftEnumCase(v))} = ${swiftStringLiteral(v)}`,
        )
        .join('\n');
      this.declarations.set(
        enumName,
        [`${this.access}enum ${enumName}: String, Sendable, Equatable {`, cases, `}`].join('\n'),
      );
    }
    return {
      typeName: nullable ? `${enumName}?` : enumName,
      declarations: [],
      nullable,
      equatable: true,
    };
  }

  private emitEnumNode(enumNode: EnumNode, contextName: string, nullable: boolean): TypeResult {
    const enumName = this.allocateName(toPascalCase(contextName), enumNode);
    if (!this.declarations.has(enumName)) {
      const cases = enumNode.members
        .map((m) => `    case ${escapeSwiftIdentifier(m.name)} = ${m.value}`)
        .join('\n');
      this.declarations.set(
        enumName,
        [`${this.access}enum ${enumName}: Int, Sendable, Equatable {`, cases, `}`].join('\n'),
      );
    }
    return {
      typeName: nullable ? `${enumName}?` : enumName,
      declarations: [],
      nullable,
      equatable: true,
    };
  }

  private emitObjectNode(obj: ObjectNode, contextName: string, nullable: boolean): TypeResult {
    const structName = this.allocateName(toPascalCase(contextName), obj);
    if (!this.declarations.has(structName)) {
      const fields: FieldSpec[] = [];
      let equatable = true;
      let sendable = true;
      for (const [fieldName, fieldSchema] of Object.entries(obj.fields)) {
        const fieldType = this.emit(fieldSchema, structName + toPascalCase(fieldName));
        equatable &&= fieldType.equatable;
        sendable &&= fieldType.sendable !== false;
        fields.push({
          name: escapeSwiftIdentifier(fieldName),
          typeName: fieldType.typeName,
          nullable: fieldType.nullable,
        });
      }
      this.equatableDecls.set(structName, equatable);
      this.declarations.set(
        structName,
        this.structDecl(structName, conformances(equatable, sendable), fields),
      );
    }
    return {
      typeName: nullable ? `${structName}?` : structName,
      declarations: [],
      nullable,
      equatable: this.equatableDecls.get(structName) ?? false,
    };
  }

  private emitUnionNode(union: UnionNode, contextName: string, nullable: boolean): TypeResult {
    const enumName = this.allocateName(toPascalCase(contextName), union);
    if (!this.declarations.has(enumName)) {
      const cases: string[] = [];
      const structs: string[] = [];

      let enumEquatable = true;
      for (const [variantName, variantSchema] of Object.entries(union.variants)) {
        const variantTypeName = `${enumName}${toPascalCase(variantName)}`;
        // Emit the associated value struct
        const fields: FieldSpec[] = [];
        let variantEquatable = true;
        let variantSendable = true;
        for (const [fieldName, fieldSchema] of Object.entries(variantSchema.fields)) {
          const fieldType = this.emit(fieldSchema, variantTypeName + toPascalCase(fieldName));
          variantEquatable &&= fieldType.equatable;
          variantSendable &&= fieldType.sendable !== false;
          fields.push({
            name: escapeSwiftIdentifier(fieldName),
            typeName: fieldType.typeName,
            nullable: fieldType.nullable,
          });
        }
        if (fields.length > 0) {
          enumEquatable &&= variantEquatable;
          structs.push(
            this.structDecl(
              variantTypeName,
              conformances(variantEquatable, variantSendable),
              fields,
            ),
          );
          cases.push(`    case ${escapeSwiftIdentifier(variantName)}(${variantTypeName})`);
        } else {
          cases.push(`    case ${escapeSwiftIdentifier(variantName)}`);
        }
      }

      this.equatableDecls.set(enumName, enumEquatable);
      this.declarations.set(
        enumName,
        [
          `${this.access}enum ${enumName}: ${conformances(enumEquatable)} {`,
          ...cases,
          `}`,
          ...structs,
        ].join('\n'),
      );
    }
    return {
      typeName: nullable ? `${enumName}?` : enumName,
      declarations: [],
      nullable,
      equatable: this.equatableDecls.get(enumName) ?? false,
    };
  }

  private emitTupleNode(tupleNode: TupleNode, contextName: string, nullable: boolean): TypeResult {
    const structName = this.allocateName(toPascalCase(contextName), tupleNode);
    if (!this.declarations.has(structName)) {
      const fields: FieldSpec[] = [];
      let equatable = true;
      let sendable = true;
      for (let i = 0; i < tupleNode.items.length; i++) {
        const itemType = this.emit(tupleNode.items[i], `${structName}V${i}`);
        equatable &&= itemType.equatable;
        sendable &&= itemType.sendable !== false;
        // Tuple slots never default to nil: the wire always carries every slot.
        fields.push({ name: `v${i}`, typeName: itemType.typeName, nullable: false });
      }
      this.equatableDecls.set(structName, equatable);
      this.declarations.set(
        structName,
        this.structDecl(structName, conformances(equatable, sendable), fields),
      );
    }
    return {
      typeName: nullable ? `${structName}?` : structName,
      declarations: [],
      nullable,
      equatable: this.equatableDecls.get(structName) ?? false,
    };
  }

  private emitOneOfNode(oneOfNode: OneOfNode, contextName: string, nullable: boolean): TypeResult {
    const enumName = this.allocateName(toPascalCase(contextName), oneOfNode);
    if (!this.declarations.has(enumName)) {
      const cases: string[] = [];
      let equatable = true;
      let sendable = true;
      for (let i = 0; i < oneOfNode.options.length; i++) {
        const optType = this.emit(oneOfNode.options[i], `${enumName}Opt${i}`);
        equatable &&= optType.equatable;
        sendable &&= optType.sendable !== false;
        cases.push(`    case opt${i}(${optType.typeName})`);
      }
      this.equatableDecls.set(enumName, equatable);
      this.declarations.set(
        enumName,
        typeDecl([
          `${this.access}enum ${enumName}: ${conformances(equatable, sendable)} {`,
          ...cases,
          `}`,
        ]),
      );
    }
    return {
      typeName: nullable ? `${enumName}?` : enumName,
      declarations: [],
      nullable,
      equatable: this.equatableDecls.get(enumName) ?? false,
    };
  }

  getDeclarations(): string[] {
    return Array.from(this.declarations.values());
  }
}

// ---- state initial values → Swift wire literals -----------------------------

function swiftLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'nil';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Object.is(value, -0) ? '-0.0' : String(value);
  if (typeof value === 'string') return swiftStringLiteral(value);
  if (Array.isArray(value)) return `[${value.map(swiftLiteral).join(', ')}]`;
  if (typeof value === 'object') {
    if (Object.keys(value).length === 0) return '[:]';
    return `[${Object.entries(value)
      .map(([key, item]) => `${swiftStringLiteral(key)}: ${swiftLiteral(item)}`)
      .join(', ')}]`;
  }
  return 'nil';
}

function swiftLiteralForEncoded(value: unknown, schema: SchemaNode): string {
  if (value === null || value === undefined) return 'nil';
  if (schema.kind === 'optional' || schema.kind === 'nullable') {
    return swiftLiteralForEncoded(value, (schema as OptionalNode | NullableNode).inner);
  }
  if (schema.kind === 'date') return `Int64(${String(value)})`;
  if (schema.kind === 'array') {
    if (!Array.isArray(value) || value.length === 0) return '[]';
    return `[${value
      .map((item) => swiftLiteralForEncoded(item, (schema as ArrayNode).item))
      .join(', ')}]`;
  }
  if (schema.kind === 'tuple') {
    if (!Array.isArray(value) || value.length === 0) return '[]';
    const tuple = schema as TupleNode;
    return `[${value
      .map((item, index) =>
        tuple.items[index] ? swiftLiteralForEncoded(item, tuple.items[index]) : swiftLiteral(item),
      )
      .join(', ')}]`;
  }
  if (schema.kind === 'record') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '[:]';
    return `[${entries
      .map(
        ([key, item]) =>
          `${swiftStringLiteral(key)}: ${swiftLiteralForEncoded(item, (schema as RecordNode).value)}`,
      )
      .join(', ')}]`;
  }
  if (schema.kind === 'object' || schema.kind === 'union') {
    const objectValue = value as Record<string, unknown>;
    const entries = Object.entries(objectValue);
    if (entries.length === 0) return '[:]';
    let fields: Record<string, SchemaNode>;
    if (schema.kind === 'object') {
      fields = (schema as ObjectNode).fields;
    } else {
      const union = schema as UnionNode;
      const variant = union.variants[String(objectValue[union.discriminant])];
      fields = variant?.fields ?? {};
    }
    return `[${entries
      .map(([key, item]) => {
        const field = fields[key];
        const literal = field ? swiftLiteralForEncoded(item, field) : swiftLiteral(item);
        return `${swiftStringLiteral(key)}: ${literal}`;
      })
      .join(', ')}]`;
  }
  if (schema.kind === 'oneOf') {
    const envelope = value as Record<string, unknown>;
    const oneOf = schema as OneOfNode;
    const optionIndex = oneOf.tags?.indexOf(String(envelope['@t'])) ?? -1;
    const option = oneOf.options[optionIndex];
    const inner = option
      ? swiftLiteralForEncoded(envelope['@v'], option)
      : swiftLiteral(envelope['@v']);
    return `[${swiftStringLiteral('@t')}: ${swiftLiteral(envelope['@t'])}, ${swiftStringLiteral('@v')}: ${inner}]`;
  }
  return swiftLiteral(value);
}

export function swiftLiteralForSchema(
  value: unknown,
  schema: SchemaNode,
  path = 'state initial',
): string {
  return swiftLiteralForEncoded(prepareStateInitial(value, schema, path).encoded, schema);
}
