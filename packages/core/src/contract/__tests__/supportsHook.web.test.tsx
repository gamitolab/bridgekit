// Contract() hook form exposes supports(member) (G-05), read from the native readiness
// mirror through NitroBridgeTransport (react-native-nitro-modules faked): it follows a
// native provide delta carrying memberHashes after the component mounted.

import { describe, expect, it, jest } from '@jest/globals';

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
      _stateMock: stateMock,
    },
  };
});

import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { BridgeKitProvider } from '../../react/hooks';
import { BridgeKitJs } from '../../runtime/bridgekit';
import { NitroBridgeTransport } from '../../runtime/nitroTransport';
import { defineContract, t } from '../contract';
import { memberHashes } from '../hash';
import { Async, State } from '../markers';

type Mocks = Record<string, jest.Mock>;

const Host = defineContract('contract.supports-hook.test', {
  methods: { open: Async(t.string()) },
  state: { language: State(t.literals('ca', 'es'), 'ca') },
});

describe('Contract() hook form: supports(member)', () => {
  it('is undefined before the native provide and follows a provide delta with memberHashes', () => {
    const { NitroModules } = jest.requireMock('react-native-nitro-modules') as {
      NitroModules: { _hostMock: Mocks; _stateMock: Mocks };
    };
    let onStateWrite: ((m: Record<string, unknown>) => void) | undefined;
    NitroModules._hostMock.connectDispatcher.mockImplementation((...args: unknown[]) => {
      onStateWrite = args[4] as (m: Record<string, unknown>) => void;
      return { epoch: 1, snapshot: [], nativeProvided: [] };
    });
    NitroModules._stateMock.read.mockImplementation(() => ({ ok: true, value: { v: null } }));
    NitroModules._stateMock.observe.mockImplementation(() => 'o1');

    const bk = new BridgeKitJs(new NitroBridgeTransport());
    bk.connect();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(BridgeKitProvider, { bridgeKit: bk }, children);
    const { result } = renderHook(
      () => Host((c) => ({ provided: c.isProvided(), open: c.supports('open') })),
      { wrapper },
    );
    expect(result.current).toEqual({ provided: false, open: undefined });

    act(() => {
      onStateWrite?.({
        op: 'provide',
        contractId: Host.id,
        scope: { kind: 'global' },
        epoch: 1,
        seq: 1,
        member: '',
        correlationId: '',
        memberHashes: memberHashes(Host.descriptor),
      });
    });
    expect(result.current).toEqual({ provided: true, open: true });
  });
});
