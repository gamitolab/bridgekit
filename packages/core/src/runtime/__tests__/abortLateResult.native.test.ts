// ---------------------------------------------------------------------------
// AbortSignal on an Async call is JS-side only: the JS promise rejects with
// CANCELLED and the native call keeps running. The late native result (resolve or
// reject) must be discarded cleanly: no unhandled rejection, no abort listener or
// timeout timer left behind, and an already-aborted signal never reaches native.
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
    },
  };
});

import { defineContract, t } from '../../contract/contract';
import { Async } from '../../contract/markers';
import { BridgeKitJs } from '../bridgekit';
import { NitroBridgeTransport } from '../nitroTransport';

type Mocks = Record<string, jest.Mock>;
function host(): Mocks {
  return (jest.requireMock('react-native-nitro-modules') as { NitroModules: { _hostMock: Mocks } })
    .NitroModules._hostMock;
}

const Checkout = defineContract('runtime.abort-late-result.test', {
  methods: {
    open: Async(t.object({ id: t.string() }), t.string()),
    openWithTimeout: Async(t.object({ id: t.string() }), t.string(), { timeoutMs: 60_000 }),
  },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function connectNative(): BridgeKitJs {
  host().connectDispatcher.mockReturnValue({ epoch: 1, snapshot: [], nativeProvided: [] });
  const bk = new BridgeKitJs(new NitroBridgeTransport());
  bk.connect();
  return bk;
}

/** Let every pending microtask and the unhandled-rejection check run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Counts live abort listeners on a signal. */
function trackListeners(signal: AbortSignal): () => number {
  let live = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  const handlers = new Set<unknown>();
  signal.addEventListener = ((type: string, handler: EventListener, opts?: unknown) => {
    if (type === 'abort' && !handlers.has(handler)) {
      handlers.add(handler);
      live++;
    }
    add(type, handler, opts as AddEventListenerOptions);
  }) as AbortSignal['addEventListener'];
  signal.removeEventListener = ((type: string, handler: EventListener, opts?: unknown) => {
    if (type === 'abort' && handlers.delete(handler)) live--;
    remove(type, handler, opts as EventListenerOptions);
  }) as AbortSignal['removeEventListener'];
  return () => live;
}

beforeEach(() => {
  for (const fn of Object.values(host())) fn.mockReset();
});

// Detector: jest-circus fails the running test when an unhandled rejection is raised
// while it runs (verified by hand: a bare `void Promise.reject(...)` followed by
// settle() fails the test with that error). Every test below awaits settle() after
// the late result, so a leaked rejection fails it. The sandbox `process` does not
// expose the real 'unhandledRejection' event, so there is no listener to assert on.

describe('Async abort: late native result is discarded (Nitro transport)', () => {
  it.each([
    'resolve',
    'reject',
  ] as const)('late native %s after abort: CANCELLED, no unhandled rejection, no listener left', async (outcome) => {
    const native = deferred<unknown>();
    host().invoke.mockReturnValue(native.promise);
    const bk = connectNative();
    const ac = new AbortController();
    const liveListeners = trackListeners(ac.signal);

    const call = bk.bridge(Checkout).open({ id: 'c1' }, { signal: ac.signal });
    expect(host().invoke).toHaveBeenCalledTimes(1);
    expect(liveListeners()).toBe(1);

    ac.abort();
    await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });

    if (outcome === 'resolve') native.resolve({ ok: true, value: 'late' });
    else native.reject(new Error('late native failure'));
    await settle();

    expect(liveListeners()).toBe(0);
  });

  it('abort with a timeout clears the timeout timer', async () => {
    jest.useFakeTimers();
    try {
      const native = deferred<unknown>();
      host().invoke.mockReturnValue(native.promise);
      const bk = connectNative();
      const ac = new AbortController();

      const call = bk.bridge(Checkout).openWithTimeout({ id: 'c1' }, { signal: ac.signal });
      expect(jest.getTimerCount()).toBe(1);
      ac.abort();
      await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(jest.getTimerCount()).toBe(0);

      native.reject(new Error('late'));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    } finally {
      jest.useRealTimers();
    }
    await settle();
  });

  it('a transport whose invoke rejects late does not leak an unhandled rejection', async () => {
    const bk = connectNative();
    const late = deferred<never>();
    (bk as unknown as { _transport: { invoke: unknown } })._transport.invoke = () => late.promise;
    const ac = new AbortController();

    const call = bk.bridge(Checkout).open({ id: 'c1' }, { signal: ac.signal });
    ac.abort();
    await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });
    late.reject(new Error('transport died late'));
    await settle();
  });

  it('an already-aborted signal rejects CANCELLED without reaching native', async () => {
    const native = deferred<unknown>();
    host().invoke.mockReturnValue(native.promise);
    const bk = connectNative();
    const ac = new AbortController();
    ac.abort();

    await expect(
      bk.bridge(Checkout).open({ id: 'c1' }, { signal: ac.signal }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(host().invoke).not.toHaveBeenCalled();
    await settle();
  });

  it('without abort the native result still resolves and the listener is removed', async () => {
    host().invoke.mockResolvedValue({ ok: true, value: 'done' });
    const bk = connectNative();
    const ac = new AbortController();
    const liveListeners = trackListeners(ac.signal);

    await expect(bk.bridge(Checkout).open({ id: 'c1' }, { signal: ac.signal })).resolves.toBe(
      'done',
    );
    expect(liveListeners()).toBe(0);
  });
});

describe('Async abort: late local provider result is discarded (local-first)', () => {
  it.each([
    'resolve',
    'reject',
  ] as const)('late provider %s after abort: CANCELLED, no unhandled rejection, no listener left', async (outcome) => {
    const bk = connectNative();
    const work = deferred<string>();
    bk.provide(Checkout, { open: () => work.promise });
    const ac = new AbortController();
    const liveListeners = trackListeners(ac.signal);

    const call = bk.bridge(Checkout).open({ id: 'c1' }, { signal: ac.signal });
    ac.abort();
    await expect(call).rejects.toMatchObject({ code: 'CANCELLED' });

    if (outcome === 'resolve') work.resolve('late');
    else work.reject(new Error('late provider failure'));
    await settle();

    expect(liveListeners()).toBe(0);
    expect(host().invoke).not.toHaveBeenCalled();
  });
});
