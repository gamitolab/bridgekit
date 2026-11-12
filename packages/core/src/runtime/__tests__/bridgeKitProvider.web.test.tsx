// BridgeKitProvider is public: an app can render its tree under a provider that holds
// a createTestBridge() instance with fake providers ("mock mode"), outside tests too.

import { describe, expect, test } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import type { BridgeContract } from '../../contract/contract';
import { Async, State } from '../../contract/markers';
import {
  createTestBridge,
  defineContract,
  BridgeKitProvider as RootProvider,
  t,
} from '../../index';
import { BridgeKitProvider as ReactProvider, useBridge, useBridgeState } from '../../react';
import { getDefaultBridgeKit } from '../defaultInstance';

const Mocked = defineContract('runtime.bridgekit-provider.mock-mode.test', {
  methods: { greet: Async(t.object({ name: t.string() }), t.string()) },
  state: { count: State(t.number(), 0) },
});
const asContract = Mocked as unknown as BridgeContract<unknown>;

describe('BridgeKitProvider (public)', () => {
  test('is exported from the root entry and from /react as the same component', () => {
    expect(typeof RootProvider).toBe('function');
    expect(RootProvider).toBe(ReactProvider);
  });

  test('mock mode: hooks under the provider use its bridge and its fake providers', async () => {
    const { bridgekit } = createTestBridge();
    const binding = bridgekit.provide(asContract, {
      greet: async ({ name }: { name: string }) => `hola ${name}`,
    });
    binding.setState('count', 3);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(RootProvider, { bridgeKit: bridgekit, children });

    const { result } = renderHook(
      () => ({
        api: useBridge(Mocked),
        count: useBridgeState(asContract, 'count'),
        hook: Mocked(),
      }),
      { wrapper },
    );

    await expect(result.current.api.greet({ name: 'Ana' })).resolves.toBe('hola Ana');
    expect(result.current.count).toEqual({ value: 3, status: 'provided' });
    expect(result.current.hook.state.count.get()).toBe(3);
    expect(getDefaultBridgeKit().isProvided(asContract)).toBe(false);
    act(() => binding.close('final'));
  });

  test('useBridge(Contract) has no state member at runtime (state lives on Contract()/getState())', () => {
    const { bridgekit } = createTestBridge();
    const { result } = renderHook(() => useBridge(Mocked), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(ReactProvider, { bridgeKit: bridgekit, children }),
    });
    expect((result.current as Record<string, unknown>).state).toBeUndefined();
  });
});
