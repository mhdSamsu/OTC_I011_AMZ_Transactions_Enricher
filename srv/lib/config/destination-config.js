'use strict';

/**
 * Load Amazon SP-API / LWA settings from BTP Destination "Amazon_SP_API".
 *
 * Destination shape:
 * - Authentication: BasicAuthentication (User = LWA client id, Password = LWA secret)
 * - Additional properties: REFRESH_TOKEN, REGION; optional TIMEZONE and SP_API_* tuning
 *
 * Values resolve as: Destination property → process.env → built-in default.
 */
import { getDestination } from '@sap-cloud-sdk/connectivity';
import { resolveTimezone } from '../enrich/timezone.js';

const REGION_ENDPOINTS = {
  NA: 'https://sellingpartnerapi-na.amazon.com',
  EU: 'https://sellingpartnerapi-eu.amazon.com',
  FE: 'https://sellingpartnerapi-fe.amazon.com'
};

const DEFAULT_DESTINATION_NAME = 'Amazon_SP_API';

/**
 * @param {string} [destinationName]
 */
export async function loadConfigFromDestination(
  destinationName = process.env.SP_API_DESTINATION || DEFAULT_DESTINATION_NAME
) {
  const destination = await getDestination({ destinationName });
  if (!destination) {
    throw new Error(
      `BTP destination '${destinationName}' was not found. ` +
        `Create HTTP destination Amazon_SP_API (BasicAuthentication + REFRESH_TOKEN / REGION).`
    );
  }

  const props = destination.originalProperties || {};
  const prop = (...keys) => firstNonEmpty(props, destination, keys);
  const cfg = (key, fallback) => prop(key) || process.env[key] || fallback;

  const region = (
    prop('REGION', 'SP_API_REGION') ||
    regionFromUrl(destination.url) ||
    'NA'
  ).toUpperCase();

  const endpoint = normalizeEndpoint(destination.url) || REGION_ENDPOINTS[region];

  if (!endpoint || !REGION_ENDPOINTS[region]) {
    throw new Error(
      `Unsupported REGION '${region}' on destination '${destinationName}'. Use NA, EU, or FE.`
    );
  }

  const clientId = prop('username', 'User', 'LWA_CLIENT_ID', 'clientId');
  const clientSecret = prop('password', 'Password', 'LWA_CLIENT_SECRET', 'clientSecret');
  const refreshToken = prop('REFRESH_TOKEN', 'SP_API_REFRESH_TOKEN');

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      `Destination '${destinationName}' must provide Basic Auth user/password ` +
        `(LWA client id/secret) and additional property REFRESH_TOKEN.`
    );
  }

  const timezone = resolveTimezone(
    prop('TIMEZONE', 'SP_API_TIMEZONE') || process.env.TIMEZONE || process.env.SP_API_TIMEZONE
  );

  return {
    timezone,
    lwa: {
      tokenUrl: prop('LWA_TOKEN_URL') || 'https://api.amazon.com/auth/o2/token',
      clientId,
      clientSecret,
      refreshToken
    },
    spApi: {
      region,
      endpoint,
      userAgent:
        cfg(
          'SP_API_USER_AGENT',
          'OTC_I011_AMZ_Transactions_Enricher/1.0 (Language=Node.js; Platform=SAP-BTP-CAP)'
        ),
      ordersPath: cfg('SP_API_ORDERS_PATH', '/orders/2026-01-01/orders'),
      financesTransactionsPath: cfg(
        'SP_API_FINANCES_TRANSACTIONS_PATH',
        '/finances/2024-06-19/transactions'
      ),
      // Proactive getOrder cool-down: pause after N calls, wait ordersRetryWaitMs.
      // Real exhausted 429 resets the N-counter (see OrdersApi).
      maxOrdersCallsBeforeWait: Number(
        cfg('SP_API_ORDERS_MAX_CALLS_BEFORE_WAIT', '800')
      ),
      // Fixed wait for getOrder retries and for the max-calls pause (ms).
      ordersRetryWaitMs: Number(cfg('SP_API_ORDERS_RETRY_WAIT_MS', '60000')),
      maxRetries: Number(cfg('SP_API_MAX_RETRIES', '3')),
      requestTimeoutMs: Number(cfg('SP_API_TIMEOUT_MS', '30000')),
      maxTransactionPages: Number(cfg('SP_API_MAX_TRANSACTION_PAGES', '500')),
      report: {
        reportType: cfg(
          'SP_API_ORDERS_REPORT_TYPE',
          'GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL'
        ),
        createReportPath: cfg('SP_API_CREATE_REPORT_PATH', '/reports/2021-06-30/reports'),
        reportDocumentPath: cfg(
          'SP_API_REPORT_DOCUMENT_PATH',
          '/reports/2021-06-30/documents'
        ),
        createRatePerSecond: Number(cfg('SP_API_CREATE_REPORT_RATE', '0.0167')),
        createBurst: Number(cfg('SP_API_CREATE_REPORT_BURST', '15')),
        documentRatePerSecond: Number(cfg('SP_API_REPORT_DOCUMENT_RATE', '0.0167')),
        documentBurst: Number(cfg('SP_API_REPORT_DOCUMENT_BURST', '15')),
        pollIntervalMs: Number(cfg('SP_API_REPORT_POLL_INTERVAL_MS', '5000')),
        pollTimeoutMs: Number(cfg('SP_API_REPORT_POLL_TIMEOUT_MS', '300000')),
        maxDocumentBytes: Number(cfg('SP_API_REPORT_MAX_BYTES', String(64 * 1024 * 1024))),
        maxDecompressedBytes: Number(
          cfg('SP_API_REPORT_MAX_DECOMPRESSED_BYTES', String(64 * 1024 * 1024))
        ),
        lookbackMs: Number(cfg('SP_API_REPORT_LOOKBACK_MINUTES', '120')) * 60 * 1000,
        lookaheadMs: Number(cfg('SP_API_REPORT_LOOKAHEAD_MINUTES', '15')) * 60 * 1000
      }
    }
  };
}

function firstNonEmpty(props, destination, keys) {
  for (const key of keys) {
    const fromProps = props[key];
    if (fromProps !== undefined && fromProps !== null && String(fromProps) !== '') {
      return String(fromProps);
    }
    const fromDest = destination[key];
    if (fromDest !== undefined && fromDest !== null && String(fromDest) !== '') {
      return String(fromDest);
    }
  }
  return undefined;
}

function normalizeEndpoint(url) {
  if (!url) {
    return null;
  }
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function regionFromUrl(url) {
  if (!url) {
    return null;
  }
  const lower = String(url).toLowerCase();
  if (lower.includes('sellingpartnerapi-eu')) {
    return 'EU';
  }
  if (lower.includes('sellingpartnerapi-fe')) {
    return 'FE';
  }
  if (lower.includes('sellingpartnerapi-na')) {
    return 'NA';
  }
  return null;
}
