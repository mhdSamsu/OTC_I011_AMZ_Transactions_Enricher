'use strict';

/**
 * Resolves shipping addresses for Finances ORDER_IDs.
 *
 * Strategies (request param `addressSource`):
 * - orders             — Orders getOrder only
 * - report             — Reports flat file only
 * - report-then-orders — report first; getOrder for misses (default)
 *
 * The orders report is keyed on last-updated-date, so the Finances posted
 * window is padded via buildReportWindow before createReport.
 */
const DEFAULT_LOOKBACK_MS = 2 * 60 * 60 * 1000;
const DEFAULT_LOOKAHEAD_MS = 15 * 60 * 1000;
/** Amazon rejects report end times that are not at least ~2 minutes in the past. */
const MIN_END_AGE_MS = 2 * 60 * 1000;

export const ADDRESS_SOURCES = Object.freeze({
  ORDERS: 'orders',
  REPORT: 'report',
  REPORT_THEN_ORDERS: 'report-then-orders'
});

const ADDRESS_SOURCE_VALUES = new Set(Object.values(ADDRESS_SOURCES));

export class AddressResolver {
  #ordersApi;
  #reportApi;
  #lookbackMs;
  #lookaheadMs;

  /**
   * @param {{
   *   ordersApi: import('./orders-api.js').OrdersApi,
   *   reportApi?: import('./orders-report-api.js').OrdersReportApi|null,
   *   reportLookbackMs?: number,
   *   reportLookaheadMs?: number
   * }} options
   */
  constructor({
    ordersApi,
    reportApi = null,
    reportLookbackMs = DEFAULT_LOOKBACK_MS,
    reportLookaheadMs = DEFAULT_LOOKAHEAD_MS
  }) {
    this.#ordersApi = ordersApi;
    this.#reportApi = reportApi;
    this.#lookbackMs = reportLookbackMs;
    this.#lookaheadMs = reportLookaheadMs;
  }

  /**
   * @param {string[]} orderIds
   * @param {{
   *   marketplaceId?: string,
   *   postedAfter?: string,
   *   postedBefore?: string,
   *   source?: string
   * }} options
   * @returns {Promise<{ addresses: Map<string, object>, metrics: object }>}
   */
  async resolve(orderIds, options = {}) {
    const source = normalizeAddressSource(options.source);
    const uniqueIds = [...new Set((orderIds || []).filter(Boolean))];
    const metrics = emptyMetrics(source, uniqueIds.length);

    if (uniqueIds.length === 0) {
      return { addresses: new Map(), metrics };
    }

    const canUseReport =
      this.#reportApi &&
      source !== ADDRESS_SOURCES.ORDERS &&
      Boolean(options.postedAfter) &&
      Boolean(options.marketplaceId);

    if (!canUseReport) {
      return this.#resolveViaOrders(uniqueIds, metrics);
    }

    const addresses = new Map();
    const startedAt = Date.now();

    try {
      const window = buildReportWindow(options, {
        lookbackMs: this.#lookbackMs,
        lookaheadMs: this.#lookaheadMs
      });
      const report = await this.#reportApi.fetchAddressIndex({
        ...window,
        marketplaceIds: [options.marketplaceId]
      });

      metrics.reportUsed = true;
      metrics.reportId = report.reportId;
      metrics.reportStatus = report.processingStatus;
      metrics.reportRows = report.rowCount;
      metrics.reportBytes = report.bytes;
      metrics.reportMs = Date.now() - startedAt;

      for (const orderId of uniqueIds) {
        const address = report.addresses.get(orderId);
        if (!address) {
          continue;
        }
        metrics.reportHits += 1;
        addresses.set(orderId, {
          status: hasAnyValue(address) ? 'RESOLVED' : 'UNAVAILABLE',
          address: hasAnyValue(address) ? address : null,
          message: null
        });
      }
    } catch (error) {
      metrics.reportMs = Date.now() - startedAt;
      metrics.reportError = error.code || 'REPORT_FAILED';

      // report-only: surface the failure. Otherwise fall through to getOrder.
      if (source === ADDRESS_SOURCES.REPORT) {
        throw error;
      }
      metrics.reportFallback = true;
    }

    const missing = uniqueIds.filter((orderId) => !addresses.has(orderId));

    if (missing.length && source !== ADDRESS_SOURCES.REPORT) {
      const { addresses: viaOrders } = await this.#resolveViaOrders(missing, metrics);
      for (const [orderId, entry] of viaOrders) {
        addresses.set(orderId, entry);
      }
    }

    for (const orderId of uniqueIds) {
      if (!addresses.has(orderId)) {
        addresses.set(orderId, {
          status: 'UNAVAILABLE',
          address: null,
          message: null
        });
      }
    }

    return { addresses, metrics };
  }

  async #resolveViaOrders(orderIds, metrics) {
    const startedAt = Date.now();
    const addresses = await this.#ordersApi.getShippingAddressesByOrderIds(orderIds);

    metrics.ordersLookups += orderIds.length;
    metrics.ordersCalls += orderIds.length;
    metrics.ordersMs += Date.now() - startedAt;

    return { addresses, metrics };
  }
}

/**
 * Map Finances postedAfter/postedBefore to Reports dataStartTime/dataEndTime.
 * Pads the window so orders updated slightly outside the finance period are included.
 */
export function buildReportWindow(
  { postedAfter, postedBefore },
  { lookbackMs = DEFAULT_LOOKBACK_MS, lookaheadMs = DEFAULT_LOOKAHEAD_MS } = {}
) {
  const afterMs = Date.parse(postedAfter);
  if (Number.isNaN(afterMs)) {
    throw Object.assign(new Error('postedAfter is required to build a report window'), {
      statusCode: 400,
      code: 'VALIDATION_ERROR'
    });
  }

  const beforeMs = postedBefore ? Date.parse(postedBefore) : Date.now();
  const latestAllowed = Date.now() - MIN_END_AGE_MS;

  const start = afterMs - lookbackMs;
  const end = Math.min(
    (Number.isNaN(beforeMs) ? Date.now() : beforeMs) + lookaheadMs,
    latestAllowed
  );

  return {
    dataStartTime: new Date(start).toISOString(),
    dataEndTime: new Date(Math.max(start + 1000, end)).toISOString()
  };
}

/**
 * Normalize optional request addressSource; empty falls back to default.
 * @param {unknown} source
 * @returns {string}
 */
export function normalizeAddressSource(source) {
  if (source === undefined || source === null || String(source).trim() === '') {
    return ADDRESS_SOURCES.REPORT_THEN_ORDERS;
  }
  const value = String(source).trim().toLowerCase();
  return ADDRESS_SOURCE_VALUES.has(value)
    ? value
    : ADDRESS_SOURCES.REPORT_THEN_ORDERS;
}

/**
 * @param {unknown} source
 * @returns {boolean}
 */
export function isValidAddressSource(source) {
  if (source === undefined || source === null || String(source).trim() === '') {
    return true;
  }
  return ADDRESS_SOURCE_VALUES.has(String(source).trim().toLowerCase());
}

function emptyMetrics(source, orderIds) {
  return {
    source,
    orderIds,
    reportUsed: false,
    reportId: null,
    reportStatus: null,
    reportRows: 0,
    reportBytes: 0,
    reportMs: 0,
    reportHits: 0,
    reportFallback: false,
    reportError: null,
    ordersLookups: 0,
    ordersCalls: 0,
    ordersMs: 0
  };
}

function hasAnyValue(address) {
  return Boolean(address?.city || address?.stateOrRegion || address?.countryCode);
}
