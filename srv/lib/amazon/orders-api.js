'use strict';

import cds from '@sap/cds';
import { normalizeApiPath } from './api-path.js';

/**
 * Orders API v2026-01-01 — per-order shipping address lookup.
 *
 * Uses getOrder with includedData=RECIPIENT (role-based PII; RDT not required).
 * Retries use the shared SpApiClient (failure-only: 429 / 5xx / network)
 * with a fixed 1-minute wait between attempts (ignores Retry-After / exponential).
 * HTTP 404 (order not found) → shippingAddressStatus UNAVAILABLE (not ERROR).
 *
 * @see https://developer-docs.amazon.com/sp-api/reference/getorder-3
 */
const DEFAULT_ORDERS_PATH = '/orders/2026-01-01/orders';
/** Fixed wait between getOrder retries (429 / 5xx / network). */
const ORDERS_RETRY_WAIT_MS = 60_000;
const LOG = cds.log('orders-api');

export class OrdersApi {
  #client;
  #ordersPath;

  /**
   * @param {import('./sp-api-client.js').SpApiClient} client
   * @param {{ ordersPath?: string }} [options]
   */
  constructor(client, { ordersPath = DEFAULT_ORDERS_PATH } = {}) {
    this.#client = client;
    this.#ordersPath = normalizeApiPath(ordersPath, DEFAULT_ORDERS_PATH);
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
   *     ordersSuccessesBeforeFirst429: number|null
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
      ordersSuccessesBeforeFirst429: null
    };

    for (let i = 0; i < uniqueIds.length; i += 1) {
      const orderId = uniqueIds[i];
      try {
        const response = await this.#client.get(
          `${this.#ordersPath}/${encodeURIComponent(orderId)}`,
          {
            query: { includedData: ['RECIPIENT'] },
            retryWaitMs: ORDERS_RETRY_WAIT_MS,
            retryLogContext: () => ({
              successesBefore429: stats.ordersSuccesses,
              callIndex: i + 1,
              remainingOrders: uniqueIds.length - i - 1,
              orderIdCount: uniqueIds.length
            })
          }
        );

        const order = response?.order || response?.payload?.order || null;
        const address = normalizeDeliveryAddress(order?.recipient?.deliveryAddress);

        stats.ordersSuccesses += 1;
        addresses.set(orderId, {
          status: address ? 'RESOLVED' : 'UNAVAILABLE',
          address,
          message: null
        });
      } catch (error) {
        if (error?.statusCode === 404) {
          // Not found is not an enrichment failure — treat like missing address.
          addresses.set(orderId, {
            status: 'UNAVAILABLE',
            address: null,
            message: null
          });
          continue;
        }

        stats.ordersErrors += 1;
        if (isRateLimitError(error)) {
          stats.orders429Count += 1;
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
      }
    }

    if (stats.orders429Count > 0) {
      LOG.info('Orders getOrder batch rate-limit summary', {
        successesBeforeFirst429: stats.ordersSuccessesBeforeFirst429,
        ordersSuccesses: stats.ordersSuccesses,
        ordersErrors: stats.ordersErrors,
        orders429Count: stats.orders429Count,
        orderIdCount: uniqueIds.length
      });
    }

    return { addresses, stats };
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
