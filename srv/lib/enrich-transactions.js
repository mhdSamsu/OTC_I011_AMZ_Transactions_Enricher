'use strict';

/**
 * Extract Amazon order IDs and merge shipping addresses onto Finances transactions.
 * Original transaction fields are preserved; only shippingAddress / postedDate are enriched.
 */

import { formatTimestamp } from './timezone.js';

const ORDER_ID_NAME = 'ORDER_ID';
const ALLOWED_TRANSACTION_TYPES = new Set(['SHIPMENT', 'REFUND']);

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
 * Absolute currency amount from the transaction header.
 * @returns {number|null}
 */
export function extractTotalAmount(transaction) {
  const raw =
    transaction?.totalAmount?.currencyAmount ??
    transaction?.totalAmount?.CurrencyAmount ??
    null;
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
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
export function isDeferredReleasedTransaction(transaction) {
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
 */
export function enrichTransactions(transactions, addressByOrderId, timeZone) {
  return transactions.map((tx) => {
    const orderId = extractAmazonOrderId(tx);
    const enrichment = orderId ? addressByOrderId.get(orderId) : null;

    return {
      ...tx,
      postedDate: formatPostedDate(tx.postedDate, timeZone),
      shippingAddress: {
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
      }
    };
  });
}

function formatPostedDate(value, timeZone) {
  if (value === undefined || value === null || value === '') {
    return value ?? null;
  }
  return formatTimestamp(value, timeZone) ?? value;
}
