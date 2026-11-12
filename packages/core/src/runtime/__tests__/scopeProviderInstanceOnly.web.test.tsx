// <BridgeScopeProvider instance="i1"> without `feature` must work on a device-like transport
// (LoopbackTransport rejects undefined values exactly as Nitro's AnyMap does).

import { describe, expect, test } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import type { BridgeContract } from '../../contract/contract';
import { defineContract, t } from '../../contract/contract';
import { State } from '../../contract/markers';
import { BridgeKitProvider, BridgeScopeProvider, useBridgeState } from '../../react/hooks';
import { createTestBridge } from '../../testing';

const C = defineContract('runtime.scope-provider.instance-only.test', {
  state: { count: State(t.number(), 0) },
});
const asContract = C as unknown as BridgeContract<unknown>;

describe('BridgeScopeProvider with instance and no feature', () => {
  test('useBridgeState reads and follows a provider in that scope', () => {
    const { bridgekit } = createTestBridge();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        BridgeKitProvider,
        { bridgeKit: bridgekit },
        createElement(BridgeScopeProvider, { instance: 'i1' }, children),
      );
    const { result } = renderHook(() => useBridgeState(asContract, 'count'), { wrapper });
    expect(result.current.value).toBe(0);

    act(() => {
      const binding = bridgekit.provide(
        asContract,
        {},
        { scope: { kind: 'instance', instance: 'i1' } },
      );
      binding.setState('count', 4);
    });
    expect(result.current).toEqual({ value: 4, status: 'provided' });
  });
});
