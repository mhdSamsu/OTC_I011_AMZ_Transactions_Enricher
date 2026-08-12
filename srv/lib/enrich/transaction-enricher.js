'use strict';

/**
 * Composition root for Amazon Finances enrichment (and optional S/4 catch-up).
 *
 * Request pipeline (ops log step names in parentheses):
 *   1. Validate params (addressSource, responseDetail, timezone, …)
 *   2. Finances listTransactions — SHIPMENT/REFUND only ("Pull Transactions")
 *   3. Optional: S/4 Sales Order + Credit Memo match ("Match S/4")
 *      → keep only rows not yet posted (listMissing… operations)
 *   4. Resolve shipping addresses ("Resolve Address")
 *      → AddressResolver: getOrder, then one report for misses (default)
 *   5. Merge addresses + project slim|full payload ("Combine Address")
 *   6. Partition DEFERRED vs RELEASED and return ListTransactionsResult
 *
 * Clients are process-wide singletons (see getServices) so LWA tokens and
 * report rate limiters are shared across concurrent CAP requests.
 */
import cds from '@sap/cds';
import { getConfig } from '../config/config.js';
import { getS4Config } from '../s4/s4-config.js';
import { LwaTokenManager } from '../amazon/lwa-token-manager.js';
import { SpApiClient } from '../amazon/sp-api-client.js';
import { FinancesApi } from '../amazon/finances-api.js';
import { OrdersApi } from '../amazon/orders-api.js';
import { OrdersReportApi } from '../amazon/orders-report-api.js';
import { AddressResolver } from '../address/address-resolver.js';
import { S4SalesOrderApi } from '../s4/s4-sales-order-api.js';
import { S4CreditMemoApi } from '../s4/s4-credit-memo-api.js';
import { validateListTransactionsParams } from './validate-params.js';
import {
  enrichTransactions,
  extractAmazonOrderId,
  isShipmentOrRefund,
  partitionByTransactionStatus,
  summarizeTransactionGroup
} from './enrich-transactions.js';
import {
  collectShipmentCustomerReferences,
  collectRefundLookupKeys,
  filterMissingTransactions
} from '../s4/s4-sales-order-match.js';
import { formatTimestamp, resolveTimezone } from './timezone.js';

const LOG = cds.log('amazon-transactions');

/** Process-wide service graph (destination config + SP-API / S4 clients). */
let shared;

function createServices() {
  return Promise.all([getConfig(), getS4Config()]).then(([config, s4Config]) => {
    const tokenManager = new LwaTokenManager(config.lwa);
    const client = new SpApiClient({
      endpoint: config.spApi.endpoint,
      userAgent: config.spApi.userAgent,
      tokenManager,
      maxRetries: config.spApi.maxRetries,
      timeoutMs: config.spApi.requestTimeoutMs
    });

    const ordersApi = new OrdersApi(client, {
      ordersPath: config.spApi.ordersPath,
      maxCallsBeforeWait: config.spApi.maxOrdersCallsBeforeWait,
      retryWaitMs: config.spApi.ordersRetryWaitMs
    });

    const reportConfig = config.spApi.report || {};
    const reportApi = new OrdersReportApi(client, reportConfig);

    return {
      timezone: config.timezone || null,
      financesApi: new FinancesApi(client, {
        maxPages: config.spApi.maxTransactionPages,
        financesTransactionsPath: config.spApi.financesTransactionsPath
      }),
      addressResolver: new AddressResolver({
        ordersApi,
        reportApi,
        reportLookbackMs: reportConfig.lookbackMs,
        reportLookaheadMs: reportConfig.lookaheadMs
      }),
      s4SalesOrderApi: new S4SalesOrderApi(s4Config),
      s4CreditMemoApi: new S4CreditMemoApi(s4Config)
    };
  });
}

async function getServices() {
  if (!shared) {
    shared = createServices().catch((error) => {
      shared = null;
      throw error;
    });
  }
  return shared;
}

/** Prefer request timezone; otherwise configured / env; otherwise UTC formatting. */
function resolveRequestTimezone(rawParams, configuredTimezone) {
  const fromRequest = rawParams?.timezone ?? rawParams?.timeZone;
  if (fromRequest !== undefined && fromRequest !== null && String(fromRequest).trim() !== '') {
    return resolveTimezone(fromRequest);
  }
  return resolveTimezone(configuredTimezone);
}

/**
 * @param {object} rawParams — OData function parameters
 * @param {{ onMetrics?: (metrics: object) => void }} [options]
 */
export async function listTransactionsWithShippingAddress(rawParams, options = {}) {
  return runEnrichment(rawParams, options, { missingOnly: false });
}

/**
 * Same request / response as listTransactionsWithShippingAddress, but only
 * returns Shipment / Refund rows that are not yet posted in S/4HANA
 * (Customer Reference matching rules).
 *
 * @param {object} rawParams
 * @param {{ onMetrics?: (metrics: object) => void }} [options]
 */
