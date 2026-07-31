'use strict';

import cds from '@sap/cds';
import { listTransactionsWithShippingAddress } from './lib/transaction-enricher.js';

const LOG = cds.log('amazon-transactions');

/**
 * CAP service handler.
 * Auth is enforced by CDS `@requires: 'AmazonTransactions.Read'` + XSUAA.
 * Business logic lives in lib/ — this file only adapts CAP ↔ use-case.
 */
export default class AmazonTransactionsService extends cds.ApplicationService {
  async init() {
    this.on('listTransactionsWithShippingAddress', async (req) => {
      const memoryBefore = snapshotMemory();

      try {
        // req.data holds unbound function parameters (OData V4)
        const result = await listTransactionsWithShippingAddress(req.data || {});
        const memoryAfter = snapshotMemory();

        LOG.info('listTransactionsWithShippingAddress completed', {
          deferredTotal: result.deferred?.summary?.total,
          releasedTotal: result.released?.summary?.total,
          deferredShipmentCount: result.deferred?.summary?.ShipmentCount,
          deferredRefundCount: result.deferred?.summary?.RefundCount,
          releasedShipmentCount: result.released?.summary?.ShipmentCount,
          releasedRefundCount: result.released?.summary?.RefundCount,
          // Never log shipping addresses / PII
          deferredUnavailableAddresses: result.deferred?.summary?.unavailableAddresses,
          deferredError: result.deferred?.summary?.Error,
          releasedUnavailableAddresses: result.released?.summary?.unavailableAddresses,
          releasedError: result.released?.summary?.Error,
          processStart: result.processStart,
          processEnd: result.processEnd,
          processTime: result.processTime,
          timezone: result.timezone,
          memoryBefore,
          memoryAfter,
          memoryDelta: diffMemory(memoryBefore, memoryAfter)
        });

        return result;
      } catch (error) {
        const memoryAfter = snapshotMemory();
        LOG.error('listTransactionsWithShippingAddress failed', {
          code: error.code || 'UNEXPECTED_ERROR',
          statusCode: error.statusCode || 500,
          message: error.message,
          memoryBefore,
          memoryAfter,
          memoryDelta: diffMemory(memoryBefore, memoryAfter)
        });
        return mapErrorToCds(req, error);
      }
    });

    return super.init();
  }
}

/**
 * Node process memory snapshot for per-call logging (MB, 1 decimal).
 * rss = resident set size; heapUsed = V8 heap in use.
 */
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

  return req.error(502, 'Upstream Amazon SP-API call failed.', code);
}
