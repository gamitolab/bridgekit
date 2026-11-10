// ---------------------------------------------------------------------------
// NitroBridgeTransport — 64-bit envelope numbers from native (B-01, JS half).
//
// Android Router.kt holds epoch/seq as Kotlin Long and iOS Router.swift as
// Int64. Nitro maps a 64-bit integer to a JS BigInt, so hosts already in the
// stores may hand JS `epoch` / `seq` as bigint. Newer hosts emit plain numbers.
// The transport must normalise both to JS numbers at the boundary so the
// dispatcher and the outbound envelopes keep working with numbers only.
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
import type { CallEnvelope } from '../../contract/protocol';
import { BridgeKitJs } from '../bridgekit';
import { toEnvelopeNumber } from '../envelopeNumbers';
import { NitroBridgeTransport } from '../nitroTransport';
import type { JsDispatcher } from '../transport';

type NitroMockModule = {
  NitroModules: {
    _hostMock: Record<string, jest.Mock>;
    _streamsMock: Record<string, jest.Mock>;
    _stateMock: Record<string, jest.Mock>;
  };
};

function getMocks() {
  const mod = jest.requireMock('react-native-nitro-modules') as NitroMockModule;
  return {
    host: mod.NitroModules._hostMock,
    streams: mod.NitroModules._streamsMock,
    state: mod.NitroModules._stateMock,
  };
}

const baseEnv: CallEnvelope = {
  op: 'invoke',
  contractId: 'test.contract',
  member: 'doThing',
  scope: { kind: 'global' },
  correlationId: 'cid-1',
  epoch: 0,
};

function makeDispatcher(): jest.Mocked<JsDispatcher> {
  return {
    onInvoke: jest.fn<JsDispatcher['onInvoke']>().mockResolvedValue({ ok: true, value: null }),
    onStreamOpen: jest.fn(),
    onStreamClose: jest.fn(),
    onStateWrite: jest.fn(),
  } as jest.Mocked<JsDispatcher>;
}

/** connectDispatcher args: (config, onInvoke, onStreamOpen, onStreamClose, onStateWrite). */
function capturedCallbacks() {
  const call = getMocks().host.connectDispatcher.mock.calls[0] as unknown[];
  return {
    onInvoke: call[1] as (map: Record<string, unknown>) => Promise<unknown>,
    onStreamOpen: call[2] as (map: Record<string, unknown>) => void,
    onStateWrite: call[4] as (map: Record<string, unknown>) => void,
  };
}

const BEYOND_SAFE = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1);

beforeEach(() => {
  const { host, streams, state } = getMocks();
  for (const fn of Object.values(host)) fn.mockReset();
  for (const fn of Object.values(streams)) fn.mockReset();
  for (const fn of Object.values(state)) fn.mockReset();
});

// ---- toEnvelopeNumber -------------------------------------------------------

