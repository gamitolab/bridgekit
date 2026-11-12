// ---------------------------------------------------------------------------
// Testing utilities for @gamitolab/bridgekit.
// ---------------------------------------------------------------------------

import type { BridgeContract, ContractShape } from '../contract/contract';
import type { BridgeScope } from '../contract/protocol';
import { BridgeKitJs } from '../runtime/bridgekit';
import { type LoopbackNativeMethod, LoopbackTransport } from '../runtime/loopbackTransport';

// ---- createTestBridge ------------------------------------------------------

export interface TestBridgeResult {
  bridgekit: BridgeKitJs;
  transport: LoopbackTransport;
}

/** A native provider present when the test bridge connects. */
export interface TestNativeProvider {
  /** The contract (or its hook) the native host provides. */
  contract: { readonly descriptor: { readonly id: string } };
  scope?: BridgeScope;
  /** Native-held state by key, as wire values (what the codec encodes). */
  state?: Record<string, unknown>;
  /** Native implementations by member; they receive and return wire values. */
  methods?: Record<string, LoopbackNativeMethod>;
}

export interface TestBridgeOptions {
  /** Native providers registered before connect: hydrated like a native host does. */
  native?: TestNativeProvider[];
}

/**
 * Create an isolated BridgeKitJs instance backed by a LoopbackTransport.
 * Each call returns a fresh, fully independent instance — no shared state.
 * Values cross the loopback the way they cross Nitro on device (copies, no Date/Map/Set
 * by reference); `opts.native` seeds native providers so connect hydrates them.
 */
export function createTestBridge(opts?: TestBridgeOptions): TestBridgeResult {
  const transport = new LoopbackTransport();
  for (const seed of opts?.native ?? []) {
    transport.provideNative(seed.contract.descriptor.id, {
      scope: seed.scope,
      state: seed.state,
      methods: seed.methods,
    });
  }
  const bridgekit = new BridgeKitJs(transport);
  bridgekit.connect();
  return { bridgekit, transport };
}

// ---- mockBridge ------------------------------------------------------------

/**
 * Create a fully-typed mock implementation for a contract.
 * Missing methods throw a clear error when called.
 */
export function mockBridge<TShape>(
  contract: BridgeContract<TShape>,
  partial: Partial<ContractShape<BridgeContract<TShape>>>,
): ContractShape<BridgeContract<TShape>> {
  const desc = contract.descriptor;

  const allMethods = [...Object.keys(desc.methods), ...Object.keys(desc.streams)];

  const mock: Record<string, unknown> = {};

  for (const method of allMethods) {
    if (method in partial && (partial as Record<string, unknown>)[method] !== undefined) {
      mock[method] = (partial as Record<string, unknown>)[method];
    } else {
      mock[method] = (..._args: unknown[]) => {
        throw new Error(
          `[bridgekit] mockBridge: ${desc.id}.${method} was called but not implemented in this mock. ` +
            `Add it to the partial implementation passed to mockBridge().`,
        );
      };
    }
  }

  return mock as ContractShape<BridgeContract<TShape>>;
}

// ---- testProviders --------------------------------------------------------

/**
 * Returns a React wrapper that provides an isolated BridgeKitJs via context.
 * For use with @testing-library/react's `render({ wrapper })`.
 */
export function testProviders(): {
  wrapper: React.ComponentType<{ children: React.ReactNode }>;
  bridgekit: BridgeKitJs;
} {
  // Lazy requires keep React out of non-React test environments.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react') as typeof import('react');
  const { bridgekit } = createTestBridge();

  const { BridgeKitProvider } = require('../react/hooks') as typeof import('../react/hooks');

  // Provides this bridgekit to every hook below it (Contract(), useBridge,
  // useBridgeState, useBridgeReady, useProvideBridge, BridgeScopeProvider).
  function BridgeKitTestProvider({ children }: { children: React.ReactNode }): React.ReactElement {
    return React.createElement(BridgeKitProvider, { bridgeKit: bridgekit, children });
  }

  return { wrapper: BridgeKitTestProvider, bridgekit };
}

// TestBridgeResult is already exported as interface above; no re-export needed.
