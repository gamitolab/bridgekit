// ---------------------------------------------------------------------------
// B-26: `t.optional(t.nullable(T))` object keys across NitroBridgeTransport.
//
// An explicit `null` must cross the bridge as `null` in both directions and an
// absent key must stay absent; neither may collapse into the other.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('react-native-nitro-modules', () => {
  const mockFn = () => jest.fn();
  const hostMock = {
    invoke: mockFn(),
    invokeSync: mockFn(),
    connectDispatcher: mockFn(),
  };
  const streamsMock = {
    open: mockFn(),
    close: mockFn(),
    emitFromJs: mockFn(),
    endFromJs: mockFn(),
  };
  const stateMock = {
    read: mockFn(),
    observe: mockFn(),
    unobserve: mockFn(),
    write: mockFn(),
  };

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

// Import AFTER mock
import { defineContract, t } from '../../contract/contract';
import { Async } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
type AnyMapLike = Record<string, unknown>;
function mocks(): { host: Mocks; state: Mocks } {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Mocks; _stateMock: Mocks };
  };
  return { host: mod.NitroModules._hostMock, state: mod.NitroModules._stateMock };
}

const Note = t.object({ id: t.string(), note: t.optional(t.nullable(t.string())) });
const NativeNotes = defineContract('runtime.optional-nullable.native.test', {
  methods: { save: Async(Note, Note) },
});
const JsNotes = defineContract('runtime.optional-nullable.js.test', {
  methods: { save: Async(Note, t.string()) },
});
const GLOBAL = { kind: 'global' } as const;

function connectNative() {
  const { host, state } = mocks();
  host.connectDispatcher.mockReturnValue({
    epoch: 1,
    snapshot: [],
    nativeProvided: [{ contractId: NativeNotes.id, scope: GLOBAL }],
  });
  state.write.mockReturnValue({ ok: true });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  const onInvoke = (host.connectDispatcher.mock.calls[0] as unknown[])[1] as (
    env: AnyMapLike,
  ) => Promise<AnyMapLike>;
  return { bk, host, onInvoke };
}

beforeEach(() => {
  const { host, state } = mocks();
  for (const fn of [...Object.values(host), ...Object.values(state)]) fn.mockReset();
});

describe('JS -> native Async call params', () => {
  it('sends an explicit null as null in the AnyMap payload', async () => {
    const { bk, host } = connectNative();
    host.invoke.mockImplementation(async () => ({ ok: true, value: { id: 'r' } }));
    await NativeNotes.getState(bk).save({ id: 'a', note: null });
    const payload = (host.invoke.mock.calls[0]?.[0] as AnyMapLike).payload as AnyMapLike;
    expect(payload).toStrictEqual({ id: 'a', note: null });
  });

  it('leaves an absent key out of the AnyMap payload', async () => {
    const { bk, host } = connectNative();
    host.invoke.mockImplementation(async () => ({ ok: true, value: { id: 'r' } }));
    await NativeNotes.getState(bk).save({ id: 'a' });
    const payload = (host.invoke.mock.calls[0]?.[0] as AnyMapLike).payload as AnyMapLike;
    expect(payload).toStrictEqual({ id: 'a' });
    expect('note' in payload).toBe(false);
  });
});

describe('native -> JS Async result', () => {
  it('resolves an explicit null in the native result as null', async () => {
    const { bk, host } = connectNative();
    host.invoke.mockImplementation(async () => ({ ok: true, value: { id: 'r', note: null } }));
    const result = (await NativeNotes.getState(bk).save({ id: 'a' })) as AnyMapLike;
    expect(result).toStrictEqual({ id: 'r', note: null });
    expect('note' in result).toBe(true);
  });

  it('resolves an absent key in the native result as absent', async () => {
    const { bk, host } = connectNative();
    host.invoke.mockImplementation(async () => ({ ok: true, value: { id: 'r' } }));
    const result = (await NativeNotes.getState(bk).save({ id: 'a' })) as AnyMapLike;
    expect(result).toStrictEqual({ id: 'r' });
    expect('note' in result).toBe(false);
  });
});

describe('native -> JS provider params', () => {
  function provideAndCall(payload: AnyMapLike) {
    const { bk, onInvoke } = connectNative();
    const received: unknown[] = [];
    bk.provide(JsNotes as unknown as import('../../contract/contract').BridgeContract<unknown>, {
      save: async (p: unknown) => {
        received.push(p);
        return 'ok';
      },
    });
    const res = onInvoke({
      op: 'invoke',
      contractId: JsNotes.id,
      member: 'save',
      scope: GLOBAL,
      payload,
      correlationId: 'c1',
      epoch: 1,
    });
    return { res, received };
  }

  it('hands the JS provider an explicit null as null', async () => {
    const { res, received } = provideAndCall({ id: 'a', note: null });
    expect(await res).toStrictEqual({ ok: true, value: 'ok' });
    expect(received).toHaveLength(1);
    expect(received[0]).toStrictEqual({ id: 'a', note: null });
    expect('note' in (received[0] as AnyMapLike)).toBe(true);
  });

  it('hands the JS provider an absent key as absent', async () => {
    const { res, received } = provideAndCall({ id: 'a' });
    expect(await res).toStrictEqual({ ok: true, value: 'ok' });
    expect(received[0]).toStrictEqual({ id: 'a' });
    expect('note' in (received[0] as AnyMapLike)).toBe(false);
  });
});
