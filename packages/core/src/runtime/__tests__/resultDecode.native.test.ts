// ---------------------------------------------------------------------------
// A native method result that fails to decode (or decodes but fails validate())
// never surfaces as a raw TypeError. Across NitroBridgeTransport:
//   Async -> rejects BridgeError VALIDATION_FAILED
//   Sync  -> throws  BridgeError VALIDATION_FAILED
// Both carry contractId, member, scope and the field path in details.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('react-native-nitro-modules', () => {
  const mockFn = () => jest.fn();
  const hostMock = { invoke: mockFn(), invokeSync: mockFn(), connectDispatcher: mockFn() };
  const streamsMock = {
    open: mockFn(),
    close: mockFn(),
    emitFromJs: mockFn(),
    endFromJs: mockFn(),
  };
  const stateMock = { read: mockFn(), observe: mockFn(), unobserve: mockFn(), write: mockFn() };
  return {
    NitroModules: {
      createHybridObject: jest.fn((name: string) => {
        if (name === 'BridgeHost') return hostMock;
        if (name === 'BridgeStreams') return streamsMock;
        if (name === 'BridgeState') return stateMock;
        throw new Error(`Unknown hybrid: ${name}`);
      }),
      _hostMock: hostMock,
      _streamsMock: streamsMock,
      _stateMock: stateMock,
    },
  };
});

import { defineContract, t } from '../../contract/contract';
import { Async, Sync } from '../../contract/markers';
import { isBridgeError } from '../../contract/protocol';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
function hostMock(): Mocks {
  return (jest.requireMock('react-native-nitro-modules') as { NitroModules: { _hostMock: Mocks } })
    .NitroModules._hostMock;
}

const Item = t.object({ id: t.int64(), blob: t.binary() });
const Items = t.object({ items: t.array(Item) });
const Ledger = defineContract('runtime.result-decode.test', {
  methods: {
    load: Async(t.void(), Items),
    loadSync: Sync(t.void(), Items),
    count: Async(t.void(), t.number()),
    countSync: Sync(t.void(), t.number()),
  },
});
const GLOBAL = { kind: 'global' } as const;

function connect() {
  hostMock().connectDispatcher.mockReturnValue({ epoch: 1, snapshot: [], nativeProvided: [] });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  return bk;
}

function syncError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

// A number where the schema says int64 (decimal string), nested in array -> object.
const UNDECODABLE = {
  items: [
    { id: '1', blob: 'AAEC' },
    { id: 7, blob: 'AAEC' },
  ],
};
// Decodes fine, but `count` must be a finite number.
const UNVALIDATED = 'not-a-number';

beforeEach(() => {
  for (const fn of Object.values(hostMock())) fn.mockReset();
});

describe('Async result', () => {
  it('rejects VALIDATION_FAILED with the field path when the result fails to decode', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true, value: UNDECODABLE });
    const error = await connect()
      .bridge(Ledger)
      .load()
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    expect(error).not.toBeInstanceOf(TypeError);
    expect(isBridgeError(error, 'VALIDATION_FAILED')).toBe(true);
    expect(error).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Ledger.id,
      member: 'load',
      scope: GLOBAL,
      details: { path: 'items[1].id' },
    });
    expect((error as { details: { cause: string } }).details.cause).toMatch(/int64 decode/);
  });

  it('rejects VALIDATION_FAILED with the field path when the result decodes but fails validate()', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true, value: UNVALIDATED });
    await expect(connect().bridge(Ledger).count()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Ledger.id,
      member: 'count',
      scope: GLOBAL,
      details: { path: '' },
    });
  });

  it('still resolves a valid result decoded (unchanged)', async () => {
    hostMock().invoke.mockResolvedValue({
      ok: true,
      value: { items: [{ id: '9', blob: 'AAEC' }] },
    });
    await expect(connect().bridge(Ledger).load()).resolves.toStrictEqual({
      items: [{ id: 9n, blob: new Uint8Array([0, 1, 2]) }],
    });
  });

  it('still rejects a failure envelope with its own code (unchanged)', async () => {
    hostMock().invoke.mockResolvedValue({ ok: false, code: 'PROVIDER_ERROR', message: 'boom' });
    await expect(connect().bridge(Ledger).load()).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
  });

  it('still rejects a missing value with INCOMPATIBLE_CONTRACT (unchanged)', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true });
    await expect(connect().bridge(Ledger).load()).rejects.toMatchObject({
      code: 'INCOMPATIBLE_CONTRACT',
    });
  });
});

describe('Sync result', () => {
  it('throws VALIDATION_FAILED with the field path when the result fails to decode', () => {
    hostMock().invokeSync.mockReturnValue({ ok: true, value: UNDECODABLE });
    const bk = connect();
    const error = syncError(() => bk.bridge(Ledger).loadSync());

    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Ledger.id,
      member: 'loadSync',
      scope: GLOBAL,
      details: { path: 'items[1].id' },
    });
  });

  it('throws VALIDATION_FAILED when the result decodes but fails validate()', () => {
    hostMock().invokeSync.mockReturnValue({ ok: true, value: UNVALIDATED });
    const bk = connect();
    expect(syncError(() => bk.bridge(Ledger).countSync())).toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Ledger.id,
      member: 'countSync',
      scope: GLOBAL,
      details: { path: '' },
    });
  });

  it('reports the binary field path when a binary slot fails to decode', () => {
    hostMock().invokeSync.mockReturnValue({ ok: true, value: { items: [{ id: '1', blob: 42 }] } });
    const bk = connect();
    expect(syncError(() => bk.bridge(Ledger).loadSync())).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { path: 'items[0].blob' },
    });
  });

  it('still returns a valid result decoded (unchanged)', () => {
    hostMock().invokeSync.mockReturnValue({ ok: true, value: 3 });
    expect(connect().bridge(Ledger).countSync()).toBe(3);
  });

  it('still throws a failure envelope with its own code (unchanged)', () => {
    hostMock().invokeSync.mockReturnValue({ ok: false, code: 'PROVIDER_ERROR', message: 'boom' });
    const bk = connect();
    expect(syncError(() => bk.bridge(Ledger).countSync())).toMatchObject({
      code: 'PROVIDER_ERROR',
    });
  });
});

describe('Base64 strictness at the result seam', () => {
  it('rejects a result whose binary field is not strict Base64 with VALIDATION_FAILED', async () => {
    hostMock().invoke.mockResolvedValue({
      ok: true,
      value: { items: [{ id: '1', blob: 'A Q==' }] },
    });
    await expect(connect().bridge(Ledger).load()).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      contractId: Ledger.id,
      member: 'load',
      details: { path: 'items[0].blob', cause: expect.stringMatching(/invalid base64 character/) },
    });
  });

  it('still accepts unpadded Base64 in a result', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true, value: { items: [{ id: '1', blob: 'AQ' }] } });
    await expect(connect().bridge(Ledger).load()).resolves.toStrictEqual({
      items: [{ id: 1n, blob: new Uint8Array([1]) }],
    });
  });
});
