'use strict';

/**
 * Read S/4HANA Credit Memo Requests via OData V2 $batch.
 *
 * Lookup filter:
 *   PurchaseOrderByCustomer eq '{REFUND_ID}'
 *   or AssignmentReference eq '{OrderID without hyphens}'
 *
 * Local match also requires Material overlap for the AssignmentReference path.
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
   * @param {{ refundIds?: string[], assignmentRefs?: string[] } | string[]} lookup
   *        Object with REFUND_IDs + hyphenless OrderIDs, or legacy string[] of REFUND_IDs.
   * @returns {Promise<Array<{
   *   customerReference: string,
   *   assignmentReference: string,
   *   materials: string[]
   * }>>}
   */
  async findByCustomerReferences(lookup) {
    const { refundIds, assignmentRefs } = normalizeLookup(lookup);
    if (refundIds.length === 0 && assignmentRefs.length === 0) {
      return [];
    }

    const config = this.#config || (await getS4Config());
    const poField = config.refundCustomerRefField || 'PurchaseOrderByCustomer';
    const assignmentField =
      config.refundAssignmentRefField || 'AssignmentReference';
    const itemNav = config.refundItemNavigation || 'to_Item';
    const materialField = config.refundMaterialField || 'Material';
    const batchSize = Math.max(1, Number(config.filterBatchSize) || 50);

    const filterParts = buildRefundFilterParts(
      { refundIds, assignmentRefs },
      poField,
      assignmentField
    );
    const queries = [];

    for (let i = 0; i < filterParts.length; i += batchSize) {
      const chunk = filterParts.slice(i, i + batchSize);
      queries.push({
        $format: 'json',
        $select: `${poField},${assignmentField},${itemNav}/${materialField}`,
        $expand: `${itemNav}`,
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
        unwrapODataResults(data).map((row) =>
          mapCreditMemo(row, {
            refundCustomerRefField: poField,
            refundAssignmentRefField: assignmentField,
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

/**
 * @param {{ refundIds?: string[], assignmentRefs?: string[] }} keys
 * @param {string} poField
 * @param {string} assignmentField
 * @returns {string[]}
 */
export function buildRefundFilterParts(keys, poField, assignmentField) {
  const parts = [];
  for (const refundId of uniqueNonEmpty(keys?.refundIds)) {
    parts.push(`${poField} eq ${odataStringLiteral(refundId)}`);
  }
  for (const assignment of uniqueNonEmpty(keys?.assignmentRefs)) {
    parts.push(`${assignmentField} eq ${odataStringLiteral(assignment)}`);
  }
  return parts;
}

/**
 * PurchaseOrderByCustomer eq '{REFUND_ID}' or AssignmentReference eq '{OrderID no hyphens}'
 */
export function buildRefundLookupFilter(keys, poField, assignmentField) {
  return buildRefundFilterParts(keys, poField, assignmentField).join(' or ');
}

function normalizeLookup(lookup) {
  if (Array.isArray(lookup)) {
    return { refundIds: uniqueNonEmpty(lookup), assignmentRefs: [] };
  }
  return {
    refundIds: uniqueNonEmpty(lookup?.refundIds),
    assignmentRefs: uniqueNonEmpty(lookup?.assignmentRefs)
  };
}

function mapCreditMemo(row, config) {
  const customerReference = row?.[config.refundCustomerRefField] ?? null;
  const assignmentReference = row?.[config.refundAssignmentRefField] ?? null;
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
    assignmentReference:
      assignmentReference === undefined || assignmentReference === null
        ? ''
        : String(assignmentReference),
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
