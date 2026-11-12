/**
 * @jest-environment-options {"customExportConditions": ["require", "react-native"]}
 */
// Pins the production app's usage (Casa Ametller RN): the app imports ONLY
// `@gamitolab/bridgekit/contract`, never the root or react entries, and calls
// `Contract.getState()`. On device the contract layer must load the Nitro-backed runtime
// lazily on that first call, exactly as before the ESM rework.
//
// Resolution: the package is imported by its own name (Jest resolves the self-reference).
// The native project overrides the preset's react-native environment with `node`, whose
// export conditions do not include `react-native`, so this file sets the conditions the
// RN preset environment uses. `@gamitolab/bridgekit/contract` then maps to
// src/contract/index.ts like Metro, and the project's haste platforms resolve the lazy
// '../runtime/defaultInstance' to defaultInstance.native.ts (Nitro).
// Nothing in this file imports the root entry, the react entry or any runtime module.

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

import { Async, defineContract, t } from '@gamitolab/bridgekit/contract';

function hostMock(): Record<string, jest.Mock> {
  const mod = jest.requireMock('react-native-nitro-modules') as {
    NitroModules: { _hostMock: Record<string, jest.Mock> };
  };
  return mod.NitroModules._hostMock;
}

const AppHost = defineContract('contract-only.app.getstate', {
  methods: { open: Async(t.object({ id: t.string() }), t.string()) },
});

describe('contract-entry-only app on React Native: getState()', () => {
  it('the package name resolves to the source contract entry (react-native condition)', () => {
    expect(require.resolve('@gamitolab/bridgekit/contract')).toMatch(/\/src\/contract\/index\.ts$/);
  });

  it('defining the contract loads no runtime and does not connect', () => {
    expect(hostMock().connectDispatcher).not.toHaveBeenCalled();
  });

  it('getState() loads the Nitro runtime lazily and a method round-trips through host.invoke', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true, value: 'opened' });

    const consumer = AppHost.getState();

    await expect(consumer.open({ id: 'c1' })).resolves.toBe('opened');
    expect(hostMock().connectDispatcher).toHaveBeenCalledTimes(1);
    expect(hostMock().invoke).toHaveBeenCalledTimes(1);
    expect(hostMock().invoke.mock.calls[0]?.[0]).toMatchObject({
      contractId: 'contract-only.app.getstate',
      member: 'open',
    });
    // Later calls reuse the same default instance (one connect).
    AppHost.getState();
    expect(hostMock().connectDispatcher).toHaveBeenCalledTimes(1);
  });
});
