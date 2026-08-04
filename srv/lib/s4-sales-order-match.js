'use strict';

/**
 * Match Amazon Finances Shipment / Refund transactions against S/4HANA.
 *
 * Shipment source: Sales Order
 * Refund source:   Credit Memo Request
 */

import {
  extractAmazonOrderId,
  extractRelatedIdentifier,
  extractTransactionSkus,
  isShipmentOrRefund
} from './enrich-transactions.js';

/**
 * Build Customer Reference used for Shipment matching: `{orderId}-{shipmentId}`.
 * @returns {string|null}
 */
export function buildShipmentCustomerReference(transaction) {
  const orderId = extractAmazonOrderId(transaction);
  const shipmentId = extractRelatedIdentifier(transaction, 'SHIPMENT_ID');
  if (!orderId || !shipmentId) {
    return null;
  }
  return `${orderId}-${shipmentId}`;
}

/**
 * Shipment references for Sales Order lookup.
 * @returns {string[]}
 */
export function collectShipmentCustomerReferences(transactions) {
  const refs = new Set();
  for (const tx of transactions || []) {
    if (!isShipmentOrRefund(tx)) {
      continue;
    }
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'SHIPMENT') {
      continue;
    }
    const ref = buildShipmentCustomerReference(tx);
    if (ref) {
      refs.add(ref);
    }
  }
  return [...refs];
}

/**
 * Refund references for Credit Memo Request lookup.
 * @returns {string[]}
 */
export function collectRefundCustomerReferences(transactions) {
  const refs = new Set();
  for (const tx of transactions || []) {
    if (!isShipmentOrRefund(tx)) {
      continue;
    }
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'REFUND') {
      continue;
    }
    const orderId = extractAmazonOrderId(tx);
    if (orderId) {
      refs.add(orderId);
    }
  }
  return [...refs];
}

/**
 * @param {object} transaction — Amazon Finances transaction
 * @param {Array<{ customerReference: string }>} salesOrders
 * @param {Array<{ customerReference: string, materials: string[] }>} creditMemos
 * @returns {boolean}
 */
export function isTransactionPostedInS4(
  transaction,
  salesOrders,
  creditMemos
) {
  const type = String(transaction?.transactionType || '').toUpperCase();
  const shipmentRows = salesOrders || [];
  const refundRows = creditMemos || [];

  if (type === 'SHIPMENT') {
    const ref = buildShipmentCustomerReference(transaction);
    if (!ref) {
      return false;
    }
    return shipmentRows.some(
      (so) => normalizeRef(so.customerReference) === normalizeRef(ref)
    );
  }

  if (type === 'REFUND') {
    const orderId = extractAmazonOrderId(transaction);
    if (!orderId) {
      return false;
    }
    const skus = extractTransactionSkus(transaction).map(
      normalizeAmzSkuForMaterialMatch
    );

    return refundRows.some((so) => {
      if (normalizeRef(so.customerReference) !== normalizeRef(orderId)) {
        return false;
      }
      return multisetsEqual(skus, so.materials || []);
    });
  }

  return false;
}

/**
 * Keep Amazon transactions that are not yet represented in S/4.
 * @returns {object[]}
 */
export function filterMissingTransactions(
  transactions,
  salesOrders,
  creditMemos
) {
  return (transactions || []).filter(
    (tx) =>
      isShipmentOrRefund(tx) &&
      !isTransactionPostedInS4(tx, salesOrders, creditMemos)
  );
}

function normalizeRef(value) {
  return String(value ?? '').trim();
}

/**
 * Normalize Amazon SKU before Material comparison.
 * If the SKU has more than one hyphen, strip the last `-<segment>`.
 * Groovy equivalent:
 *   (amzSKU =~ /-/).count > 1 ? amzSKU.replaceFirst(/-[^-]*$/, "") : amzSKU
 *
 * @param {unknown} amzSku
 * @returns {string}
 */
export function normalizeAmzSkuForMaterialMatch(amzSku) {
  const sku = String(amzSku ?? '').trim();
  if (!sku) {
    return sku;
  }
  const hyphenCount = (sku.match(/-/g) || []).length;
  if (hyphenCount > 1) {
    return sku.replace(/-[^-]*$/, '');
  }
  return sku;
}

/** Case-insensitive multiset equality (counts must match). */
function multisetsEqual(left, right) {
  const a = countMap(left);
  const b = countMap(right);
  if (a.size !== b.size) {
    return false;
  }
  for (const [key, count] of a) {
    if (b.get(key) !== count) {
      return false;
    }
  }
  return true;
}

function countMap(values) {
  const map = new Map();
  for (const raw of values || []) {
    const key = String(raw ?? '').trim().toUpperCase();
    if (!key) {
      continue;
    }
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
}
