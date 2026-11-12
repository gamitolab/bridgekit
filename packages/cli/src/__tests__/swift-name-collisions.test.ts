// B-30 (Swift): a generated type that shadows a Swift/Foundation/BridgeKit type,
// or two generated declarations with one name in the same output module, must
// fail generation with a clear message instead of emitting code that does not
// compile (or silently means something else). Output is never renamed.

import { findSwiftNameCollisions, formatSwiftNameCollisions } from '../emit/swift.js';
import type { RawContractToken } from '../load.js';

function token(
  id: string,
  members: Partial<RawContractToken['descriptor']>,
): RawContractToken {
  return {
    hash: `hash-${id}`,
    descriptor: {
      $type: 'com.bridgekit.contract',
      id,
      methods: {},
      streams: {},
      state: {},
      ...members,
    },
  };
}

const obj = (fields: Record<string, unknown>) => ({ kind: 'object', fields });
const str = { kind: 'string' };

describe('findSwiftNameCollisions', () => {
  it('reports a generated type that shadows a Swift type the file uses', () => {
    const contracts = [
      {
        token: token('app.status', {
          state: { error: { kind: 'state', value: obj({ code: str }), initial: { code: '' } } },
        }),
        className: 'AppStatus',
      },
    ];
    const found = findSwiftNameCollisions(contracts);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: 'shadows',
      typeName: 'Error',
      contractId: 'app.status',
      member: 'state.error',
    });
    const message = formatSwiftNameCollisions(found);
    expect(message).toContain("'Error'");
    expect(message).toContain("contract 'app.status'");
    expect(message).toContain("member 'state.error'");
    expect(message).toContain('rename');
  });

  it('reports Data and Result from state members, not from prefixed nested names', () => {
    const contracts = [
      {
        token: token('app.files', {
          methods: {
            load: { kind: 'query', params: obj({ data: obj({ id: str }) }), result: str },
            run: { kind: 'query', result: obj({ ok: { kind: 'boolean' } }) },
          },
          state: {
            data: { kind: 'state', value: obj({ id: str }), initial: { id: '' } },
            result: { kind: 'state', value: obj({ ok: str }), initial: { ok: '' } },
          },
        }),
        className: 'AppFiles',
      },
    ];
    const found = findSwiftNameCollisions(contracts);
    expect(found.map((c) => [c.typeName, c.member])).toEqual([
      ['Data', 'state.data'],
      ['Result', 'state.result'],
    ]);
  });

  it('reports two contracts declaring the same type name in one module', () => {
    const get = { kind: 'query', params: obj({ id: str }), result: str };
    const contracts = [
      { token: token('app.users', { methods: { get } }), className: 'AppUsers' },
      { token: token('app.orders', { methods: { get } }), className: 'AppOrders' },
    ];
    const found = findSwiftNameCollisions(contracts);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: 'duplicate',
      typeName: 'GetParams',
      contractId: 'app.orders',
      member: 'methods.get',
      otherContractId: 'app.users',
      otherMember: 'methods.get',
    });
    expect(formatSwiftNameCollisions(found)).toContain("'GetParams'");
  });

  it('reports a generated type that collides with another contract protocol name', () => {
    const contracts = [
      { token: token('app.session', { methods: {} }), className: 'Session' },
      {
        token: token('app.other', {
          state: { session: { kind: 'state', value: obj({ id: str }), initial: { id: '' } } },
        }),
        className: 'AppOther',
      },
    ];
    const found = findSwiftNameCollisions(contracts);
    expect(found.map((c) => c.typeName)).toEqual(['Session']);
  });

  it('returns nothing for contracts that generate distinct names', () => {
    const contracts = [
      {
        token: token('app.users', {
          methods: { getUser: { kind: 'query', params: obj({ id: str }), result: str } },
        }),
        className: 'AppUsers',
      },
      {
        token: token('app.orders', {
          methods: { getOrder: { kind: 'query', params: obj({ id: str }), result: str } },
        }),
        className: 'AppOrders',
      },
    ];
    expect(findSwiftNameCollisions(contracts)).toEqual([]);
    expect(formatSwiftNameCollisions([])).toBe('');
  });
});
