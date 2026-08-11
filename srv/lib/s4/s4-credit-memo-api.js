'use strict';

/**
 * Read S/4HANA Credit Memo Requests via OData V2 $batch.
 *
 * Lookup filter: PurchaseOrderByCustomer eq '{REFUND_ID}'
 */
import { getS4Config } from './s4-config.js';
import {
  odataStringLiteral,
  s4BatchGet,
  unwrapODataResults
} from './s4-http.js';

export class S4CreditMemoApi {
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
   * @param {string[]} refundIds — Amazon REFUND_ID values
   * @returns {Promise<Array<{ customerReference: string }>>}
   */
  async findByCustomerReferences(refundIds) {
    const ids = uniqueNonEmpty(refundIds);
    if (ids.length === 0) {
      return [];
    }

    const config = this.#config || (await getS4Config());
    const poField = config.refundCustomerRefField || 'PurchaseOrderByCustomer';
    const batchSize = Math.max(1, Number(config.filterBatchSize) || 50);

    const filterParts = buildRefundFilterParts(ids, poField);
    const queries = [];

    for (let i = 0; i < filterParts.length; i += batchSize) {
      const chunk = filterParts.slice(i, i + batchSize);
      queries.push({
        $format: 'json',
        $select: poField,
        $filter: chunk.join(' or ')
      });
    }

    try {
      const bodies = await this.#httpBatch({
        destinationName: config.destinationName,
        path: config.creditMemoPath,
        timeoutMs: config.requestTimeoutMs,
        maxRequestsPerBatch: config.batchMaxRequests,
        queries
      });

      return bodies.flatMap((data) =>
        unwrapODataResults(data).map((row) => mapCreditMemo(row, poField))
      );
    } catch (error) {
      wrapS4Error(error, 'S/4HANA credit-memo');
    }
  }
}

/**
 * @param {string[]} refundIds
 * @param {string} poField
 * @returns {string[]}
 */
export function buildRefundFilterParts(refundIds, poField) {
  return uniqueNonEmpty(refundIds).map(
    (refundId) => `${poField} eq ${odataStringLiteral(refundId)}`
  );
}

/**
 * PurchaseOrderByCustomer eq '{REFUND_ID}' (joined with or for multiple ids).
 */
export function buildRefundLookupFilter(refundIds, poField) {
  return buildRefundFilterParts(refundIds, poField).join(' or ');
}

function mapCreditMemo(row, poField) {
  const customerReference = row?.[poField] ?? null;
  return {
    customerReference:
      customerReference === undefined || customerReference === null
        ? ''
        : String(customerReference)
  };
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
    if (trimmed) set.add(trimmed);
  }
  return [...set];
}
