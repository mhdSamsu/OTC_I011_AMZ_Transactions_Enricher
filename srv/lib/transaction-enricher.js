'use strict';

/**
 * Composition root for listTransactions + shipping-address enrichment,
 * and for S/4HANA missing-transaction detection (delay / catch-up posting).
 */
import { getConfig } from './config.js';
import { getS4Config } from './s4-config.js';
import { LwaTokenManager } from './lwa-token-manager.js';
import { SpApiClient } from './sp-api-client.js';
import { FinancesApi } from './finances-api.js';
import { OrdersApi } from './orders-api.js';
import { OrdersReportApi } from './orders-report-api.js';
import { AddressResolver } from './address-resolver.js';
import { S4SalesOrderApi } from './s4-sales-order-api.js';
import { S4CreditMemoApi } from './s4-credit-memo-api.js';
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
} from './s4-sales-order-match.js';
import { formatTimestamp, resolveTimezone } from './timezone.js';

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
      getOrderRatePerSecond: config.spApi.getOrderRatePerSecond,
      getOrderBurst: config.spApi.getOrderBurst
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

  const { transactions: allTransactions } =
    await financesApi.listAllTransactions(params);

  let transactions = allTransactions.filter(isShipmentOrRefund);
  let s4Metrics = null;

  if (missingOnly) {
    const shipmentRefs = collectShipmentCustomerReferences(transactions);
    const refundLookup = collectRefundLookupKeys(transactions);
    const [salesOrders, creditMemos] = await Promise.all([
      s4SalesOrderApi.findByCustomerReferences(shipmentRefs),
      s4CreditMemoApi.findByCustomerReferences(refundLookup)
    ]);
    const beforeCount = transactions.length;
    transactions = filterMissingTransactions(
      transactions,
      salesOrders,
      creditMemos
    );
    s4Metrics = {
      s4ShipmentRefs: shipmentRefs.length,
      s4RefundRefs:
        refundLookup.refundIds.length + refundLookup.assignmentRefs.length,
      s4SalesOrders: salesOrders.length,
      s4CreditMemos: creditMemos.length,
      amzShipmentRefunds: beforeCount,
      missingCount: transactions.length
    };
  }

  const orderIds = transactions.map(extractAmazonOrderId).filter(Boolean);

  const { addresses: addressByOrderId, metrics } = await addressResolver.resolve(
    orderIds,
    {
      marketplaceId: params.marketplaceId,
      postedAfter: params.postedAfter,
      postedBefore: params.postedBefore,
      source: params.addressSource
    }
  );

  if (typeof options.onMetrics === 'function') {
    options.onMetrics({
      ...metrics,
      financesTransactions: allTransactions.length,
      ...(s4Metrics || {})
    });
  }

  const enriched = enrichTransactions(transactions, addressByOrderId, timeZone);
  const { deferred, released } = partitionByTransactionStatus(enriched);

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
