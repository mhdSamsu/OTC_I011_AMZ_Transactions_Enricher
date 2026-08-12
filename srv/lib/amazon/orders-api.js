'use strict';

import cds from '@sap/cds';
import { normalizeApiPath } from './api-path.js';

/**
 * Orders API v2026-01-01 — per-order shipping address lookup.
 *
 * Uses getOrder with includedData=RECIPIENT (role-based PII; RDT not required).
 *
 * Status mapping:
 * - RESOLVED — recipient.deliveryAddress has city/state/country
 * - UNAVAILABLE — HTTP 404, or success with empty recipient address
 * - ERROR — other failures after retries (incl. exhausted 429, 403)
 *
 * Throttle / retry (per batch of unique order IDs):
 * - SpApiClient retries 429/5xx/network with fixed retryWaitMs (default 60s)
 * - After every maxCallsBeforeWait successful-or-failed getOrder calls
 *   (default 800), pause retryWaitMs then continue (proactive cool-down)
 * - Real exhausted 429 resets that counter so the next proactive pause is
 *   a full 800 calls later (Amazon already forced waits during retries)
 *
 * The proactive pause reuses the same warn text as SpApiClient 429 retries
 * (`SP-API HTTP 429 received — will retry`) with reason ORDERS_MAX_CALLS_BEFORE_WAIT
 * so ops can filter on `reason` if needed.
 *
 * @see https://developer-docs.amazon.com/sp-api/reference/getorder-3
 */
const DEFAULT_ORDERS_PATH = '/orders/2026-01-01/orders';
/** Fixed wait between getOrder retries and after max-call batches. */
export const ORDERS_RETRY_WAIT_MS = 60_000;
/** Pause after this many getOrder calls in a batch, then continue. */
export const DEFAULT_ORDERS_MAX_CALLS_BEFORE_WAIT = 800;
const LOG = cds.log('orders-api');

export class OrdersApi {
  #client;
  #ordersPath;
  #maxCallsBeforeWait;
  #retryWaitMs;

  /**
   * @param {import('./sp-api-client.js').SpApiClient} client
   * @param {{
   *   ordersPath?: string,
   *   maxCallsBeforeWait?: number,
   *   retryWaitMs?: number
   * }} [options]
   */
  constructor(
    client,
    {
      ordersPath = DEFAULT_ORDERS_PATH,
      maxCallsBeforeWait = DEFAULT_ORDERS_MAX_CALLS_BEFORE_WAIT,
      retryWaitMs = ORDERS_RETRY_WAIT_MS
    } = {}
  ) {
    this.#client = client;
    this.#ordersPath = normalizeApiPath(ordersPath, DEFAULT_ORDERS_PATH);
    this.#maxCallsBeforeWait = Math.max(1, Number(maxCallsBeforeWait) || DEFAULT_ORDERS_MAX_CALLS_BEFORE_WAIT);
    this.#retryWaitMs = Math.max(0, Number(retryWaitMs) || 0);
  }

  /**
   * Resolve shipping addresses for the given Amazon order IDs (deduplicated).
   *
   * @param {string[]} orderIds
   * @returns {Promise<{
   *   addresses: Map<string, { status: string, address?: object|null, message?: string|null }>,
   *   stats: {
   *     ordersSuccesses: number,
   *     ordersErrors: number,
   *     orders429Count: number,
   *     ordersSuccessesBeforeFirst429: number|null,
   *     ordersCalls: number,
   *     ordersMaxCallWaits: number
   *   }
   * }>}
   */
  async getShippingAddressesByOrderIds(orderIds) {
    const uniqueIds = [...new Set((orderIds || []).filter(Boolean))];
    const addresses = new Map();
    const stats = {
      ordersSuccesses: 0,
      ordersErrors: 0,
      orders429Count: 0,
      ordersSuccessesBeforeFirst429: null,
      ordersCalls: 0,
      ordersMaxCallWaits: 0
    };
    // Counts toward ORDERS_MAX_CALLS_BEFORE_WAIT; reset after pause or real 429.
    let callsSinceWait = 0;

    for (let i = 0; i < uniqueIds.length; i += 1) {
      const orderId = uniqueIds[i];
      try {
        const response = await this.#client.get(
          `${this.#ordersPath}/${encodeURIComponent(orderId)}`,
          {
            query: { includedData: ['RECIPIENT'] },
            retryWaitMs: this.#retryWaitMs,
            retryLogContext: () => ({
              successesBefore429: stats.ordersSuccesses,
              callIndex: i + 1,
              remainingOrders: uniqueIds.length - i - 1,
              orderIdCount: uniqueIds.length
            })
          }
        );

        stats.ordersCalls += 1;
        callsSinceWait += 1;
        const order = response?.order || response?.payload?.order || null;
        const address = normalizeDeliveryAddress(order?.recipient?.deliveryAddress);

        stats.ordersSuccesses += 1;
        addresses.set(orderId, {
          status: address ? 'RESOLVED' : 'UNAVAILABLE',
          address,
          message: null
        });
      } catch (error) {
        stats.ordersCalls += 1;
        callsSinceWait += 1;
        if (error?.statusCode === 404) {
          // Not found is not an enrichment failure — treat like missing address.
          addresses.set(orderId, {
            status: 'UNAVAILABLE',
            address: null,
            message: null
          });
          callsSinceWait = await this.#maybeWaitAfterMaxCalls(
            stats,
            callsSinceWait,
            i,
            uniqueIds.length
          );
          continue;
        }

        stats.ordersErrors += 1;
        if (isRateLimitError(error)) {
          stats.orders429Count += 1;
          // Amazon already throttled — restart the proactive 800-call window.
          callsSinceWait = 0;
          if (stats.ordersSuccessesBeforeFirst429 === null) {
            stats.ordersSuccessesBeforeFirst429 = stats.ordersSuccesses;
            LOG.warn('Orders getOrder HTTP 429 after retries', {
              successesBeforeFirst429: stats.ordersSuccessesBeforeFirst429,
              ordersSuccesses: stats.ordersSuccesses,
              ordersErrors: stats.ordersErrors,
              orders429Count: stats.orders429Count,
              callIndex: i + 1,
              remainingOrders: uniqueIds.length - i - 1,
              orderIdCount: uniqueIds.length,
              rateLimit: error.rateLimit || null
            });
          }
        }
        addresses.set(orderId, {
          status: 'ERROR',
          address: null,
          message: sanitizeOrderError(error)
        });
        // Skip proactive max-call wait after a real 429 (counter already reset).
        if (isRateLimitError(error)) {
          continue;
        }
      }

