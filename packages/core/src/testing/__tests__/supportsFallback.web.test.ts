// Example: testing app code that branches on supports() with the public test helpers.
// The adapter opens the new native checkout when the host supports it with this exact
// signature, and falls back to the legacy cart screen otherwise (older hosts, hosts
// without the member, or hosts whose openCheckout signature changed).

import { describe, expect, test } from '@jest/globals';
import { Async, type BridgeKitJs, defineContract, t } from '../../index';
import { createTestBridge } from '../index';

const Shop = defineContract('testing.example.shop.test', {
  methods: {
    openCheckout: Async(t.object({ cartId: t.string() }), t.string()),
    openLegacyCart: Async(t.object({ cartId: t.string() }), t.string()),
  },
});

// ---- app code under test ----------------------------------------------------------

async function startCheckout(bridgekit: BridgeKitJs, cartId: string): Promise<string> {
  const shop = Shop.getState(bridgekit);
  if (shop.supports('openCheckout') === true) return shop.openCheckout({ cartId });
  return shop.openLegacyCart({ cartId });
}

// ---- tests ------------------------------------------------------------------------

const nativeShop = {
  contract: Shop,
  methods: {
    openCheckout: (p: unknown) => `checkout:${(p as { cartId: string }).cartId}`,
    openLegacyCart: (p: unknown) => `legacy:${(p as { cartId: string }).cartId}`,
  },
};

describe('startCheckout', () => {
  test('uses the native checkout when the host supports it', async () => {
    const { bridgekit } = createTestBridge({ native: [nativeShop] });
    await expect(startCheckout(bridgekit, 'c1')).resolves.toBe('checkout:c1');
  });

  test('falls back on an older host that declares no members', async () => {
    const { bridgekit } = createTestBridge({ native: [{ ...nativeShop, members: 'none' }] });
    await expect(startCheckout(bridgekit, 'c1')).resolves.toBe('legacy:c1');
  });

  test('falls back when the host lacks openCheckout', async () => {
    const { bridgekit } = createTestBridge({
      native: [{ ...nativeShop, members: { missing: ['openCheckout'] } }],
    });
    await expect(startCheckout(bridgekit, 'c1')).resolves.toBe('legacy:c1');
  });

  test('falls back when openCheckout changed signature on the host', async () => {
    const { bridgekit } = createTestBridge({
      native: [{ ...nativeShop, members: { changed: ['openCheckout'] } }],
    });
    await expect(startCheckout(bridgekit, 'c1')).resolves.toBe('legacy:c1');
  });
});
