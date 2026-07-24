'use strict';

import { mapWithConcurrency } from './concurrency.js';

/**
 * Orders API helpers.
 * Fetches getOrder concurrently (bounded) using the LWA access token.
 */
export class OrdersApi {
  #client;
  #concurrency;

  constructor(client, { concurrency = 4 } = {}) {
    this.#client = client;
    this.#concurrency = Math.max(1, concurrency);
  }

  /**
   * @param {string[]} orderIds
   * @returns {Promise<Map<string, { status: string, address?: object, message?: string }>>}
   */
  async getShippingAddressesByOrderIds(orderIds) {
    const uniqueIds = [...new Set(orderIds.filter(Boolean))];
    const result = new Map();

    if (uniqueIds.length === 0) {
      return result;
    }

    const batchResults = await mapWithConcurrency(uniqueIds, this.#concurrency, async (orderId) => {
      try {
        const address = await this.#getOrderShippingAddress(orderId);
        return { orderId, status: address ? 'RESOLVED' : 'UNAVAILABLE', address };
      } catch (error) {
        return {
          orderId,
          status: 'ERROR',
          message: sanitizeOrderError(error)
        };
      }
    });

    for (const item of batchResults) {
      result.set(item.orderId, {
        status: item.status,
        address: item.address || null,
        message: item.message || null
      });
    }

    return result;
  }

  async #getOrderShippingAddress(orderId) {
    const response = await this.#client.get(`/orders/v0/orders/${orderId}`);

    const order = response?.payload || response?.order || response;
    return normalizeShippingAddress(order?.ShippingAddress || order?.shippingAddress);
  }
}

function normalizeShippingAddress(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  return {
    city: raw.City ?? raw.city ?? null,
    stateOrRegion: raw.StateOrRegion ?? raw.stateOrRegion ?? null,
    countryCode: raw.CountryCode ?? raw.countryCode ?? null
  };
}

function sanitizeOrderError(error) {
  // Never forward raw Amazon payloads that might contain partial PII
  if (error?.statusCode === 403) {
    return 'Access denied — ensure Direct-to-Consumer Shipping (Restricted) role is granted.';
  }
  if (error?.statusCode === 404) {
    return 'Order not found.';
  }
  if (error?.statusCode === 429) {
    return 'Orders API rate limit exceeded.';
  }
  return 'Unable to resolve shipping address for this order.';
}
