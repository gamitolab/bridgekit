// emit/swift-names.ts — B-30 (Swift side): detect generated Swift names that
// would not compile, or would silently mean something else, in a host module.
//
// Generated type names come from member and field names (`state.error` with an
// object value declares `struct Error`). Renaming them in the generator would
// break hosts on regenerate, so collisions are detected and generation fails
// with a message that says what to rename. The CLI entry calls
// findSwiftNameCollisions over every contract written to one output module and
// exits non-zero when it returns anything.

import type { RawContractToken } from '../load.js';
import { swiftDeclaredNames } from './swift.js';

/**
 * Names a generated type must not take: types generated code refers to
 * unqualified (Swift standard library, Foundation, concurrency) and BridgeKit
 * runtime types. A generated `struct Error` makes every `AsyncThrowingStream<_,
 * Error>` in the file mean the generated type.
 */
const RESERVED_SWIFT_NAMES: ReadonlySet<string> = new Set([
  // Swift standard library
  'Any',
  'AnyObject',
  'Array',
  'AsyncStream',
  'AsyncThrowingStream',
  'Bool',
  'Character',
  'Codable',
  'Decodable',
  'Dictionary',
  'Double',
  'Encodable',
  'Equatable',
  'Error',
  'Float',
  'Hashable',
  'Int',
  'Int64',
  'Never',
  'Optional',
  'Result',
  'Sendable',
  'Set',
  'String',
  'Task',
  'Void',
  'MainActor',
  'CheckedContinuation',
  // Foundation
  'Data',
  'Date',
  'Decimal',
  'NSNull',
  'NSNumber',
  'NSDictionary',
  'NSArray',
  'NSString',
  'URL',
  'UUID',
  'FileHandle',
  'Thread',
  // BridgeKit runtime
  'BridgeContractDefinition',
  'BridgeDispatch',
  'BridgeKitDecodeError',
  'BridgeKitError',
  'BridgeKitRuntime',
  'BridgeState',
  'BridgeStateSource',
  'BridgeValue',
  'Binding',
  'CloseReason',
  'InboundContractAdapter',
  'OutboundCaller',
  'Scope',
]);

export interface SwiftNameCollision {
  /** `shadows`: hides a Swift/Foundation/BridgeKit type. `duplicate`: declared twice in the module. */
  kind: 'shadows' | 'duplicate';
  typeName: string;
  contractId: string;
  /** Member the type was generated for (`state.error`), or `contract` for protocol/definition names. */
  member: string;
  otherContractId?: string;
  otherMember?: string;
}

/**
 * Check every contract that is generated into one Swift module. Returns an
 * empty array when the output compiles name-wise. Order is deterministic:
 * contracts in input order, then declaration order.
 */
export function findSwiftNameCollisions(
  contracts: ReadonlyArray<{ token: RawContractToken; className?: string }>,
): SwiftNameCollision[] {
  const collisions: SwiftNameCollision[] = [];
  const seen = new Map<string, { contractId: string; member: string }>();

  const claim = (name: string, contractId: string, member: string): void => {
    if (RESERVED_SWIFT_NAMES.has(name)) {
      collisions.push({ kind: 'shadows', typeName: name, contractId, member });
      return;
    }
    const prior = seen.get(name);
    if (prior) {
      collisions.push({
        kind: 'duplicate',
        typeName: name,
        contractId,
        member,
        otherContractId: prior.contractId,
        otherMember: prior.member,
      });
      return;
    }
    seen.set(name, { contractId, member });
  };

  const declared = contracts.map(({ token, className }) => swiftDeclaredNames(token, className));
  // Contract-level names first, so a value type that collides with another
  // contract's protocol is reported against the value type.
  for (const names of declared) {
    for (const name of names.contractTypes) claim(name, names.contractId, 'contract');
  }
  for (const names of declared) {
    for (const type of names.types) claim(type.name, names.contractId, type.member);
  }
  return collisions;
}

/** Human-readable error text for the CLI; empty string when there is nothing to report. */
export function formatSwiftNameCollisions(collisions: readonly SwiftNameCollision[]): string {
  if (collisions.length === 0) return '';
  const lines = collisions.map((c) => {
    const where = `contract '${c.contractId}', member '${c.member}'`;
    if (c.kind === 'shadows') {
      return (
        `- ${where}: generated Swift type '${c.typeName}' shadows the Swift/Foundation/BridgeKit ` +
        `type '${c.typeName}' that generated code uses. Rename that member (or the object field) ` +
        `so its type gets another name, for example '${c.typeName}Info'.`
      );
    }
    return (
      `- ${where}: generated Swift type '${c.typeName}' is also declared by contract ` +
      `'${c.otherContractId}', member '${c.otherMember}', in the same output module. ` +
      `Rename one of the members (for example 'getUser' instead of 'get'), or generate the ` +
      `contracts into separate modules.`
    );
  });
  return [
    `Swift name collisions (${collisions.length}); the generated code would not compile or would ` +
      'change meaning, so nothing was renamed:',
    ...lines,
  ].join('\n');
}
