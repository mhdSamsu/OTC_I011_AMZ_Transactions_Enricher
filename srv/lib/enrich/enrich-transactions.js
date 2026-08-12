'use strict';

/**
 * Extract Amazon order IDs and merge shipping addresses onto Finances transactions.
 *
 * responseDetail (request param, default slim):
 * - slim — keep Finances header fields + contexts; project items in Finances
 *   shape (description, relatedIdentifiers, totalAmount, breakdowns, contexts).
 *   SKU/ASIN/qty stay under item contexts (ProductContext), not item root.
 *   Transaction-level breakdowns are omitted. Always adds shippingAddress.
 * - full — spread the entire Finances transaction object + shippingAddress
 *
 * Also: ORDER_ID extraction, SHIPMENT/REFUND filter helpers, DEFERRED/RELEASED
 * partition, and group summaries for the OData response.
 */

import { formatTimestamp } from './timezone.js';

const ORDER_ID_NAME = 'ORDER_ID';
const ALLOWED_TRANSACTION_TYPES = new Set(['SHIPMENT', 'REFUND']);

export const RESPONSE_DETAILS = Object.freeze({
  SLIM: 'slim',
  FULL: 'full'
});

const RESPONSE_DETAIL_VALUES = new Set(Object.values(RESPONSE_DETAILS));

/**
 * Read a Finances relatedIdentifier by name (case-insensitive).
 * @returns {string|null}
 */
export function extractRelatedIdentifier(transaction, name) {
  const wanted = String(name || '').toUpperCase();
  if (!wanted) {
    return null;
  }
  const identifiers = transaction?.relatedIdentifiers;
  if (!Array.isArray(identifiers)) {
    return null;
  }

  for (const item of identifiers) {
    const itemName = String(
      item?.relatedIdentifierName || item?.RelatedIdentifierName || ''
    ).toUpperCase();
    if (itemName !== wanted) {
      continue;
    }
    const value =
      item?.relatedIdentifierValue ?? item?.RelatedIdentifierValue ?? null;
    return value === undefined || value === null || value === ''
      ? null
      : String(value);
  }
  return null;
}

export function extractAmazonOrderId(transaction) {
  return extractRelatedIdentifier(transaction, ORDER_ID_NAME);
}

/**
 * SKUs from item / header ProductContext entries (and SKU related identifiers).
 * @returns {string[]}
 */
export function extractTransactionSkus(transaction) {
  const skus = [];

  const pushSku = (value) => {
    if (value === undefined || value === null || value === '') {
      return;
    }
    skus.push(String(value).trim());
  };

  const collectFromContexts = (contexts) => {
    if (!Array.isArray(contexts)) {
      return;
    }
    for (const ctx of contexts) {
      pushSku(ctx?.sku ?? ctx?.SKU);
    }
  };

  collectFromContexts(transaction?.contexts);

  for (const item of transaction?.items || []) {
    collectFromContexts(item?.contexts);
    for (const rel of item?.relatedIdentifiers || []) {
      const name = String(
        rel?.itemRelatedIdentifierName || rel?.ItemRelatedIdentifierName || ''
      ).toUpperCase();
      if (name === 'SKU' || name === 'SELLER_SKU') {
        pushSku(
          rel?.itemRelatedIdentifierValue ?? rel?.ItemRelatedIdentifierValue
        );
      }
    }
  }

  return skus;
}

/**
 * Keep only Shipment and Refund Finances transaction types.
 */
export function isShipmentOrRefund(transaction) {
  const type = String(transaction?.transactionType || '').toUpperCase();
  return ALLOWED_TRANSACTION_TYPES.has(type);
}

/**
 * Currently deferred (funds not yet released).
 */
export function isDeferredTransaction(transaction) {
  return String(transaction?.transactionStatus || '').toUpperCase() === 'DEFERRED';
}

/** Amazon DEFERRED_RELEASED rows are ignored (not returned). */
function isDeferredReleasedTransaction(transaction) {
  return (
    String(transaction?.transactionStatus || '').toUpperCase() ===
    'DEFERRED_RELEASED'
  );
}

/**
 * Split enriched transactions into deferred vs released lists.
 * DEFERRED_RELEASED is dropped.
 * @returns {{ deferred: object[], released: object[] }}
 */
export function partitionByTransactionStatus(transactions) {
  const deferred = [];
  const released = [];

  for (const tx of transactions || []) {
    if (isDeferredReleasedTransaction(tx)) {
      continue;
    }
    if (isDeferredTransaction(tx)) {
      deferred.push(tx);
    } else {
      released.push(tx);
    }
  }

  return { deferred, released };
}

/**
 * Build deferred/released group payload with type and address stats.
 * @param {object[]} transactions
 * @param {{ postedAfter?: string, postedBefore?: string, transactionStatus?: string }} [period]
 */
export function summarizeTransactionGroup(transactions, period = {}) {
  const list = transactions || [];
  let ShipmentCount = 0;
  let RefundCount = 0;
  let unavailableAddresses = 0;
  let Error = 0;

  for (const tx of list) {
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type === 'SHIPMENT') {
      ShipmentCount += 1;
    } else if (type === 'REFUND') {
      RefundCount += 1;
    }

    const addressStatus = tx?.shippingAddress?.shippingAddressStatus;
    if (addressStatus === 'UNAVAILABLE') {
      unavailableAddresses += 1;
    } else if (addressStatus === 'ERROR') {
      Error += 1;
    }
  }

  return {
    transactions: list,
    summary: {
      PostedAfter: period.postedAfter ?? null,
      PostedBefore: period.postedBefore ?? null,
      transactionStatus: period.transactionStatus ?? null,
      ShipmentCount,
      RefundCount,
      unavailableAddresses,
      Error,
      total: list.length
    }
  };
}

