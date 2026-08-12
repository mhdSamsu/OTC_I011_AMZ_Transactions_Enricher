'use strict';

/**
 * Validate listTransactions / listMissing query parameters before calling Amazon.
 * Mirrors SP-API rules so callers get early CAP errors (400) instead of SP-API noise.
 * Also normalizes addressSource (default orders) and responseDetail (default slim).
 * Date-times without an offset use the request timezone when provided; else UTC.
 */

import { parseDateTime } from './timezone.js';
import {
  ADDRESS_SOURCES,
  isValidAddressSource,
  normalizeAddressSource
} from '../address/address-resolver.js';
import {
  RESPONSE_DETAILS,
  isValidResponseDetail,
  normalizeResponseDetail
} from './enrich-transactions.js';

const TRANSACTION_STATUSES = new Set(['DEFERRED', 'RELEASED']);
const RELATED_IDENTIFIER_NAMES = new Set(['ORDER_ID', 'FINANCIAL_EVENT_GROUP_ID']);
const MAX_RANGE_DAYS = 180;

/**
 * @param {object} params
 * @param {{ timeZone?: string|null }} [options]
 */
export function validateListTransactionsParams(params = {}, options = {}) {
  const timeZone = options.timeZone || null;
  const {
    postedAfter,
    postedBefore,
    marketplaceId,
    transactionStatus,
    relatedIdentifierName,
    relatedIdentifierValue,
    addressSource,
    responseDetail
  } = params;

  const hasRelatedFilter = Boolean(relatedIdentifierName || relatedIdentifierValue);

  if (hasRelatedFilter) {
    if (!relatedIdentifierName || !relatedIdentifierValue) {
      throw validationError(
        'relatedIdentifierName and relatedIdentifierValue must be provided together.'
      );
    }
    if (!RELATED_IDENTIFIER_NAMES.has(relatedIdentifierName)) {
      throw validationError(
        `relatedIdentifierName must be one of: ${[...RELATED_IDENTIFIER_NAMES].join(', ')}`
      );
    }
  }

  if (!postedAfter && !hasRelatedFilter) {
    throw validationError(
      'postedAfter is required when relatedIdentifierName/Value are not provided.'
    );
  }

  const after = postedAfter ? parseIsoDate(postedAfter, 'postedAfter', timeZone) : null;
  const before = postedBefore ? parseIsoDate(postedBefore, 'postedBefore', timeZone) : null;

  if (after && before && before <= after) {
    throw validationError('postedBefore must be later than postedAfter.');
  }

  if (after && before) {
    const dayMs = 24 * 60 * 60 * 1000;
    if ((before - after) / dayMs > MAX_RANGE_DAYS) {
      throw validationError(
        `postedAfter and postedBefore must be at most ${MAX_RANGE_DAYS} days apart.`
      );
    }
  }

  // Amazon requires timestamps more than two minutes in the past
  const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
  if (after && after.getTime() > twoMinutesAgo) {
    throw validationError('postedAfter must be more than two minutes before the request time.');
  }
  if (before && before.getTime() > twoMinutesAgo) {
    throw validationError('postedBefore must be more than two minutes before the request time.');
  }

  if (transactionStatus && !TRANSACTION_STATUSES.has(transactionStatus)) {
    throw validationError(
      `transactionStatus must be one of: ${[...TRANSACTION_STATUSES].join(', ')}`
    );
  }

  if (marketplaceId && !/^[A-Z0-9]{10,20}$/i.test(marketplaceId)) {
    throw validationError('marketplaceId format looks invalid.');
  }

  if (!isValidAddressSource(addressSource)) {
    throw validationError(
      `addressSource must be one of: ${Object.values(ADDRESS_SOURCES).join(', ')}`
    );
  }

  if (!isValidResponseDetail(responseDetail)) {
    throw validationError(
      `responseDetail must be one of: ${Object.values(RESPONSE_DETAILS).join(', ')}`
    );
  }

  return {
    // Amazon listTransactions expects UTC instants
    postedAfter: after ? after.toISOString() : undefined,
    postedBefore: before ? before.toISOString() : undefined,
    marketplaceId: marketplaceId || undefined,
    transactionStatus: transactionStatus || undefined,
    relatedIdentifierName: relatedIdentifierName || undefined,
    relatedIdentifierValue: relatedIdentifierValue || undefined,
    addressSource: normalizeAddressSource(addressSource),
    responseDetail: normalizeResponseDetail(responseDetail)
  };
}

function parseIsoDate(value, field, timeZone) {
  const date = parseDateTime(value, timeZone);
  if (Number.isNaN(date.getTime())) {
    throw validationError(
      `${field} must be a valid ISO 8601 date-time` +
        (timeZone
          ? ` (offset optional; without offset uses ${timeZone}).`
          : ' (offset optional; without offset treated as UTC).')
    );
  }
  return date;
}

function validationError(message) {
  return Object.assign(new Error(message), {
    statusCode: 400,
    code: 'VALIDATION_ERROR'
  });
}