describe('toEnvelopeNumber', () => {
  it('passes finite numbers through unchanged', () => {
    expect(toEnvelopeNumber(0)).toBe(0);
    expect(toEnvelopeNumber(7)).toBe(7);
    expect(toEnvelopeNumber(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('converts a bigint within the safe integer range to a number', () => {
    expect(toEnvelopeNumber(BigInt(7))).toBe(7);
    expect(toEnvelopeNumber(BigInt(0))).toBe(0);
    expect(toEnvelopeNumber(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects out-of-range bigints, non-finite numbers and non-numeric values', () => {
    expect(toEnvelopeNumber(BEYOND_SAFE)).toBeUndefined();
    expect(toEnvelopeNumber(-BEYOND_SAFE)).toBeUndefined();
    expect(toEnvelopeNumber(Number.NaN)).toBeUndefined();
    expect(toEnvelopeNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(toEnvelopeNumber('7')).toBeUndefined();
    expect(toEnvelopeNumber(null)).toBeUndefined();
    expect(toEnvelopeNumber(undefined)).toBeUndefined();
  });
});

// ---- connect ----------------------------------------------------------------

describe('connect with a 64-bit epoch from native', () => {
  it('(a) returns the real epoch when native emits it as bigint', () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: BigInt(7), snapshot: [] });

    const result = new NitroBridgeTransport().connect(makeDispatcher());

    expect(result.epoch).toBe(7);
  });

  it('(a) keeps the number path unchanged', () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: 7, snapshot: [] });

    expect(new NitroBridgeTransport().connect(makeDispatcher()).epoch).toBe(7);
  });

  it('(b) tags outbound envelopes with the bigint epoch as a JS number', async () => {
    const { host, state } = getMocks();
    host.connectDispatcher.mockReturnValue({ epoch: BigInt(7), snapshot: [] });
    host.invoke.mockResolvedValue({ ok: true, value: null });
    state.write.mockReturnValue({ ok: true });

    const transport = new NitroBridgeTransport();
    transport.connect(makeDispatcher());
    await transport.invoke(baseEnv);
    transport.announceProvided('test.contract', { kind: 'global' });

    const invoked = host.invoke.mock.calls[0]?.[0] as Record<string, unknown>;
    const written = state.write.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(invoked.epoch).toBe(7);
    expect(typeof invoked.epoch).toBe('number');
    expect(written.epoch).toBe(7);
    expect(typeof written.epoch).toBe('number');
  });

  it('(d) falls back to the 0 sentinel for an out-of-range or non-numeric epoch', () => {
    const { host } = getMocks();
    const transport = new NitroBridgeTransport();

    host.connectDispatcher.mockReturnValueOnce({ epoch: BEYOND_SAFE, snapshot: [] });
    expect(transport.connect(makeDispatcher()).epoch).toBe(0);

    host.connectDispatcher.mockReturnValueOnce({ epoch: 'not-a-number', snapshot: [] });
    expect(transport.connect(makeDispatcher()).epoch).toBe(0);

    host.connectDispatcher.mockReturnValueOnce({ snapshot: [] });
    expect(transport.connect(makeDispatcher()).epoch).toBe(0);
  });
});

// ---- inbound envelopes (mapToEnvelope) --------------------------------------

describe('inbound envelopes with 64-bit epoch / seq', () => {
  const inbound = {
    op: 'invoke',
    contractId: 'test.contract',
    member: 'doThing',
    scope: { kind: 'global' },
    correlationId: 'cid-9',
  };

  it('normalises bigint epoch on native→JS invoke envelopes', async () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: BigInt(3), snapshot: [] });
    const dispatcher = makeDispatcher();
    new NitroBridgeTransport().connect(dispatcher);

    await capturedCallbacks().onInvoke({ ...inbound, epoch: BigInt(3) });

    const env = dispatcher.onInvoke.mock.calls[0]?.[0] as CallEnvelope;
    expect(env.epoch).toBe(3);
  });

  it('normalises bigint epoch on stream-open envelopes', () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: BigInt(3), snapshot: [] });
    const dispatcher = makeDispatcher();
    new NitroBridgeTransport().connect(dispatcher);

    capturedCallbacks().onStreamOpen({
      ...inbound,
      op: 'openStream',
      epoch: BigInt(3),
      streamId: 's1',
    });

    const env = dispatcher.onStreamOpen.mock.calls[0]?.[0] as CallEnvelope;
    expect(env.epoch).toBe(3);
  });

  it('normalises bigint epoch and seq on state-write envelopes', () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: BigInt(3), snapshot: [] });
    const dispatcher = makeDispatcher();
    new NitroBridgeTransport().connect(dispatcher);

    capturedCallbacks().onStateWrite({
      ...inbound,
      op: 'provide',
      epoch: BigInt(3),
      seq: BigInt(12),
    });

    const env = dispatcher.onStateWrite.mock.calls[0]?.[0] as CallEnvelope;
    expect(env.epoch).toBe(3);
    expect(env.seq).toBe(12);
  });

  it('keeps the number path unchanged', () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: 3, snapshot: [] });
    const dispatcher = makeDispatcher();
    new NitroBridgeTransport().connect(dispatcher);

    capturedCallbacks().onStateWrite({ ...inbound, op: 'provide', epoch: 3, seq: 12 });

    const env = dispatcher.onStateWrite.mock.calls[0]?.[0] as CallEnvelope;
    expect(env.epoch).toBe(3);
    expect(env.seq).toBe(12);
  });

  it('(d) keeps the existing fallbacks for out-of-range or non-numeric values', () => {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch: 3, snapshot: [] });
    const dispatcher = makeDispatcher();
    new NitroBridgeTransport().connect(dispatcher);
    const { onStateWrite } = capturedCallbacks();

    onStateWrite({ ...inbound, op: 'provide', epoch: BEYOND_SAFE, seq: BEYOND_SAFE });
    onStateWrite({ ...inbound, op: 'provide' });

    const outOfRange = dispatcher.onStateWrite.mock.calls[0]?.[0] as CallEnvelope;
    const missing = dispatcher.onStateWrite.mock.calls[1]?.[0] as CallEnvelope;
    expect(outOfRange.epoch).toBe(0);
    expect(outOfRange.seq).toBeUndefined();
    expect(missing.epoch).toBe(0);
    expect(missing.seq).toBeUndefined();
  });
});

// ---- end to end: native readiness deltas reach the JS mirror ----------------

describe('native readiness deltas through BridgeKitJs', () => {
  const global = { kind: 'global' as const };

  function connectBridgeKit(epoch: unknown) {
    getMocks().host.connectDispatcher.mockReturnValue({ epoch, snapshot: [], nativeProvided: [] });
    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    return { bk, onStateWrite: capturedCallbacks().onStateWrite };
  }

  function delta(op: 'provide' | 'unprovide', epoch: unknown, seq: unknown) {
    return {
      op,
      contractId: 'native.contract',
      member: '',
      scope: global,
      correlationId: '',
      epoch,
      seq,
    };
  }

  it('(c) applies provide / unprovide deltas whose epoch and seq are bigint', () => {
    const { bk, onStateWrite } = connectBridgeKit(BigInt(5));

    onStateWrite(delta('provide', BigInt(5), BigInt(1)));
    expect(bk.nativeReadiness.isProvided('native.contract', global)).toBe(true);

    onStateWrite(delta('unprovide', BigInt(5), BigInt(2)));
    expect(bk.nativeReadiness.isProvided('native.contract', global)).toBe(false);
  });

  it('(c) keeps the number path unchanged', () => {
    const { bk, onStateWrite } = connectBridgeKit(5);

    onStateWrite(delta('provide', 5, 1));
    expect(bk.nativeReadiness.isProvided('native.contract', global)).toBe(true);

    onStateWrite(delta('unprovide', 5, 2));
    expect(bk.nativeReadiness.isProvided('native.contract', global)).toBe(false);
  });

  it('still drops a delta from another epoch', () => {
    const { bk, onStateWrite } = connectBridgeKit(BigInt(5));

    onStateWrite(delta('provide', BigInt(4), BigInt(1)));

    expect(bk.nativeReadiness.isProvided('native.contract', global)).toBe(false);
  });

  it('(d) drops a delta whose seq is out of range', () => {
    const { bk, onStateWrite } = connectBridgeKit(BigInt(5));

    onStateWrite(delta('provide', BigInt(5), BEYOND_SAFE));

    expect(bk.nativeReadiness.isProvided('native.contract', global)).toBe(false);
  });
});
