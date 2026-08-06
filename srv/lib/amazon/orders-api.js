'use strict';

import { normalizeApiPath } from './api-path.js';

/**
 * Orders API v2026-01-01 — per-order shipping address lookup.
 *
 * Uses getOrder with includedData=RECIPIENT (role-based PII; RDT not required).
 * Retries use the shared SpApiClient (failure-only: 429 / 5xx / network).
 *
 * @see https://developer-docs.amazon.com/sp-api/reference/getorder-3
 */
const DEFAULT_ORDERS_PATH = '/orders/2026-01-01/orders';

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
   * @returns {Promise<Map<string, { status: string, address?: object|null, message?: string|null }>>}
   */
  async getShippingAddressesByOrderIds(orderIds) {
    const uniqueIds = [...new Set((orderIds || []).filter(Boolean))];
    const result = new Map();

    for (const orderId of uniqueIds) {
      try {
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
