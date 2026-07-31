'use strict';

import { TokenBucketRateLimiter } from './rate-limiter.js';

/**
 * Orders API v2026-01-01 helpers.
 *
 * Resolves shipping addresses via getOrder with includedData=RECIPIENT
 * (replaces deprecated Orders v0 getOrder / getOrderAddress / getOrders).
 *
 * Rate plan defaults: 0.5 rps, burst 30.
 *
 * @see https://developer-docs.amazon.com/sp-api/reference/getorder-3
 * @see https://developer-docs.amazon.com/sp-api/docs/orders-api-migration-guide
 */
/** Base path for getOrder (without trailing slash or orderId). */
const DEFAULT_ORDERS_PATH = '/orders/2026-01-01/orders';
const DEFAULT_GET_ORDER_RATE = 0.5;
const DEFAULT_GET_ORDER_BURST = 30;
const RECIPIENT_DATA = 'RECIPIENT';

export class OrdersApi {
  #client;
  #ordersPath;
  #getOrderLimiter;

  constructor(
    client,
    {
      ordersPath = DEFAULT_ORDERS_PATH,
      getOrderRatePerSecond = DEFAULT_GET_ORDER_RATE,
      getOrderBurst = DEFAULT_GET_ORDER_BURST,
      // Legacy constructor keys from the v0 getOrders path — ignored.
      getOrdersRatePerSecond: _ignoredRate,
      getOrdersBurst: _ignoredBurst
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
   * @param {string[]} orderIds
   * @param {{ marketplaceId?: string }} [options] — marketplaceId unused by getOrder;
   *   retained so callers can keep passing Finances filter params.
   * @returns {Promise<Map<string, { status: string, address?: object, message?: string }>>}
   */
  async getShippingAddressesByOrderIds(orderIds, options = {}) {
    void options;
    const uniqueIds = [...new Set(orderIds.filter(Boolean))];
    const result = new Map();

    if (uniqueIds.length === 0) {
      return result;
    }

    for (const orderId of uniqueIds) {
      try {
        await this.#getOrderLimiter.acquire();
        const response = await this.#client.get(
          `${this.#ordersPath}/${encodeURIComponent(orderId)}`,
          {
            query: {
              // Array → repeated query params (includedData=RECIPIENT).
              includedData: [RECIPIENT_DATA]
            }
          }
        );

        const order = response?.order || response?.payload?.order || null;
        const address = normalizeDeliveryAddress(
          order?.recipient?.deliveryAddress || order?.recipient?.DeliveryAddress
        );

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
 * Map Order.recipient.deliveryAddress → city / stateOrRegion / countryCode.
 * Only these fields are retained (no street, name, phone, or postal code).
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

function sanitizeOrderError(error) {
  // Never forward raw Amazon payloads that might contain partial PII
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

/** Ensure a leading slash and no trailing slash. */
function normalizeApiPath(value, fallback) {
  const raw = String(value || fallback || '').trim();
  if (!raw) {
    return fallback;
  }
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '') || fallback;
}
