'use strict';

/**
 * Extract Amazon order IDs and merge shipping addresses onto Finances transactions.
 * Original transaction fields are preserved; only shippingAddress / postedDate are enriched.
 */

import { formatTimestamp } from './timezone.js';

const ORDER_ID_NAME = 'ORDER_ID';
const ALLOWED_TRANSACTION_TYPES = new Set(['SHIPMENT', 'REFUND']);

export function extractAmazonOrderId(transaction) {
  const identifiers = transaction?.relatedIdentifiers;
  if (!Array.isArray(identifiers)) {
    return null;
  }

  const match = identifiers.find(
    (item) =>
      item?.relatedIdentifierName === ORDER_ID_NAME ||
      item?.RelatedIdentifierName === ORDER_ID_NAME
  );

  return (
    match?.relatedIdentifierValue ||
    match?.RelatedIdentifierValue ||
    null
  );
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
 * RELEASED and DEFERRED_RELEASED are treated as released.
 */
export function isDeferredTransaction(transaction) {
  return String(transaction?.transactionStatus || '').toUpperCase() === 'DEFERRED';
}

/**
 * Split enriched transactions into deferred vs released lists.
 * @returns {{ deferred: object[], released: object[] }}
 */
export function partitionByTransactionStatus(transactions) {
  const deferred = [];
  const released = [];

  for (const tx of transactions || []) {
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
 * @param {{ postedAfter?: string, postedBefore?: string }} [period]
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
