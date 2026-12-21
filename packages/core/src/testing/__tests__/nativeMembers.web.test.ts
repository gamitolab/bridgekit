// createTestBridge({ native }) seeds declare their member hashes the way a native host
// does (G-05), so app code that branches on supports() is testable through the public
// testing helpers. Everything here goes through the root entry and the testing entry only.

import { describe, expect, test } from '@jest/globals';
import { Async, defineContract, State, Stream, t } from '../../index';
import { createTestBridge } from '../index';

const Checkout = defineContract('testing.native-members.checkout.test', {
  methods: {
    openCheckout: Async(t.object({ cartId: t.string() }), t.string()),
    openLegacyCart: Async(t.object({ cartId: t.string() }), t.string()),
  },
  streams: { events: Stream(t.string()) },
  state: { currency: State(t.literals('EUR', 'USD'), 'EUR') },
});

const FEATURE = { kind: 'feature', feature: 'shop' } as const;

describe('createTestBridge native seeds: supports(member)', () => {
  test('default: the seed declares every member of its contract (true)', () => {
    const { bridgekit } = createTestBridge({ native: [{ contract: Checkout }] });
    const host = Checkout.getState(bridgekit);
    expect(host.isProvided()).toBe(true);
    expect(host.supports('openCheckout')).toBe(true);
    expect(host.supports('openLegacyCart')).toBe(true);
    expect(host.supports('events')).toBe(true);
    expect(host.supports('currency')).toBe(true);
  });

  test("older host (members: 'none'): provided, member info unknown (undefined)", () => {
    const { bridgekit } = createTestBridge({ native: [{ contract: Checkout, members: 'none' }] });
    const host = Checkout.getState(bridgekit);
    expect(host.isProvided()).toBe(true);
    expect(host.supports('openCheckout')).toBeUndefined();
    expect(host.supports('currency')).toBeUndefined();
  });

  test('missing member: false for it, true for the rest', () => {
    const { bridgekit } = createTestBridge({
      native: [{ contract: Checkout, members: { missing: ['openCheckout', 'events'] } }],
    });
    const host = Checkout.getState(bridgekit);
    expect(host.supports('openCheckout')).toBe(false);
    expect(host.supports('events')).toBe(false);
    expect(host.supports('openLegacyCart')).toBe(true);
    expect(host.supports('currency')).toBe(true);
  });

  test('changed signature: false for it, true for the rest', () => {
    const { bridgekit } = createTestBridge({
      native: [{ contract: Checkout, members: { changed: ['currency'] } }],
    });
    const host = Checkout.getState(bridgekit);
    expect(host.supports('currency')).toBe(false);
    expect(host.supports('openCheckout')).toBe(true);
  });

  test('explicit hashes map: sent as is', () => {
    const { bridgekit } = createTestBridge({
      native: [{ contract: Checkout, members: { hashes: { 'methods.openCheckout': 'deadbeef' } } }],
    });
    const host = Checkout.getState(bridgekit);
    expect(host.supports('openCheckout')).toBe(false);
    expect(host.supports('openLegacyCart')).toBe(false);
  });

  test('explicit empty hashes map: no member info, like the device (undefined)', () => {
    const { bridgekit } = createTestBridge({
      native: [{ contract: Checkout, members: { hashes: {} } }],
    });
    expect(Checkout.getState(bridgekit).supports('openCheckout')).toBeUndefined();
  });

  test('not provided: undefined', () => {
    const { bridgekit } = createTestBridge();
    const host = Checkout.getState(bridgekit);
    expect(host.isProvided()).toBe(false);
    expect(host.supports('openCheckout')).toBeUndefined();
  });

  test('provide after connect: the provide delta carries the member info', () => {
    const { bridgekit, provideNative } = createTestBridge();
    const host = Checkout.getState(bridgekit);
    expect(host.supports('openCheckout')).toBeUndefined();

    provideNative({ contract: Checkout, members: { missing: ['openCheckout'] } });
    expect(host.isProvided()).toBe(true);
    expect(host.supports('openCheckout')).toBe(false);
    expect(host.supports('openLegacyCart')).toBe(true);

    // A re-provide replaces the member info.
    provideNative({ contract: Checkout });
    expect(host.supports('openCheckout')).toBe(true);
  });

  test('provide after connect with no member info: undefined', () => {
    const { bridgekit, provideNative } = createTestBridge();
    provideNative({ contract: Checkout, members: 'none' });
    expect(Checkout.getState(bridgekit).supports('openCheckout')).toBeUndefined();
  });

  test('unprovide drops the member info (undefined)', () => {
    const { bridgekit, transport } = createTestBridge({ native: [{ contract: Checkout }] });
    const host = Checkout.getState(bridgekit);
    expect(host.supports('openCheckout')).toBe(true);
    transport.unprovideNative(Checkout.id);
    expect(host.isProvided()).toBe(false);
    expect(host.supports('openCheckout')).toBeUndefined();
  });

  test('scoped seed: member info is resolved for that scope', () => {
    const { bridgekit } = createTestBridge({
      native: [{ contract: Checkout, scope: FEATURE, members: { changed: ['openCheckout'] } }],
    });
    expect(Checkout.scoped(FEATURE).getState(bridgekit).supports('openCheckout')).toBe(false);
    expect(Checkout.getState(bridgekit).supports('openCheckout')).toBeUndefined();
  });

  test('a member name the contract does not declare is a clear error', () => {
    expect(() =>
      createTestBridge({ native: [{ contract: Checkout, members: { missing: ['openChekout'] } }] }),
    ).toThrow(
      '[bridgekit] createTestBridge: "openChekout" is not a member of contract ' +
        '"testing.native-members.checkout.test" (members.missing).',
    );
  });

  test('state and methods seeding still work alongside member info', async () => {
    const { bridgekit } = createTestBridge({
      native: [
        {
          contract: Checkout,
          state: { currency: 'USD' },
          methods: { openCheckout: (p) => `session-${(p as { cartId: string }).cartId}` },
        },
      ],
    });
    const host = Checkout.getState(bridgekit);
    expect(host.state.currency.get()).toBe('USD');
    await expect(host.openCheckout({ cartId: 'c1' })).resolves.toBe('session-c1');
  });
});
