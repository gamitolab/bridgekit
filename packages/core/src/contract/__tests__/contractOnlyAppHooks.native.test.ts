/**
 * @jest-environment jsdom
 * @jest-environment-options {"customExportConditions": ["require", "react-native"]}
 */
// Pins the production app's usage for the hook form: the app imports ONLY
// `@gamitolab/bridgekit/contract` and renders `Contract()` / `Contract.useProvide()`.
// The React layer (and the Nitro runtime under it) must load lazily on first use.
// jsdom only provides the DOM for @testing-library/react; resolution is the RN one (see
// contractOnlyApp.native.test.ts). Nothing here imports the root, react or runtime entries.

import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react';

jest.mock('react-native-nitro-modules', () => {
  const hostMock = {
    invoke: jest.fn(),
    invokeSync: jest.fn(),
    connectDispatcher: jest.fn(() => ({ epoch: 1, snapshot: [], nativeProvided: [] })),
    announceProvided: jest.fn(),
    announceUnprovided: jest.fn(),
  };
  const streamsMock = {
    open: jest.fn(),
    close: jest.fn(),
    emitFromJs: jest.fn(),
    endFromJs: jest.fn(),
  };
  const stateMock = {
    read: jest.fn(() => ({ ok: true, value: { v: null } })),
    observe: jest.fn(() => 'o1'),
    unobserve: jest.fn(),
    write: jest.fn(() => ({ ok: true })),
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

const NativeHost = defineContract('contract-only.app.hook-native', {
  methods: { open: Async(t.object({ id: t.string() }), t.string()) },
});
const JsHost = defineContract('contract-only.app.hook-js', {
  methods: { greet: Async(t.object({ name: t.string() }), t.string()) },
});

describe('contract-entry-only app on React Native: hook form and useProvide', () => {
  it('Contract() loads the React layer lazily and a method round-trips through Nitro', async () => {
    hostMock().invoke.mockResolvedValue({ ok: true, value: 'opened' });

    const { result } = renderHook(() => NativeHost());

    await expect(result.current.open({ id: 'c1' })).resolves.toBe('opened');
    expect(hostMock().connectDispatcher).toHaveBeenCalledTimes(1);
    expect(hostMock().invoke.mock.calls[0]?.[0]).toMatchObject({
      contractId: 'contract-only.app.hook-native',
      member: 'open',
    });
  });

  it('Contract.useProvide() registers a JS provider the hook form and getState() reach', async () => {
    const { result, unmount } = renderHook(() => {
      JsHost.useProvide({ greet: async ({ name }) => `hi ${name}` });
      return JsHost((c) => c);
    });

    await waitFor(() => expect(result.current.isProvided()).toBe(true));
    await expect(result.current.greet({ name: 'ana' })).resolves.toBe('hi ana');
    await expect(JsHost.getState().greet({ name: 'bo' })).resolves.toBe('hi bo');
    expect(hostMock().invoke).not.toHaveBeenCalledWith(
      expect.objectContaining({ contractId: 'contract-only.app.hook-js' }),
    );

    act(() => unmount());
    expect(JsHost.getState().isProvided()).toBe(false);
  });
});
