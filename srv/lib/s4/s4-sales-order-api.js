'use strict';

/**
 * Read S/4HANA sales orders via OData V2 $batch.
 */
import { getS4Config } from './s4-config.js';
import {
  odataInFilter,
  s4BatchGet,
  unwrapODataResults
} from './s4-http.js';

export class S4SalesOrderApi {
  #config;
  #httpBatch;

  /**
   * @param {object} [config] — from getS4Config()
   * @param {{ httpBatch?: Function }} [deps] — injectable $batch runner for tests
   */
  constructor(config, deps = {}) {
    this.#config = config;
    this.#httpBatch = deps.httpBatch || s4BatchGet;
  }

  /**
   * @param {string[]} customerReferences
   * @returns {Promise<Array<{ salesOrder: string|null, customerReference: string }>>}
   */
  async findByCustomerReferences(customerReferences) {
    const refs = uniqueNonEmpty(customerReferences);
    if (refs.length === 0) {
      return [];
    }

    const config = this.#config || (await getS4Config());
    const field = config.shipmentCustomerRefField || 'PurchaseOrderByCustomer';
    const batchSize = Math.max(1, Number(config.filterBatchSize) || 50);
    const queries = [];

    for (let i = 0; i < refs.length; i += batchSize) {
      const chunk = refs.slice(i, i + batchSize);
      queries.push({
        $format: 'json',
        $select: `SalesOrder,${field}`,
        $filter: odataInFilter(field, chunk)
      });
    }

    try {
      const bodies = await this.#httpBatch({
        destinationName: config.destinationName,
        path: config.salesOrderPath,
        timeoutMs: config.requestTimeoutMs,
        maxRequestsPerBatch: config.batchMaxRequests,
        queries
      });

      return bodies.flatMap((data) =>
        unwrapODataResults(data).map((row) => ({
          salesOrder: row?.SalesOrder != null ? String(row.SalesOrder) : null,
          customerReference:
            row?.[field] === undefined || row?.[field] === null
              ? ''
              : String(row[field])
        }))
      );
    } catch (error) {
      wrapS4Error(error, 'S/4HANA sales-order');
    }
  }
}

function wrapS4Error(error, label) {
  if (
    error.code === 'S4_DESTINATION_MISSING' ||
    error.code === 'S4_API_ERROR' ||
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    throw error;
  }
  const err = new Error(
    `${label} request failed: ${error.message || 'unknown error'}`
  );
  err.code = 'S4_API_ERROR';
  err.statusCode = error.statusCode || error.status || 502;
  err.cause = error;
  throw err;
}

function uniqueNonEmpty(values) {
  const set = new Set();
  for (const value of values || []) {
    const trimmed = String(value ?? '').trim();
    if (trimmed) {
      set.add(trimmed);
    }
  }
  return [...set];
}
