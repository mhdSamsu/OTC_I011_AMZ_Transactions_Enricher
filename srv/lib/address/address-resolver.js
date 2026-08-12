'use strict';

/**
 * Resolves shipping addresses for Finances ORDER_IDs.
 *
 * Strategies (request param `addressSource`):
 * - orders — getOrder first; one XML/flat orders report for misses (default)
 * - report — Reports API only (no getOrder); requires postedAfter + marketplaceId
 *
 * Default `orders` soft-fallback rules:
 * - At most one report per request (batched for all misses, not per order)
 * - Candidates: getOrder status UNAVAILABLE or ERROR
 * - Skipped (silently keeps getOrder results) when reportApi is unset, or when
 *   postedAfter / marketplaceId is missing (report create needs both)
 * - Report failure does not fail the request — getOrder statuses are kept
 *
 * Window: Finances postedAfter/postedBefore → Reports dataStart/dataEnd via
 * buildReportWindow (lookback/lookahead pad; end at least ~2 min in the past).
 */
const DEFAULT_LOOKBACK_MS = 2 * 60 * 60 * 1000;
const DEFAULT_LOOKAHEAD_MS = 15 * 60 * 1000;
/** Amazon rejects report end times that are not at least ~2 minutes in the past. */
const MIN_END_AGE_MS = 2 * 60 * 1000;

export const ADDRESS_SOURCES = Object.freeze({
  ORDERS: 'orders',
  REPORT: 'report'
});

const ADDRESS_SOURCE_VALUES = new Set(Object.values(ADDRESS_SOURCES));

export class AddressResolver {
  #ordersApi;
  #reportApi;
  #lookbackMs;
  #lookaheadMs;

  /**
   * @param {{
   *   ordersApi: import('../amazon/orders-api.js').OrdersApi,
   *   reportApi?: import('../amazon/orders-report-api.js').OrdersReportApi|null,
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

    if (source === ADDRESS_SOURCES.REPORT) {
      if (!this.#reportApi) {
        throw Object.assign(new Error('Orders report API is not configured'), {
          statusCode: 500,
          code: 'REPORT_NOT_CONFIGURED'
        });
      }
      if (!options.postedAfter || !options.marketplaceId) {
        throw Object.assign(
          new Error('postedAfter and marketplaceId are required when addressSource=report'),
          { statusCode: 400, code: 'VALIDATION_ERROR' }
        );
      }
      return this.#resolveViaReport(uniqueIds, options, metrics);
    }

    // Default: getOrder first, then one batched report for misses.
    const { addresses } = await this.#resolveViaOrders(uniqueIds, metrics);
    await this.#fillMissesFromReport(addresses, uniqueIds, options, metrics);
    return { addresses, metrics };
  }

  /**
   * One report for all getOrder misses.
   * No-op when reportApi / postedAfter / marketplaceId is missing, or when
   * every order already resolved — callers keep existing Map entries.
   */
  async #fillMissesFromReport(addresses, uniqueIds, options, metrics) {
    // Soft skip: without marketplaceId or postedAfter we cannot createReport.
    if (!this.#reportApi || !options.postedAfter || !options.marketplaceId) {
      return;
    }

    const missingIds = uniqueIds.filter((orderId) => needsReportFallback(addresses.get(orderId)));
    if (missingIds.length === 0) {
      return;
    }

    metrics.reportFallbackCandidates = missingIds.length;
    const startedAt = Date.now();

    try {
      const window = buildReportWindow(options, {
        lookbackMs: this.#lookbackMs,
        lookaheadMs: this.#lookaheadMs
      });
      const report = await this.#reportApi.fetchAddressIndex({
        ...window,
        marketplaceIds: [options.marketplaceId],
        neededOrderIds: missingIds
      });

      metrics.reportUsed = true;
      metrics.reportFallback = true;
      metrics.reportId = report.reportId;
      metrics.reportStatus = report.processingStatus;
      metrics.reportRows = report.rowCount;
      metrics.reportBytes = report.bytes;
      metrics.reportMs += Date.now() - startedAt;

      for (const orderId of missingIds) {
        const address = report.addresses.get(orderId);
        if (!address || !hasAnyValue(address)) {
          continue;
        }
        metrics.reportHits += 1;
        addresses.set(orderId, {
          status: 'RESOLVED',
          address,
          message: null
        });
      }
    } catch (error) {
      metrics.reportMs += Date.now() - startedAt;
      metrics.reportError = error.code || 'REPORT_FAILED';
      // Soft fallback: do not throw — leave getOrder UNAVAILABLE/ERROR as-is.
    }
  }

  async #resolveViaReport(uniqueIds, options, metrics) {
    const addresses = new Map();
    const startedAt = Date.now();

    try {
      const window = buildReportWindow(options, {
        lookbackMs: this.#lookbackMs,
        lookaheadMs: this.#lookaheadMs
      });
      const report = await this.#reportApi.fetchAddressIndex({
        ...window,
        marketplaceIds: [options.marketplaceId],
        neededOrderIds: uniqueIds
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
      throw error;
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
    const { addresses, stats } = await this.#ordersApi.getShippingAddressesByOrderIds(
      orderIds
    );

    metrics.ordersLookups += orderIds.length;
    metrics.ordersCalls += stats.ordersCalls ?? orderIds.length;
    metrics.ordersSuccesses += stats.ordersSuccesses;
    metrics.ordersErrors += stats.ordersErrors;
    metrics.orders429Count += stats.orders429Count;
    metrics.ordersMaxCallWaits =
      (metrics.ordersMaxCallWaits || 0) + (stats.ordersMaxCallWaits || 0);
    if (
      stats.ordersSuccessesBeforeFirst429 !== null &&
      metrics.ordersSuccessesBeforeFirst429 === null
    ) {
      metrics.ordersSuccessesBeforeFirst429 = stats.ordersSuccessesBeforeFirst429;
    }
    metrics.ordersMs += Date.now() - startedAt;

    return { addresses, metrics };
  }
}

function needsReportFallback(entry) {
  if (!entry) {
    return true;
  }
  // Address missing from getOrder, or getOrder failed (e.g. 429) — try report once.
  return entry.status === 'UNAVAILABLE' || entry.status === 'ERROR';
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
    return ADDRESS_SOURCES.ORDERS;
  }
  const value = String(source).trim().toLowerCase();
  return ADDRESS_SOURCE_VALUES.has(value)
    ? value
    : ADDRESS_SOURCES.ORDERS;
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
    reportFallback: false,
    reportFallbackCandidates: 0,
    reportId: null,
    reportStatus: null,
    reportRows: 0,
    reportBytes: 0,
    reportMs: 0,
    reportHits: 0,
    reportError: null,
    ordersLookups: 0,
    ordersCalls: 0,
    ordersSuccesses: 0,
    ordersErrors: 0,
    orders429Count: 0,
    ordersSuccessesBeforeFirst429: null,
    ordersMaxCallWaits: 0,
    ordersMs: 0
  };
}

function hasAnyValue(address) {
  return Boolean(address?.city || address?.stateOrRegion || address?.countryCode);
}
