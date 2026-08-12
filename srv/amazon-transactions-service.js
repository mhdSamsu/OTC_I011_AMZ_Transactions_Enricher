'use strict';

import cds from '@sap/cds';
import {
  listTransactionsWithShippingAddress,
  listMissingTransactionsWithShippingAddress
} from './lib/enrich/transaction-enricher.js';

const LOG = cds.log('amazon-transactions');

/**
 * CAP adapter for AmazonTransactionsService.
 * Thin handler: validate auth is CDS/XSUAA; business logic is in
 * srv/lib/enrich/transaction-enricher.js (composition root).
 * Completion logs include address + S/4 metrics from onMetrics.
 */
export default class AmazonTransactionsService extends cds.ApplicationService {
  async init() {
    this.on('listTransactionsWithShippingAddress', (req) =>
      handleList(req, 'listTransactionsWithShippingAddress', listTransactionsWithShippingAddress)
    );

    this.on('listMissingTransactionsWithShippingAddress', (req) =>
      handleList(
        req,
        'listMissingTransactionsWithShippingAddress',
        listMissingTransactionsWithShippingAddress
      )
    );

    return super.init();
  }
}

async function handleList(req, operationName, runner) {
  const params = req.data || {};
  let addressMetrics = null;

  try {
    const result = await runner(params, {
      onMetrics: (metrics) => {
        addressMetrics = metrics;
      }
    });

    LOG.info(`${operationName} completed`, {
      request: requestParamsForLog(params),
      deferredTotal: result.deferred?.summary?.total,
      releasedTotal: result.released?.summary?.total,
      deferredShipmentCount: result.deferred?.summary?.ShipmentCount,
      deferredRefundCount: result.deferred?.summary?.RefundCount,
      releasedShipmentCount: result.released?.summary?.ShipmentCount,
      releasedRefundCount: result.released?.summary?.RefundCount,
      deferredUnavailableAddresses: result.deferred?.summary?.unavailableAddresses,
      deferredError: result.deferred?.summary?.Error,
      releasedUnavailableAddresses: result.released?.summary?.unavailableAddresses,
      releasedError: result.released?.summary?.Error,
      processStart: result.processStart,
      processEnd: result.processEnd,
      processTime: result.processTime,
      timezone: result.timezone,
      addressSource: addressMetrics?.source,
      responseDetail: addressMetrics?.responseDetail,
      addressReportUsed: addressMetrics?.reportUsed,
      addressReportFallback: addressMetrics?.reportFallback,
      addressReportFallbackCandidates: addressMetrics?.reportFallbackCandidates,
      addressReportHits: addressMetrics?.reportHits,
      addressOrdersCalls: addressMetrics?.ordersCalls,
      addressOrdersSuccesses: addressMetrics?.ordersSuccesses,
      addressOrdersErrors: addressMetrics?.ordersErrors,
      addressOrders429Count: addressMetrics?.orders429Count,
      addressOrdersSuccessesBeforeFirst429:
        addressMetrics?.ordersSuccessesBeforeFirst429,
      s4ShipmentRefs: addressMetrics?.s4ShipmentRefs,
      s4RefundRefs: addressMetrics?.s4RefundRefs,
      s4SalesOrders: addressMetrics?.s4SalesOrders,
      s4CreditMemos: addressMetrics?.s4CreditMemos,
      missingCount: addressMetrics?.missingCount
    });

    return result;
  } catch (error) {
    LOG.error(`${operationName} failed`, {
      request: requestParamsForLog(params),
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      message: sanitizeErrorMessageForLog(error),
      addressMetrics: sanitizeMetricsForLog(addressMetrics)
    });
    return mapErrorToCds(req, error);
  }
}

/** Drop order ID lists and other high-cardinality identifiers from logs. */
export function sanitizeMetricsForLog(metrics) {
  if (!metrics || typeof metrics !== 'object') {
    return null;
  }
  const { orderIds, ...rest } = metrics;
  return {
    ...rest,
    orderIdCount: Array.isArray(orderIds) ? orderIds.length : undefined
  };
}

/** Avoid logging S/4 response bodies / verbose upstream text. */
export function sanitizeErrorMessageForLog(error) {
  const code = error?.code || 'UNEXPECTED_ERROR';
  if (
    code === 'S4_API_ERROR' ||
    code === 'S4_DESTINATION_MISSING' ||
    code === 'S4_TLS_CONFIG_ERROR' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    return code;
  }
  const message = String(error?.message || '');
  if (/certificate|TLS|SSL|S\/4HANA \$batch/i.test(message)) {
    return code;
  }
  return message.slice(0, 200) || code;
}

/** Request params for completion/error logs (omit undefined). */
export function requestParamsForLog(params = {}) {
  const {
    postedAfter,
    postedBefore,
    marketplaceId,
    transactionStatus,
    relatedIdentifierName,
    relatedIdentifierValue,
    timezone,
    addressSource,
    responseDetail
  } = params;
  return Object.fromEntries(
    Object.entries({
      postedAfter,
      postedBefore,
      marketplaceId,
      transactionStatus,
      relatedIdentifierName,
      relatedIdentifierValue,
      timezone,
      addressSource,
      responseDetail
    }).filter(([, v]) => v !== undefined && v !== null && v !== '')
  );
}

function mapErrorToCds(req, error) {
  const status = error.statusCode || 500;
  const code = error.code || 'UNEXPECTED_ERROR';

  if (status === 400 || code === 'VALIDATION_ERROR') {
    return req.error(400, error.message, code);
  }
  if (status === 401 || status === 403) {
    return req.error(403, 'Not authorized to call Amazon SP-API.', code);
  }
  if (status === 429 || code === 'SP_API_RATE_LIMIT') {
    return req.error(429, 'Amazon SP-API rate limit exceeded. Retry later.', code);
  }
  if (status === 504 || code === 'REPORT_TIMEOUT') {
    return req.error(504, 'Amazon orders report was not ready in time. Retry later.', code);
  }
  if (code === 'S4_DESTINATION_MISSING' || code === 'S4_API_ERROR') {
    return req.error(502, 'Upstream S/4HANA call failed.', code);
  }
  if (code === 'S4_TLS_CONFIG_ERROR') {
    return req.error(502, 'Upstream S/4HANA TLS configuration is invalid.', code);
  }
  if (
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    /certificate|TLS|SSL/i.test(error.message || '')
  ) {
    return req.error(502, 'Upstream S/4HANA TLS certificate validation failed.', code);
  }

  return req.error(502, 'Upstream Amazon SP-API call failed.', code);
}
