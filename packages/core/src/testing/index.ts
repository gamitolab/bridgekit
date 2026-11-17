// ---------------------------------------------------------------------------
// Testing utilities for @gamitolab/bridgekit.
// ---------------------------------------------------------------------------

import { type ComponentType, createElement, type ReactElement, type ReactNode } from 'react';
import type { BridgeContract, ContractDescriptor, ContractShape } from '../contract/contract';
import { memberHashes } from '../contract/hash';
import type { BridgeScope } from '../contract/protocol';
import { BridgeKitProvider } from '../react/hooks';
import { BridgeKitJs } from '../runtime/bridgekit';
import { type LoopbackNativeMethod, LoopbackTransport } from '../runtime/loopbackTransport';

// ---- createTestBridge ------------------------------------------------------

export interface TestBridgeResult {
  bridgekit: BridgeKitJs;
  transport: LoopbackTransport;
  /**
   * Provide a native seed on the live bridge, like a native host binding a contract after
   * connect: JS gets a `provide` readiness delta carrying the seed's member info, so
   * `supports()` updates. Providing the same contract and scope again replaces it.
   */
  provideNative(seed: TestNativeProvider): void;
}

/**
 * The member info a seeded native host declares, which `supports(member)` reads.
 * Member names are the contract's own (`'openCheckout'`, a stream or a state key).
 * - `'contract'` (default): every member of the contract, hashes derived from it, so
 *   `supports(m)` is `true` for each member.
 * - `'none'`: an older host that sends no member info: `supports(m)` is `undefined`.
 * - `{ missing, changed }`: derived from the contract, minus the `missing` members
 *   (`supports` → `false`) and with a different hash for the `changed` ones, as when the
 *   host's signature differs (`supports` → `false`).
 * - `{ hashes }`: this exact raw map (keys `methods.x`, `streams.x`, `state.x`), read like
 *   the device reads it: an empty map means no member info.
 */
export type TestNativeMembers =
  | 'contract'
  | 'none'
  | { readonly missing?: readonly string[]; readonly changed?: readonly string[] }
  | { readonly hashes: Readonly<Record<string, string>> };

/** A native provider present when the test bridge connects. */
export interface TestNativeProvider {
  /** The contract (or its hook) the native host provides. */
  contract: { readonly descriptor: ContractDescriptor };
  scope?: BridgeScope;
  /** Native-held state by key, as wire values (what the codec encodes). */
  state?: Record<string, unknown>;
  /** Native implementations by member; they receive and return wire values. */
  methods?: Record<string, LoopbackNativeMethod>;
  /** Member info the host declares for `supports()`. Default `'contract'`. */
  members?: TestNativeMembers;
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
  const provideNative = (seed: TestNativeProvider): void => {
    const hashes = seedMemberHashes(seed);
    transport.provideNative(seed.contract.descriptor.id, {
      scope: seed.scope,
      state: seed.state,
      methods: seed.methods,
      ...(hashes === undefined ? {} : { memberHashes: hashes }),
    });
  };
  for (const seed of opts?.native ?? []) provideNative(seed);
  const bridgekit = new BridgeKitJs(transport);
  bridgekit.connect();
  return { bridgekit, transport, provideNative };
}

// The raw map a seeded host sends, or undefined when it sends none.
function seedMemberHashes(seed: TestNativeProvider): Record<string, string> | undefined {
  const members = seed.members ?? 'contract';
  if (members === 'none') return undefined;
  if (members !== 'contract' && 'hashes' in members) return { ...members.hashes };
  const desc = seed.contract.descriptor;
  const hashes = memberHashes(desc);
  if (members === 'contract') return hashes;
  const keyOf = (name: string, option: string): string => {
    // Same lookup order as supports(): methods, streams, state.
    if (Object.hasOwn(desc.methods, name)) return `methods.${name}`;
    if (Object.hasOwn(desc.streams, name)) return `streams.${name}`;
    if (Object.hasOwn(desc.state, name)) return `state.${name}`;
    throw new Error(
      `[bridgekit] createTestBridge: "${name}" is not a member of contract "${desc.id}" (members.${option}).`,
    );
  };
  for (const name of members.changed ?? []) {
    const key = keyOf(name, 'changed');
    hashes[key] = `changed:${hashes[key]}`;
  }
  for (const name of members.missing ?? []) delete hashes[keyOf(name, 'missing')];
  return hashes;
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
  wrapper: ComponentType<{ children: ReactNode }>;
  bridgekit: BridgeKitJs;
} {
  const { bridgekit } = createTestBridge();

  // Provides this bridgekit to every hook below it (Contract(), useBridge,
  // useBridgeState, useBridgeReady, useProvideBridge, BridgeScopeProvider).
  function BridgeKitTestProvider({ children }: { children: ReactNode }): ReactElement {
    return createElement(BridgeKitProvider, { bridgeKit: bridgekit, children });
  }

  return { wrapper: BridgeKitTestProvider, bridgekit };
}

// TestBridgeResult is already exported as interface above; no re-export needed.
