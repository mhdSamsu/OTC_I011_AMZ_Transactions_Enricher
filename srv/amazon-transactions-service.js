'use strict';

import cds from '@sap/cds';
import {
  listTransactionsWithShippingAddress,
  listMissingTransactionsWithShippingAddress
} from './lib/transaction-enricher.js';

const LOG = cds.log('amazon-transactions');

/**
 * CAP adapter for AmazonTransactionsService.
 * Auth: CDS @requires + XSUAA. Business logic lives under srv/lib/.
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
  const memoryBefore = snapshotMemory();
  let addressMetrics = null;

  try {
    const result = await runner(req.data || {}, {
      onMetrics: (metrics) => {
        addressMetrics = metrics;
        LOG.info(`${operationName} metrics`, metrics);
      }
    });
    const memoryAfter = snapshotMemory();

    LOG.info(`${operationName} completed`, {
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
      addressReportUsed: addressMetrics?.reportUsed,
      addressReportHits: addressMetrics?.reportHits,
      addressOrdersCalls: addressMetrics?.ordersCalls,
      s4ShipmentRefs: addressMetrics?.s4ShipmentRefs,
      s4RefundRefs: addressMetrics?.s4RefundRefs,
      s4SalesOrders: addressMetrics?.s4SalesOrders,
      s4CreditMemos: addressMetrics?.s4CreditMemos,
      missingCount: addressMetrics?.missingCount,
      memoryBefore,
      memoryAfter,
      memoryDelta: diffMemory(memoryBefore, memoryAfter)
    });

    return result;
  } catch (error) {
    const memoryAfter = snapshotMemory();
    LOG.error(`${operationName} failed`, {
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      message: error.message,
      addressMetrics,
      memoryBefore,
      memoryAfter,
      memoryDelta: diffMemory(memoryBefore, memoryAfter)
    });
    return mapErrorToCds(req, error);
  }
}

/** Process memory snapshot for diagnostics (MB, one decimal). */
function snapshotMemory() {
  const m = process.memoryUsage();
  return {
    rssMB: bytesToMb(m.rss),
    heapUsedMB: bytesToMb(m.heapUsed),
    heapTotalMB: bytesToMb(m.heapTotal),
    externalMB: bytesToMb(m.external)
  };
}

function diffMemory(before, after) {
  return {
    rssMB: round1(after.rssMB - before.rssMB),
    heapUsedMB: round1(after.heapUsedMB - before.heapUsedMB),
    heapTotalMB: round1(after.heapTotalMB - before.heapTotalMB),
    externalMB: round1(after.externalMB - before.externalMB)
  };
}

function bytesToMb(bytes) {
  return round1(bytes / (1024 * 1024));
}

function round1(n) {
  return Math.round(n * 10) / 10;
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
    return req.error(502, 'Upstream S/4HANA sales-order call failed.', code);
  }
  if (
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    /certificate|TLS|SSL/i.test(error.message || '')
  ) {
    return req.error(
      502,
      'S/4HANA TLS certificate validation failed. For local IP/hostname mismatch, set TrustAll=true on S4HANA_SALES (or S4_TRUST_ALL=true). Prefer the hostname that matches the server certificate.',
      code
    );
  }

  return req.error(502, 'Upstream Amazon SP-API call failed.', code);
}
