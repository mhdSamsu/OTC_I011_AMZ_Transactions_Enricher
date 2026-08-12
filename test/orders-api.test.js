'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OrdersApi } from '../srv/lib/amazon/orders-api.js';
import { SpApiClient } from '../srv/lib/amazon/sp-api-client.js';

describe('OrdersApi v2026-01-01 getOrder', () => {
  it('calls getOrder with includedData=RECIPIENT and maps deliveryAddress', async () => {
    const calls = [];
    const client = {
      async get(path, options = {}) {
        calls.push({ path, query: options.query });
        return {
          order: {
            orderId: 'ignored',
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

    const api = new OrdersApi(client);
    const { addresses: map, stats } = await api.getShippingAddressesByOrderIds([
      'A-ORDER-1',
      'B-ORDER-2',
      'A-ORDER-1'
    ]);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].path, '/orders/2026-01-01/orders/A-ORDER-1');
    assert.deepEqual(calls[0].query.includedData, ['RECIPIENT']);
    assert.equal(map.get('A-ORDER-1').status, 'RESOLVED');
    assert.deepEqual(map.get('A-ORDER-1').address, {
      city: 'Seattle',
      stateOrRegion: 'WA',
      countryCode: 'US'
    });
    assert.equal(map.get('B-ORDER-2').status, 'RESOLVED');
    assert.equal(stats.ordersSuccesses, 2);
    assert.equal(stats.orders429Count, 0);
    assert.equal(stats.ordersSuccessesBeforeFirst429, null);
    assert.equal(stats.ordersCalls, 2);
    assert.equal(stats.ordersMaxCallWaits, 0);
  });

  it('pauses after maxCallsBeforeWait getOrder calls then continues', async () => {
    const sleeps = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 1) {
        sleeps.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      }
      return originalSetTimeout(fn, ms, ...args);
    };

    const client = {
      async get() {
        return {
          order: {
            recipient: {
              deliveryAddress: { city: 'X', stateOrRegion: 'Y', countryCode: 'US' }
            }
          }
        };
      }
    };

    try {
      const api = new OrdersApi(client, {
        maxCallsBeforeWait: 2,
        retryWaitMs: 60_000
      });
      const { addresses, stats } = await api.getShippingAddressesByOrderIds([
        'O-1',
        'O-2',
        'O-3',
        'O-4',
        'O-5'
      ]);
      assert.equal(addresses.size, 5);
      assert.equal(stats.ordersCalls, 5);
      assert.equal(stats.ordersMaxCallWaits, 2);
      assert.deepEqual(sleeps, [60_000, 60_000]);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it('resets maxCallsBeforeWait counter after a real 429', async () => {
    const sleeps = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 1) {
        sleeps.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      }
      return originalSetTimeout(fn, ms, ...args);
    };

    let calls = 0;
    const client = {
      async get() {
        calls += 1;
        // O-1 ok, O-2 429 (resets counter), O-3..O-5 ok → wait once at 3 post-429 calls
        if (calls === 2) {
          throw Object.assign(new Error('throttled'), {
            statusCode: 429,
            code: 'SP_API_RATE_LIMIT'
          });
        }
        return {
          order: {
            recipient: {
              deliveryAddress: { city: 'X', stateOrRegion: 'Y', countryCode: 'US' }
            }
          }
        };
      }
    };

    try {
      const api = new OrdersApi(client, {
        maxCallsBeforeWait: 3,
        retryWaitMs: 60_000
      });
      const { addresses, stats } = await api.getShippingAddressesByOrderIds([
        'O-1',
        'O-2',
        'O-3',
        'O-4',
        'O-5'
      ]);
      assert.equal(addresses.get('O-2').status, 'ERROR');
      assert.equal(stats.orders429Count, 1);
      assert.equal(stats.ordersCalls, 5);
      // Without reset, call 3 would trigger a wait; with reset, wait only after O-5.
      assert.equal(stats.ordersMaxCallWaits, 0);
      assert.deepEqual(sleeps, []);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it('waits after maxCalls following a 429 reset', async () => {
    const sleeps = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 1) {
        sleeps.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      }
      return originalSetTimeout(fn, ms, ...args);
    };

    let calls = 0;
    const client = {
      async get() {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('throttled'), {
            statusCode: 429,
            code: 'SP_API_RATE_LIMIT'
          });
        }
        return {
          order: {
            recipient: {
              deliveryAddress: { city: 'X', stateOrRegion: 'Y', countryCode: 'US' }
            }
          }
        };
      }
    };

    try {
      const api = new OrdersApi(client, {
        maxCallsBeforeWait: 2,
        retryWaitMs: 60_000
      });
      const { stats } = await api.getShippingAddressesByOrderIds([
        'O-1', // 429 → reset
        'O-2',
        'O-3', // 2 since reset → wait
        'O-4'
      ]);
      assert.equal(stats.orders429Count, 1);
      assert.equal(stats.ordersMaxCallWaits, 1);
      assert.deepEqual(sleeps, [60_000]);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it('marks order UNAVAILABLE when recipient address is missing', async () => {
    const client = {
      async get() {
        return { order: { orderId: '111-2222222-3333333' } };
      }
    };

    const api = new OrdersApi(client);

    const { addresses: map } = await api.getShippingAddressesByOrderIds(['111-2222222-3333333']);
    assert.equal(map.get('111-2222222-3333333').status, 'UNAVAILABLE');
    assert.equal(map.get('111-2222222-3333333').address, null);
  });

  it('marks order UNAVAILABLE when getOrder returns 404', async () => {
    const client = {
      async get() {
        throw Object.assign(new Error('not found'), {
          statusCode: 404,
          code: 'SP_API_ERROR'
        });
      }
    };

    const api = new OrdersApi(client);
    const { addresses: map, stats } = await api.getShippingAddressesByOrderIds([
      '111-2222222-3333333'
    ]);
    assert.equal(map.get('111-2222222-3333333').status, 'UNAVAILABLE');
    assert.equal(map.get('111-2222222-3333333').address, null);
    assert.equal(map.get('111-2222222-3333333').message, null);
    assert.equal(stats.ordersErrors, 0);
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

    const api = new OrdersApi(client);

    const { addresses: map, stats } = await api.getShippingAddressesByOrderIds([
      '111-2222222-3333333'
    ]);
    assert.equal(map.get('111-2222222-3333333').status, 'ERROR');
    assert.match(map.get('111-2222222-3333333').message, /rate limit/i);
    assert.equal(stats.ordersSuccesses, 0);
    assert.equal(stats.orders429Count, 1);
    assert.equal(stats.ordersSuccessesBeforeFirst429, 0);
  });

  it('counts successful getOrder calls before the first 429', async () => {
    let calls = 0;
    const client = {
      async get() {
        calls += 1;
        if (calls <= 3) {
          return {
            order: {
              orderId: `ok-${calls}`,
              recipient: { deliveryAddress: { city: 'Seattle', countryCode: 'US' } }
            }
          };
        }
        throw Object.assign(new Error('throttled'), {
          statusCode: 429,
          code: 'SP_API_RATE_LIMIT',
          rateLimit: '0.5'
        });
      }
    };

    const api = new OrdersApi(client);
    const { addresses, stats } = await api.getShippingAddressesByOrderIds([
      'o-1',
      'o-2',
      'o-3',
      'o-4',
      'o-5'
    ]);

    assert.equal(addresses.get('o-3').status, 'RESOLVED');
    assert.equal(addresses.get('o-4').status, 'ERROR');
    assert.equal(stats.ordersSuccesses, 3);
    assert.equal(stats.orders429Count, 2);
    assert.equal(stats.ordersSuccessesBeforeFirst429, 3);
  });

  it('URL-encodes order ids in the path', async () => {
    const calls = [];
    const client = {
      async get(path) {
        calls.push(path);
        return { order: { orderId: 'x', recipient: { deliveryAddress: { city: 'A' } } } };
      }
    };

    const api = new OrdersApi(client);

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
      ordersPath: 'orders/2026-01-01/orders/'
    });

    await api.getShippingAddressesByOrderIds(['111-0000001-0000001']);
    assert.equal(calls[0], '/orders/2026-01-01/orders/111-0000001-0000001');
  });
});

describe('SpApiClient shared AMZ retry', () => {
  it('defaults to maxRetries=3 and retries 429 using Retry-After', async () => {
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
        timeoutMs: 100
      });
      await client.get('/finances/2024-06-19/transactions');
      assert.equal(attempt, 2);
      assert.ok(sleeps.some((ms) => ms >= 2000 && ms < 4000));
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it('honors fixed retryWaitMs and ignores Retry-After', async () => {
    let attempt = 0;
    const sleeps = [];
    const originalSetTimeout = globalThis.setTimeout;

    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 1000) {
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
          headers: {
            get: (name) => (String(name).toLowerCase() === 'retry-after' ? '1' : null)
          },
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
          return JSON.stringify({ order: { orderId: 'ok' } });
        }
      };
    };

    try {
      const client = new SpApiClient({
        endpoint: 'https://example.invalid',
        userAgent: 'test',
        tokenManager: { async getAccessToken() { return 't'; } },
        timeoutMs: 100
      });
      await client.get('/orders/2026-01-01/orders/x', { retryWaitMs: 60_000 });
      assert.equal(attempt, 2);
      assert.deepEqual(sleeps, [60_000]);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it('logs every 429 before retry with optional successesBefore429 context', async () => {
    let attempt = 0;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 50) {
        return originalSetTimeout(fn, 0, ...args);
      }
      return originalSetTimeout(fn, ms, ...args);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      attempt += 1;
      if (attempt <= 2) {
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
          return JSON.stringify({ order: { orderId: 'ok' } });
        }
      };
    };

    try {
      const client = new SpApiClient({
        endpoint: 'https://example.invalid',
        userAgent: 'test',
        tokenManager: { async getAccessToken() { return 't'; } },
        timeoutMs: 100
      });
      const data = await client.get('/orders/2026-01-01/orders/x', {
        retryWaitMs: 60_000,
        retryLogContext: () => ({ successesBefore429: 12 })
      });
      assert.equal(data.order.orderId, 'ok');
      assert.equal(attempt, 3);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it('stops after default maxRetries=3 (1 try + 3 retries)', async () => {
    let attempt = 0;
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (typeof fn === 'function' && ms >= 50 && ms <= 60_000) {
        return originalSetTimeout(fn, 0, ...args);
      }
      return originalSetTimeout(fn, ms, ...args);
    };
    globalThis.fetch = async () => {
      attempt += 1;
      return {
        ok: false,
        status: 429,
        headers: { get: () => null },
        async text() {
          return '{}';
        }
      };
    };

    try {
      const client = new SpApiClient({
        endpoint: 'https://example.invalid',
        userAgent: 'test',
        tokenManager: { async getAccessToken() { return 't'; } },
        timeoutMs: 100
      });
      await assert.rejects(
        () => client.get('/reports/2021-06-30/reports/x'),
        (err) => err.code === 'SP_API_RATE_LIMIT' && err.statusCode === 429
      );
      assert.equal(attempt, 4);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
    }
  });
});
