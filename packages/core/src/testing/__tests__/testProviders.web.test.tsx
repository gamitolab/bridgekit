// testProviders(): the wrapper must actually provide its bridgekit to hooks below it.

import { describe, expect, test } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';
import type { BridgeContract } from '../../contract/contract';
import { defineContract, t } from '../../contract/contract';
import { Async, State } from '../../contract/markers';
import { useBridgeReady, useBridgeState } from '../../react/hooks';
import { getDefaultBridgeKit } from '../../runtime/defaultInstance';
import { testProviders } from '../index';

const Counter = defineContract('testing.test-providers.test', {
  methods: { ping: Async(t.string()) },
  state: { count: State(t.number(), 0) },
});
const asContract = Counter as unknown as BridgeContract<unknown>;

describe('testProviders()', () => {
  test('hooks rendered under the wrapper use the returned test bridgekit', () => {
    const { wrapper, bridgekit } = testProviders();
    const { result } = renderHook(
      () => ({
        ready: useBridgeReady(asContract),
        count: useBridgeState(asContract, 'count'),
        hook: Counter(),
      }),
      { wrapper },
    );
    expect(result.current.ready).toBe(false);

    let binding: ReturnType<typeof bridgekit.provide> | null = null;
    act(() => {
      binding = bridgekit.provide(asContract, {});
    });
    act(() => {
      binding?.setState('count', 7);
    });

    expect(result.current.ready).toBe(true);
    expect(result.current.count).toEqual({ value: 7, status: 'provided' });
    expect(result.current.hook.state.count.get()).toBe(7);
    expect(result.current.hook.isProvided()).toBe(true);
    expect(getDefaultBridgeKit().isProvided(asContract)).toBe(false);
    act(() => {
      binding?.close('final');
    });
  });

  test('each call returns an isolated bridgekit', () => {
    const a = testProviders();
    const b = testProviders();
    expect(a.bridgekit).not.toBe(b.bridgekit);
  });
});
