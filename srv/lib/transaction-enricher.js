'use strict';

/**
 * Composition root for the enrichment use-case.
 * Keeps the CAP handler thin and unit-testable.
 */
import { getConfig } from './config.js';
import { LwaTokenManager } from './lwa-token-manager.js';
import { SpApiClient } from './sp-api-client.js';
import { FinancesApi } from './finances-api.js';
import { OrdersApi } from './orders-api.js';
import { validateListTransactionsParams } from './validate-params.js';
import {
  enrichTransactions,
  extractAmazonOrderId,
  isShipmentOrRefund,
  partitionByTransactionStatus,
  summarizeTransactionGroup
} from './enrich-transactions.js';
import { formatTimestamp, resolveTimezone } from './timezone.js';

let shared;

function createServices() {
  // getConfig is async (destination lookup)
  return getConfig().then((config) => {
    const tokenManager = new LwaTokenManager(config.lwa);
    const client = new SpApiClient({
      endpoint: config.spApi.endpoint,
      userAgent: config.spApi.userAgent,
      tokenManager,
      maxRetries: config.spApi.maxRetries,
      timeoutMs: config.spApi.requestTimeoutMs
    });

    return {
      timezone: config.timezone || null,
      financesApi: new FinancesApi(client, {
        maxPages: config.spApi.maxTransactionPages,
        financesTransactionsPath: config.spApi.financesTransactionsPath
      }),
      ordersApi: new OrdersApi(client, {
        ordersPath: config.spApi.ordersPath,
        getOrderRatePerSecond: config.spApi.getOrderRatePerSecond,
        getOrderBurst: config.spApi.getOrderBurst
      })
    };
  });
}

async function getServices() {
  if (!shared) {
    // Cache the promise so concurrent callers share one destination lookup
    shared = createServices();
  }
  return shared;
}

/**
 * Exposed for tests — allows injecting mocks without env credentials.
 */
export function __setServicesForTests(services) {
  shared = services;
}

/**
 * Request timezone wins when provided; else config/env; else null (UTC format).
 */
function resolveRequestTimezone(rawParams, configuredTimezone) {
  const fromRequest = rawParams?.timezone ?? rawParams?.timeZone;
  if (fromRequest !== undefined && fromRequest !== null && String(fromRequest).trim() !== '') {
    return resolveTimezone(fromRequest);
  }
  return resolveTimezone(configuredTimezone);
}

export async function listTransactionsWithShippingAddress(rawParams) {
  const processStartMs = Date.now();
  const { financesApi, ordersApi, timezone: configuredTimezone } = await getServices();
  const timeZone = resolveRequestTimezone(rawParams || {}, configuredTimezone);
  const processStart = formatTimestamp(processStartMs, timeZone);

  const params = validateListTransactionsParams(rawParams, { timeZone });
  const summaryPeriod = {
    postedAfter: params.postedAfter ? formatTimestamp(params.postedAfter, timeZone) : null,
    postedBefore: params.postedBefore ? formatTimestamp(params.postedBefore, timeZone) : null
  };

  // Follow Amazon nextToken until all pages are collected.
  const { transactions: allTransactions } =
    await financesApi.listAllTransactions(params);

  // Only enrich Shipment and Refund; skip all other Finances transaction types.
  const transactions = allTransactions.filter(isShipmentOrRefund);

  const orderIds = transactions
    .map(extractAmazonOrderId)
    .filter(Boolean);

  const addressByOrderId = await ordersApi.getShippingAddressesByOrderIds(orderIds, {
    marketplaceId: params.marketplaceId
  });
  const enriched = enrichTransactions(transactions, addressByOrderId, timeZone);
  const { deferred, released } = partitionByTransactionStatus(enriched);

  const processEndMs = Date.now();
  const processEnd = formatTimestamp(processEndMs, timeZone);
  const processTimeMs = processEndMs - processStartMs;

  return {
    deferred: summarizeTransactionGroup(deferred, summaryPeriod),
    released: summarizeTransactionGroup(released, summaryPeriod),
    timezone: timeZone,
    processStart,
    processEnd,
    processTime: `${processTimeMs}ms`
  };
}