/**
 * @param {object[]} transactions — Finances transactions
 * @param {Map<string, { status: string, address?: object, message?: string }>} addressByOrderId
 * @param {string} [timeZone]
 * @param {{ responseDetail?: string }} [options]
 */
export function enrichTransactions(
  transactions,
  addressByOrderId,
  timeZone,
  options = {}
) {
  const detail = normalizeResponseDetail(options.responseDetail);
  return transactions.map((tx) => {
    const orderId = extractAmazonOrderId(tx);
    const enrichment = orderId ? addressByOrderId.get(orderId) : null;
    const shippingAddress = {
      orderId,
      shippingAddressStatus: orderId
        ? enrichment?.status || 'UNAVAILABLE'
        : 'NOT_APPLICABLE',
      shippingAddressMessage: orderId
        ? enrichment?.message || null
        : 'Transaction has no ORDER_ID related identifier.',
      city: enrichment?.address?.city ?? null,
      stateOrRegion: enrichment?.address?.stateOrRegion ?? null,
      countryCode: enrichment?.address?.countryCode ?? null
    };
    const postedDate = formatPostedDate(tx.postedDate, timeZone);

    if (detail === RESPONSE_DETAILS.FULL) {
      return {
        ...tx,
        postedDate,
        shippingAddress
      };
    }

    return {
      sellingPartnerMetadata: tx.sellingPartnerMetadata ?? null,
      relatedIdentifiers: Array.isArray(tx.relatedIdentifiers)
        ? tx.relatedIdentifiers
        : [],
      transactionType: tx.transactionType ?? null,
      transactionId: tx.transactionId ?? null,
      transactionStatus: tx.transactionStatus ?? null,
      description: tx.description ?? null,
      postedDate,
      totalAmount: tx.totalAmount ?? null,
      marketplaceDetails: tx.marketplaceDetails ?? null,
      contexts: Array.isArray(tx.contexts) ? tx.contexts : [],
      items: projectSlimItems(tx),
      shippingAddress
    };
  });
}

/**
 * Slim line items in Finances shape: description, amount, relatedIdentifiers,
 * breakdowns, and contexts (unchanged). No extra root sku/asin/qty fields.
 * Prefers Finances `items[]`; falls back to header ProductContext entries.
 * @param {object} transaction
 * @returns {object[]}
 */
export function projectSlimItems(transaction) {
  const items = Array.isArray(transaction?.items) ? transaction.items : [];
  if (items.length > 0) {
    return items.map(projectSlimItem);
  }

  const slim = [];
  for (const ctx of transaction?.contexts || []) {
    const product = readProductFields(ctx);
    if (!product) {
      continue;
    }
    slim.push({
      description: null,
      totalAmount: null,
      relatedIdentifiers: [],
      breakdowns: [],
      contexts: [ctx]
    });
  }
  return slim;
}

function projectSlimItem(item) {
  return {
    description: item?.description ?? null,
    totalAmount: item?.totalAmount ?? null,
    relatedIdentifiers: Array.isArray(item?.relatedIdentifiers)
      ? item.relatedIdentifiers
      : [],
    breakdowns: projectSlimBreakdowns(item?.breakdowns),
    // Keep Finances item contexts exactly as returned by Amazon.
    contexts: Array.isArray(item?.contexts) ? item.contexts : []
  };
}

/**
 * Keep Finances breakdown tree (type + amount + nested breakdowns) without
 * dropping nested levels Amazon returns on the item.
 * @param {unknown} breakdowns
 * @returns {object[]}
 */
function projectSlimBreakdowns(breakdowns) {
  if (!Array.isArray(breakdowns)) {
    return [];
  }
  return breakdowns.map((row) => {
    if (!row || typeof row !== 'object') {
      return {
        breakdownType: null,
        breakdownAmount: null,
        breakdowns: []
      };
    }
    return {
      breakdownType: row.breakdownType ?? row.BreakdownType ?? null,
      breakdownAmount: row.breakdownAmount ?? row.BreakdownAmount ?? null,
      breakdowns: projectSlimBreakdowns(row.breakdowns ?? row.Breakdowns)
    };
  });
}

function readProductFields(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    return null;
  }
  const type = String(ctx.contextType || ctx.ContextType || '').toUpperCase();
  const sku = ctx.sku ?? ctx.SKU ?? null;
  const asin = ctx.asin ?? ctx.ASIN ?? null;
  const quantityRaw =
    ctx.quantityShipped ?? ctx.QuantityShipped ?? ctx.quantity ?? ctx.Quantity;
  const quantityShipped =
    quantityRaw === undefined || quantityRaw === null || quantityRaw === ''
      ? null
      : Number(quantityRaw);

  const looksLikeProduct =
    type.includes('PRODUCT') ||
    sku !== null ||
    asin !== null ||
    quantityRaw !== undefined;

  if (!looksLikeProduct) {
    return null;
  }

  return {
    sku: sku === undefined || sku === null || sku === '' ? null : String(sku),
    asin: asin === undefined || asin === null || asin === '' ? null : String(asin),
    quantityShipped: Number.isFinite(quantityShipped) ? quantityShipped : null
  };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeResponseDetail(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return RESPONSE_DETAILS.SLIM;
  }
  const normalized = String(value).trim().toLowerCase();
  return RESPONSE_DETAIL_VALUES.has(normalized)
    ? normalized
    : RESPONSE_DETAILS.SLIM;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidResponseDetail(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return true;
  }
  return RESPONSE_DETAIL_VALUES.has(String(value).trim().toLowerCase());
}

function formatPostedDate(value, timeZone) {
  if (value === undefined || value === null || value === '') {
    return value ?? null;
  }
  return formatTimestamp(value, timeZone) ?? value;
}
