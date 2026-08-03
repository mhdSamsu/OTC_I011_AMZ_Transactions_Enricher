'use strict';

import { TokenBucketRateLimiter } from './rate-limiter.js';
import { normalizeApiPath } from './api-path.js';

/**
 * Orders API v2026-01-01 — per-order shipping address lookup.
 *
 * Uses getOrder with includedData=RECIPIENT (role-based PII; RDT not required).
 * Default usage plan: 0.5 rps, burst 30.
 *
 * @see https://developer-docs.amazon.com/sp-api/reference/getorder-3
 */
const DEFAULT_ORDERS_PATH = '/orders/2026-01-01/orders';
const DEFAULT_GET_ORDER_RATE = 0.5;
const DEFAULT_GET_ORDER_BURST = 30;

export class OrdersApi {
  #client;
  #ordersPath;
  #getOrderLimiter;

  /**
   * @param {import('./sp-api-client.js').SpApiClient} client
   * @param {{
   *   ordersPath?: string,
   *   getOrderRatePerSecond?: number,
   *   getOrderBurst?: number
   * }} [options]
   */
  constructor(
    client,
    {
      ordersPath = DEFAULT_ORDERS_PATH,
      getOrderRatePerSecond = DEFAULT_GET_ORDER_RATE,
      getOrderBurst = DEFAULT_GET_ORDER_BURST
    } = {}
  ) {
    this.#client = client;
    this.#ordersPath = normalizeApiPath(ordersPath, DEFAULT_ORDERS_PATH);
    this.#getOrderLimiter = new TokenBucketRateLimiter({
      ratePerSecond: getOrderRatePerSecond,
      burst: getOrderBurst
    });
  }

  /**
   * Resolve shipping addresses for the given Amazon order IDs (deduplicated).
   *
   * @param {string[]} orderIds
   * @returns {Promise<Map<string, { status: string, address?: object|null, message?: string|null }>>}
   */
  async getShippingAddressesByOrderIds(orderIds) {
    const uniqueIds = [...new Set((orderIds || []).filter(Boolean))];
    const result = new Map();

    for (const orderId of uniqueIds) {
      try {
        await this.#getOrderLimiter.acquire();
        const response = await this.#client.get(
          `${this.#ordersPath}/${encodeURIComponent(orderId)}`,
          { query: { includedData: ['RECIPIENT'] } }
        );

        const order = response?.order || response?.payload?.order || null;
        const address = normalizeDeliveryAddress(order?.recipient?.deliveryAddress);

        result.set(orderId, {
          status: address ? 'RESOLVED' : 'UNAVAILABLE',
          address,
          message: null
        });
      } catch (error) {
        result.set(orderId, {
          status: 'ERROR',
          address: null,
          message: sanitizeOrderError(error)
        });
      }
    }

    return result;
  }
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
  if (error?.statusCode === 404) {
    return 'Order not found.';
  }
  if (error?.statusCode === 429 || error?.code === 'SP_API_RATE_LIMIT') {
    return 'Orders API rate limit exceeded (HTTP 429). Retries exhausted; retry later.';
  }
  return 'Unable to resolve shipping address for this order.';
}
