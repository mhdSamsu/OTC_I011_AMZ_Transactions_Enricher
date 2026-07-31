'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TokenBucketRateLimiter } from '../srv/lib/rate-limiter.js';
import { OrdersApi } from '../srv/lib/orders-api.js';
import { SpApiClient } from '../srv/lib/sp-api-client.js';

describe('TokenBucketRateLimiter', () => {
  it('allows burst then paces subsequent acquires', async () => {
    const limiter = new TokenBucketRateLimiter({ ratePerSecond: 100, burst: 2 });
    const start = Date.now();
    await limiter.acquire();
    await limiter.acquire();
    // Third acquire must wait for refill (~10ms at 100 rps)
    await limiter.acquire();
    assert.ok(Date.now() - start >= 5);
  });
});

describe('OrdersApi v2026-01-01 getOrder', () => {
  it('calls getOrder with includedData=RECIPIENT and maps deliveryAddress', async () => {
    const calls = [];
    const client = {
      async get(path, { query } = {}) {
        calls.push({ path, query });
        const orderId = path.split('/').pop();
        return {
          order: {
            orderId,
            recipient: {
              deliveryAddress: {
                city: 'Seattle',
                stateOrRegion: 'WA',
                countryCode: 'US'
              }
            }
          }
        };
      }
    };

    const api = new OrdersApi(client, {
      getOrderRatePerSecond: 1000,
      getOrderBurst: 50
    });

    const map = await api.getShippingAddressesByOrderIds(
      ['111-0000001-0000001', '111-0000001-0000001', '111-0000002-0000002'],
      { marketplaceId: 'ATVPDKIKX0DER' }
    );

    // Deduped to 2 unique order IDs
    assert.equal(calls.length, 2);
    assert.equal(calls[0].path, '/orders/2026-01-01/orders/111-0000001-0000001');
    assert.deepEqual(calls[0].query.includedData, ['RECIPIENT']);
    assert.equal(map.get('111-0000001-0000001').status, 'RESOLVED');
    assert.deepEqual(map.get('111-0000001-0000001').address, {
      city: 'Seattle',
      stateOrRegion: 'WA',
      countryCode: 'US'
    });
    assert.equal(map.get('111-0000002-0000002').status, 'RESOLVED');
  });

  it('marks order UNAVAILABLE when recipient address is missing', async () => {
    const client = {
      async get() {
        return { order: { orderId: '111-2222222-3333333' } };
      }
    };

    const api = new OrdersApi(client, {
      getOrderRatePerSecond: 1000,
      getOrderBurst: 30
    });

    const map = await api.getShippingAddressesByOrderIds(['111-2222222-3333333']);
    assert.equal(map.get('111-2222222-3333333').status, 'UNAVAILABLE');
    assert.equal(map.get('111-2222222-3333333').address, null);
  });

  it('marks order ERROR when getOrder returns 429 after retries', async () => {
    const client = {
      async get() {
        throw Object.assign(new Error('throttled'), {
          statusCode: 429,
          code: 'SP_API_RATE_LIMIT'
        });
      }
    };

    const api = new OrdersApi(client, {
      getOrderRatePerSecond: 1000,
      getOrderBurst: 30
    });

    const map = await api.getShippingAddressesByOrderIds(['111-2222222-3333333']);
    assert.equal(map.get('111-2222222-3333333').status, 'ERROR');
    assert.match(map.get('111-2222222-3333333').message, /rate limit/i);
  });

  it('URL-encodes order ids in the path', async () => {
    const calls = [];
    const client = {
      async get(path) {
        calls.push(path);
        return { order: { orderId: 'x', recipient: { deliveryAddress: { city: 'A' } } } };
      }
    };

    const api = new OrdersApi(client, {
      getOrderRatePerSecond: 1000,
      getOrderBurst: 30
    });

    await api.getShippingAddressesByOrderIds(['111-222/333']);
    assert.equal(calls[0], '/orders/2026-01-01/orders/111-222%2F333');
  });

  it('uses SP_API_ORDERS_PATH when provided', async () => {
    const calls = [];
    const client = {
      async get(path) {
        calls.push(path);
        return {
          order: {
            orderId: '111-0000001-0000001',
            recipient: { deliveryAddress: { city: 'Seattle', countryCode: 'US' } }
          }
        };
      }
    };

    const api = new OrdersApi(client, {
      ordersPath: 'orders/2026-01-01/orders/',
      getOrderRatePerSecond: 1000,
      getOrderBurst: 30
    });

    await api.getShippingAddressesByOrderIds(['111-0000001-0000001']);
    assert.equal(calls[0], '/orders/2026-01-01/orders/111-0000001-0000001');
  });
});

describe('SpApiClient 429 handling', () => {
  it('retries 429 using Retry-After then succeeds', async () => {
    let attempt = 0;
    const tokenManager = {
      async getAccessToken() {
        return 'token';
      }
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          status: 429,
          headers: {
            get: (name) => (String(name).toLowerCase() === 'retry-after' ? '0' : null)
          },
          async text() {
            return JSON.stringify({ errors: [{ code: 'QuotaExceeded' }] });
          }
        };
      }
      return {
        ok: true,
        status: 200,
        headers: {
          get: () => null
        },
        async text() {
          return JSON.stringify({ order: { orderId: 'ok' } });
        }
      };
    };

    try {
      const client = new SpApiClient({
        endpoint: 'https://example.invalid',
        userAgent: 'test',
        tokenManager,
        maxRetries: 4,
        timeoutMs: 5000
      });
      const data = await client.get('/orders/2026-01-01/orders/x');
      assert.equal(data.order.orderId, 'ok');
      assert.equal(attempt, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uses longer backoff for 429 when Retry-After is absent', async () => {
    let attempt = 0;
    const sleeps = [];
    const originalSetTimeout = globalThis.setTimeout;

    // Only shorten intentional backoff sleeps (AbortController uses timeoutMs).
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 1000 && ms <= 60_000) {
        sleeps.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      }
      return originalSetTimeout(fn, ms, ...args);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          async text() {
            return '{}';
          }
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async text() {
          return JSON.stringify({ order: {} });
        }
      };
    };

    try {
      const client = new SpApiClient({
        endpoint: 'https://example.invalid',
        userAgent: 'test',
        tokenManager: { async getAccessToken() { return 't'; } },
        maxRetries: 4,
        timeoutMs: 100
      });
      await client.get('/orders/2026-01-01/orders/x');
      assert.equal(attempt, 2);
      // First 429 attempt uses base 2000ms (+ jitter up to 1000)
      assert.ok(sleeps.some((ms) => ms >= 2000 && ms < 4000));
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
    }
  });
});
