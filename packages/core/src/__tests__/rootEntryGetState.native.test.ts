// On React Native the root entry resolves to index.native.ts, whose default instance is
// Nitro-backed (defaultInstance.native.ts). Importing ONLY the root entry must make the
// no-arg Contract.getState() reach that instance through the accessor it registers on
// load, with no extra import. Crosses the transport, so it runs against a Nitro fake.

import { describe, expect, it, jest } from '@jest/globals';

jest.mock('react-native-nitro-modules', () => {
  const hostMock = {
    invoke: jest.fn(),
    invokeSync: jest.fn(),
    connectDispatcher: jest.fn(() => ({ epoch: 1, snapshot: [], nativeProvided: [] })),
  };
  const streamsMock = {
    open: jest.fn(),
    close: jest.fn(),
    emitFromJs: jest.fn(),
    endFromJs: jest.fn(),
  };
  const stateMock = { read: jest.fn(), observe: jest.fn(), unobserve: jest.fn(), write: jest.fn() };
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

// Import AFTER mock. '../index' must resolve to index.native.ts in the native project.
import * as root from '../index';

function hostMock(): Record<string, jest.Mock> {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Record<string, jest.Mock> };
  };
  return mod.NitroModules._hostMock;
}

const Checkout = root.defineContract('root-entry.native.getstate', {
  methods: { open: root.Async(root.t.object({ id: root.t.string() }), root.t.string()) },
});

describe('native root entry: no-arg getState() uses the Nitro default instance', () => {
  it('resolves index.native.ts (NitroBridgeTransport is a native-only export)', () => {
    expect(typeof (root as Record<string, unknown>).NitroBridgeTransport).toBe('function');
  });

  it('round-trips a method through Nitro host.invoke on the registered default instance', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true, value: 'opened' });

    const consumer = Checkout.getState();

    await expect(consumer.open({ id: 'c1' })).resolves.toBe('opened');
    expect(hostMock().connectDispatcher).toHaveBeenCalledTimes(1);
    expect(hostMock().invoke).toHaveBeenCalledTimes(1);
    expect(hostMock().invoke.mock.calls[0]?.[0]).toMatchObject({
      contractId: 'root-entry.native.getstate',
      member: 'open',
    });
    // Same instance the entry hands out.
    expect(root.getDefaultBridgeKit()).toBe(root.initBridgeKitNative());
  });
});
