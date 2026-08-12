'use strict';

/**
 * Match Amazon Finances Shipment / Refund transactions against S/4HANA.
 *
 * | Amazon type | S/4 source            | Match key                                      |
 * |-------------|-----------------------|------------------------------------------------|
 * | SHIPMENT    | Sales Order           | CustomerReference = `{ORDER_ID}-{SHIPMENT_ID}` |
 * | REFUND      | Credit Memo Request   | PurchaseOrderByCustomer = `REFUND_ID`          |
 *
 * Rows missing the required relatedIdentifiers cannot be matched and are
 * treated as not posted (isTransactionPostedInS4 → false → stay "missing").
 */

import {
  extractAmazonOrderId,
  extractRelatedIdentifier,
  isShipmentOrRefund
} from '../enrich/enrich-transactions.js';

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
 * Refund IDs for Credit Memo Request $filter (PurchaseOrderByCustomer).
 * @returns {string[]}
 */
export function collectRefundLookupKeys(transactions) {
  const refundIds = new Set();
  for (const tx of transactions || []) {
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'REFUND') {
      continue;
    }
    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID');
    if (refundId) {
      refundIds.add(refundId);
    }
  }
  return [...refundIds];
}

/**
 * @param {object} transaction — Amazon Finances transaction
 * @param {Array<{ customerReference: string }>} salesOrders
 * @param {Array<{ customerReference?: string }>} creditMemos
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
    const refundId = extractRelatedIdentifier(transaction, 'REFUND_ID');
    if (!refundId) {
      return false;
    }
    return refundRows.some(
      (cm) => normalizeRef(cm.customerReference) === normalizeRef(refundId)
    );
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
