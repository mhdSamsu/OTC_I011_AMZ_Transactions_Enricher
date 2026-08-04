'use strict';

/**
 * Composition root for listTransactions + shipping-address enrichment.
 */
import { getConfig } from './config.js';
import { LwaTokenManager } from './lwa-token-manager.js';
import { SpApiClient } from './sp-api-client.js';
import { FinancesApi } from './finances-api.js';
import { OrdersApi } from './orders-api.js';
import { OrdersReportApi } from './orders-report-api.js';
import { AddressResolver, ADDRESS_SOURCES } from './address-resolver.js';
import { validateListTransactionsParams } from './validate-params.js';
import {
  enrichTransactions,
  extractAmazonOrderId,
  isShipmentOrRefund,
  partitionByTransactionStatus,
  summarizeTransactionGroup
} from './enrich-transactions.js';
import { formatTimestamp, resolveTimezone } from './timezone.js';

/** Process-wide service graph (destination config + SP-API clients). */
let shared;

function createServices() {
  return getConfig().then((config) => {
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
      getOrderRatePerSecond: config.spApi.getOrderRatePerSecond,
      getOrderBurst: config.spApi.getOrderBurst
    });

    const reportConfig = config.spApi.report || {};
    const addressSource = config.spApi.addressSource || ADDRESS_SOURCES.REPORT_THEN_ORDERS;
    const reportApi =
      addressSource === ADDRESS_SOURCES.ORDERS
        ? null
        : new OrdersReportApi(client, reportConfig);

    return {
      timezone: config.timezone || null,
      financesApi: new FinancesApi(client, {
        maxPages: config.spApi.maxTransactionPages,
        financesTransactionsPath: config.spApi.financesTransactionsPath
      }),
      addressResolver: new AddressResolver({
        ordersApi,
        reportApi,
        source: addressSource,
        reportLookbackMs: reportConfig.lookbackMs,
        reportLookaheadMs: reportConfig.lookaheadMs
      })
    };
  });
}

async function getServices() {
  if (!shared) {
    shared = createServices();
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
  const processStartMs = Date.now();
  const { financesApi, addressResolver, timezone: configuredTimezone } =
    await getServices();
  const timeZone = resolveRequestTimezone(rawParams || {}, configuredTimezone);
  const processStart = formatTimestamp(processStartMs, timeZone);

  const params = validateListTransactionsParams(rawParams, { timeZone });
  const summaryPeriod = {
    postedAfter: params.postedAfter ? formatTimestamp(params.postedAfter, timeZone) : null,
    postedBefore: params.postedBefore ? formatTimestamp(params.postedBefore, timeZone) : null
  };

  const { transactions: allTransactions } =
    await financesApi.listAllTransactions(params);

  const transactions = allTransactions.filter(isShipmentOrRefund);
  const orderIds = transactions.map(extractAmazonOrderId).filter(Boolean);

  const { addresses: addressByOrderId, metrics } = await addressResolver.resolve(orderIds, {
    marketplaceId: params.marketplaceId,
    postedAfter: params.postedAfter,
    postedBefore: params.postedBefore
  });

  if (typeof options.onMetrics === 'function') {
    options.onMetrics({ ...metrics, financesTransactions: allTransactions.length });
  }

  const enriched = enrichTransactions(transactions, addressByOrderId, timeZone);
  const { deferred, released } = partitionByTransactionStatus(enriched);

  const processEndMs = Date.now();

  return {
    deferred: summarizeTransactionGroup(deferred, summaryPeriod),
    released: summarizeTransactionGroup(released, summaryPeriod),
    timezone: timeZone,
    processStart,
    processEnd: formatTimestamp(processEndMs, timeZone),
    processTime: `${processEndMs - processStartMs}ms`
  };
}
