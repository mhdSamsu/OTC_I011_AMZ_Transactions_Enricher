'use strict';

/**
 * Read S/4HANA Credit Memo Requests via OData V2 $batch.
 */
import { getS4Config } from './s4-config.js';
import {
  odataInFilter,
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
   * @param {string[]} customerReferences
   * @returns {Promise<Array<{ customerReference: string, materials: string[] }>>}
   */
  async findByCustomerReferences(customerReferences) {
    const refs = uniqueNonEmpty(customerReferences);
    if (refs.length === 0) {
      return [];
    }

    const config = this.#config || (await getS4Config());
    const field = config.refundCustomerRefField || 'PurchaseOrderByCustomer';
    const itemNav = config.refundItemNavigation || 'to_Item';
    const materialField = config.refundMaterialField || 'Material';
    const batchSize = Math.max(1, Number(config.filterBatchSize) || 50);
    const queries = [];

    for (let i = 0; i < refs.length; i += batchSize) {
      const chunk = refs.slice(i, i + batchSize);
      // OData V2: nested Material must be in $select when $expand is used with $select.
      queries.push({
        $format: 'json',
        $select: `${field},${itemNav}/${materialField}`,
        $expand: `${itemNav}`,
        $filter: odataInFilter(field, chunk)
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
        unwrapODataResults(data).map((row) =>
          mapCreditMemo(row, {
            refundCustomerRefField: field,
            refundItemNavigation: itemNav,
            refundMaterialField: materialField
          })
        )
      );
    } catch (error) {
      wrapS4Error(error, 'S/4HANA credit-memo');
    }
  }
}

function mapCreditMemo(row, config) {
  const customerReference = row?.[config.refundCustomerRefField] ?? null;
  const items = unwrapNavigation(row?.[config.refundItemNavigation]);
  const materials = items
    .map((item) => item?.[config.refundMaterialField])
    .filter((m) => m !== undefined && m !== null && String(m).trim() !== '')
    .map((m) => String(m).trim());

  return {
    customerReference:
      customerReference === undefined || customerReference === null
        ? ''
        : String(customerReference),
    materials
  };
}

function unwrapNavigation(nav) {
  if (!nav) return [];
  if (Array.isArray(nav)) return nav;
  if (Array.isArray(nav.results)) return nav.results;
  return [nav];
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
