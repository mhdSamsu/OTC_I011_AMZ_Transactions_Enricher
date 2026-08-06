'use strict';

/**
 * Match Amazon Finances Shipment / Refund transactions against S/4HANA.
 *
 * Shipment source: Sales Order
 * Refund source:   Credit Memo Request
 *
 * Refund is posted when either:
 *   PurchaseOrderByCustomer = REFUND_ID
 *   OR (Material matches SKU AND AssignmentReference = OrderID without hyphens)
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
 * Refund lookup keys for Credit Memo Request $filter.
 * @returns {{ refundIds: string[], assignmentRefs: string[] }}
 */
export function collectRefundLookupKeys(transactions) {
  const refundIds = new Set();
  const assignmentRefs = new Set();
  for (const tx of transactions || []) {
    if (!isShipmentOrRefund(tx)) {
      continue;
    }
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'REFUND') {
      continue;
    }
    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID');
    if (refundId) {
      refundIds.add(refundId);
    }
    const orderId = extractAmazonOrderId(tx);
    const assignment = normalizeOrderIdForAssignment(orderId);
    if (assignment) {
      assignmentRefs.add(assignment);
    }
  }
  return {
    refundIds: [...refundIds],
    assignmentRefs: [...assignmentRefs]
  };
}

/**
 * @returns {string[]} REFUND_ID values (for metrics / tests). Prefer collectRefundLookupKeys.
 */
export function collectRefundCustomerReferences(transactions) {
  return collectRefundLookupKeys(transactions).refundIds;
}

/**
 * OrderID with hyphens removed (AssignmentReference form).
 * e.g. `112-2766703-1949010` → `11227667031949010`
 * @param {unknown} orderId
 * @returns {string}
 */
export function normalizeOrderIdForAssignment(orderId) {
  return String(orderId ?? '').replace(/-/g, '').trim();
}

/**
 * @param {object} transaction — Amazon Finances transaction
 * @param {Array<{ customerReference: string }>} salesOrders
 * @param {Array<{ customerReference?: string, assignmentReference?: string, materials?: string[] }>} creditMemos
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
    const orderId = extractAmazonOrderId(transaction);
    const assignmentKey = normalizeOrderIdForAssignment(orderId);
    const skus = extractTransactionSkus(transaction).map(
      normalizeAmzSkuForMaterialMatch
    );
    const skuSet = new Set(
      skus.map((s) => s.toUpperCase()).filter(Boolean)
    );

    if (!refundId && !assignmentKey) {
      return false;
    }

    return refundRows.some((cm) => {
      // PurchaseOrderByCustomer eq REFUND_ID
      if (
        refundId &&
        normalizeRef(cm.customerReference) === normalizeRef(refundId)
      ) {
        return true;
      }
      // Material eq SKU and AssignmentReference eq OrderID-without-hyphens
      if (
        assignmentKey &&
        normalizeRef(cm.assignmentReference) === assignmentKey &&
        materialsOverlap(skuSet, cm.materials || [])
      ) {
        return true;
      }
      return false;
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

/** True when any Amazon SKU appears in the credit-memo Material list. */
function materialsOverlap(skuSet, materials) {
  if (!skuSet || skuSet.size === 0) {
    return false;
  }
  for (const raw of materials || []) {
    const key = String(raw ?? '').trim().toUpperCase();
    if (key && skuSet.has(key)) {
      return true;
    }
  }
  return false;
}