      callsSinceWait = await this.#maybeWaitAfterMaxCalls(
        stats,
        callsSinceWait,
        i,
        uniqueIds.length
      );
    }

    if (stats.orders429Count > 0) {
      LOG.info('Orders getOrder batch rate-limit summary', {
        successesBeforeFirst429: stats.ordersSuccessesBeforeFirst429,
        ordersSuccesses: stats.ordersSuccesses,
        ordersErrors: stats.ordersErrors,
        orders429Count: stats.orders429Count,
        ordersCalls: stats.ordersCalls,
        ordersMaxCallWaits: stats.ordersMaxCallWaits,
        orderIdCount: uniqueIds.length
      });
    }

    return { addresses, stats };
  }

  /**
   * After every maxCallsBeforeWait getOrder calls since the last pause/429,
   * pause like a 429 retry so remaining orders continue after the cool-down.
   * @returns {number} updated callsSinceWait (0 after a pause)
   */
  async #maybeWaitAfterMaxCalls(stats, callsSinceWait, callIndex, orderIdCount) {
    if (callsSinceWait < this.#maxCallsBeforeWait) {
      return callsSinceWait;
    }
    // No need to wait after the final order in the batch.
    if (callIndex >= orderIdCount - 1) {
      return 0;
    }

    const waitMs = this.#retryWaitMs;
    stats.ordersMaxCallWaits += 1;
    // Intentional same message as SpApiClient 429 retries; distinguish via `reason`.
    LOG.warn('SP-API HTTP 429 received — will retry', {
      method: 'GET',
      path: `${this.#ordersPath}/*`,
      reason: 'ORDERS_MAX_CALLS_BEFORE_WAIT',
      attempt: 1,
      waitMs,
      fixedRetryWaitMs: waitMs,
      ordersCalls: stats.ordersCalls,
      callsSinceWait,
      maxOrdersCallsBeforeWait: this.#maxCallsBeforeWait,
      successesBefore429: stats.ordersSuccesses,
      callIndex: callIndex + 1,
      remainingOrders: orderIdCount - callIndex - 1,
      orderIdCount
    });
    await sleep(waitMs);
    return 0;
  }
}

function isRateLimitError(error) {
  return error?.statusCode === 429 || error?.code === 'SP_API_RATE_LIMIT';
}

/**
 * Keep only city / stateOrRegion / countryCode (no street, name, phone, or postal code).
 */
function normalizeDeliveryAddress(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const city = raw.city ?? raw.City ?? null;
  const stateOrRegion = raw.stateOrRegion ?? raw.StateOrRegion ?? null;
  const countryCode = raw.countryCode ?? raw.CountryCode ?? null;

  if (city === null && stateOrRegion === null && countryCode === null) {
    return null;
  }

  return { city, stateOrRegion, countryCode };
}

/** Map HTTP failures to a safe, non-PII message for the API response. */
function sanitizeOrderError(error) {
  if (error?.statusCode === 403) {
    return 'Access denied — ensure Direct-to-Consumer Shipping (Restricted) role is granted.';
  }
  if (isRateLimitError(error)) {
    return 'Orders API rate limit exceeded (HTTP 429). Retries exhausted; retry later.';
  }
  return 'Unable to resolve shipping address for this order.';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