export async function listMissingTransactionsWithShippingAddress(
  rawParams,
  options = {}
) {
  return runEnrichment(rawParams, options, { missingOnly: true });
}

async function runEnrichment(rawParams, options, { missingOnly }) {
  const processStartMs = Date.now();
  const {
    financesApi,
    addressResolver,
    s4SalesOrderApi,
    s4CreditMemoApi,
    timezone: configuredTimezone
  } = await getServices();
  const timeZone = resolveRequestTimezone(rawParams || {}, configuredTimezone);
  const processStart = formatTimestamp(processStartMs, timeZone);

  const params = validateListTransactionsParams(rawParams, { timeZone });
  const summaryPeriod = {
    postedAfter: params.postedAfter ? formatTimestamp(params.postedAfter, timeZone) : null,
    postedBefore: params.postedBefore ? formatTimestamp(params.postedBefore, timeZone) : null
  };

  let stepStartMs = Date.now();
  const {
    transactions,
    financesTransactionsSeen
  } = await financesApi.listAllTransactions(params, {
    keepTransaction: isShipmentOrRefund
  });
  logStepCompleted('Pull Transactions', stepStartMs, timeZone, {
    financesTransactions: financesTransactionsSeen,
    shipmentRefundCount: transactions.length,
    responseDetail: params.responseDetail
  });

  let working = transactions;
  let s4Metrics = null;

  if (missingOnly) {
    stepStartMs = Date.now();
    const shipmentRefs = collectShipmentCustomerReferences(working);
    const refundIds = collectRefundLookupKeys(working);
    const [salesOrders, creditMemos] = await Promise.all([
      s4SalesOrderApi.findByCustomerReferences(shipmentRefs),
      s4CreditMemoApi.findByCustomerReferences(refundIds)
    ]);
    const beforeCount = working.length;
    working = filterMissingTransactions(working, salesOrders, creditMemos);
    s4Metrics = {
      s4ShipmentRefs: shipmentRefs.length,
      s4RefundRefs: refundIds.length,
      s4SalesOrders: salesOrders.length,
      s4CreditMemos: creditMemos.length,
      amzShipmentRefunds: beforeCount,
      missingCount: working.length
    };
    logStepCompleted('Match S/4', stepStartMs, timeZone, s4Metrics);
  }

  const orderIds = working.map(extractAmazonOrderId).filter(Boolean);

  stepStartMs = Date.now();
  const { addresses: addressByOrderId, metrics } = await addressResolver.resolve(
    orderIds,
    {
      marketplaceId: params.marketplaceId,
      postedAfter: params.postedAfter,
      postedBefore: params.postedBefore,
      source: params.addressSource
    }
  );
  logStepCompleted('Resolve Address', stepStartMs, timeZone, {
    orderIdCount: orderIds.length,
    addressSource: metrics.source,
    ordersCalls: metrics.ordersCalls,
    ordersSuccesses: metrics.ordersSuccesses,
    ordersErrors: metrics.ordersErrors,
    orders429Count: metrics.orders429Count,
    ordersMs: metrics.ordersMs,
    reportUsed: metrics.reportUsed,
    reportFallback: metrics.reportFallback,
    reportHits: metrics.reportHits,
    reportMs: metrics.reportMs,
    reportError: metrics.reportError
  });

  if (typeof options.onMetrics === 'function') {
    options.onMetrics({
      ...metrics,
      financesTransactions: financesTransactionsSeen,
      responseDetail: params.responseDetail,
      ...(s4Metrics || {})
    });
  }

  stepStartMs = Date.now();
  const enriched = enrichTransactions(working, addressByOrderId, timeZone, {
    responseDetail: params.responseDetail
  });
  const { deferred, released } = partitionByTransactionStatus(enriched);
  logStepCompleted('Combine Address', stepStartMs, timeZone, {
    enrichedCount: enriched.length,
    deferredCount: deferred.length,
    releasedCount: released.length,
    responseDetail: params.responseDetail
  });

  const processEndMs = Date.now();

  return {
    deferred: summarizeTransactionGroup(deferred, {
      ...summaryPeriod,
      transactionStatus: 'DEFERRED'
    }),
    released: summarizeTransactionGroup(released, {
      ...summaryPeriod,
      transactionStatus: 'RELEASED'
    }),
    timezone: timeZone,
    processStart,
    processEnd: formatTimestamp(processEndMs, timeZone),
    processTime: `${processEndMs - processStartMs}ms`
  };
}

/**
 * Ops log after each pipeline stage finishes (counts + elapsed time).
 * @param {string} step
 * @param {number} startedAtMs
 * @param {string|null} timeZone
 * @param {object} [fields]
 */
function logStepCompleted(step, startedAtMs, timeZone, fields = {}) {
  const endedAtMs = Date.now();
  const elapsedMs = endedAtMs - startedAtMs;
  LOG.info(`${step} completed`, {
    ...fields,
    stepStart: formatTimestamp(startedAtMs, timeZone),
    stepEnd: formatTimestamp(endedAtMs, timeZone),
    elapsedMs,
    duration: `${elapsedMs}ms`
  });
}
