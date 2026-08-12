'use strict';

import { gunzipSync } from 'node:zlib';
import { TokenBucketRateLimiter } from './rate-limiter.js';
import { normalizeApiPath } from './api-path.js';

/**
 * Reports API 2021-06-30 — bulk shipping-address lookup via orders report.
 *
 * Default report type GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL does not
 * require an RDT; Direct-to-Consumer Shipping (Restricted) role is still required.
 * Flat-file report type remains supported via SP_API_ORDERS_REPORT_TYPE.
 *
 * Flow: createReport → poll until DONE/CANCELLED/FATAL → download document URL
 * (presigned; no LWA token) → gunzip if needed → parse XML or TSV into
 * orderId → { city, stateOrRegion, countryCode }.
 *
 * Size guards: maxDocumentBytes (compressed download) and maxDecompressedBytes
 * (after gunzip / uncompressed). Download currently buffers then checks size.
 * When neededOrderIds is set, only those IDs are kept in the Map (parse may
 * stop early once every needed id has been seen).
 *
 * @see https://developer-docs.amazon.com/sp-api/docs/report-type-values-order
 */
const DEFAULT_REPORT_TYPE = 'GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL';
const DEFAULT_CREATE_PATH = '/reports/2021-06-30/reports';
const DEFAULT_DOCUMENT_PATH = '/reports/2021-06-30/documents';

const DEFAULT_CREATE_RATE = 0.0167;
const DEFAULT_CREATE_BURST = 15;
const DEFAULT_DOCUMENT_RATE = 0.0167;
const DEFAULT_DOCUMENT_BURST = 15;
const DEFAULT_POLL_RATE = 2;
const DEFAULT_POLL_BURST = 15;

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_POLL_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** Cap after gunzip / for uncompressed payloads (defaults to compressed cap). */
const DEFAULT_MAX_DECOMPRESSED_BYTES = DEFAULT_MAX_DOCUMENT_BYTES;

const TERMINAL_STATUSES = new Set(['DONE', 'CANCELLED', 'FATAL']);

export class OrdersReportApi {
  #client;
  #reportType;
  #createPath;
  #documentPath;
  #createLimiter;
  #pollLimiter;
  #documentLimiter;
  #pollIntervalMs;
  #pollTimeoutMs;
  #maxDocumentBytes;
  #maxDecompressedBytes;
  #downloadTimeoutMs;

  constructor(
    client,
    {
      reportType = DEFAULT_REPORT_TYPE,
      createReportPath = DEFAULT_CREATE_PATH,
      reportDocumentPath = DEFAULT_DOCUMENT_PATH,
      createRatePerSecond = DEFAULT_CREATE_RATE,
      createBurst = DEFAULT_CREATE_BURST,
      pollRatePerSecond = DEFAULT_POLL_RATE,
      pollBurst = DEFAULT_POLL_BURST,
      documentRatePerSecond = DEFAULT_DOCUMENT_RATE,
      documentBurst = DEFAULT_DOCUMENT_BURST,
      pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
      pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
      maxDocumentBytes = DEFAULT_MAX_DOCUMENT_BYTES,
      maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
      downloadTimeoutMs = Number(process.env.SP_API_TIMEOUT_MS || 30000)
    } = {}
  ) {
    this.#client = client;
    this.#reportType = reportType;
    this.#createPath = normalizeApiPath(createReportPath, DEFAULT_CREATE_PATH);
    this.#documentPath = normalizeApiPath(reportDocumentPath, DEFAULT_DOCUMENT_PATH);
    this.#createLimiter = new TokenBucketRateLimiter({
      ratePerSecond: createRatePerSecond,
      burst: createBurst
    });
    this.#pollLimiter = new TokenBucketRateLimiter({
      ratePerSecond: pollRatePerSecond,
      burst: pollBurst
    });
    this.#documentLimiter = new TokenBucketRateLimiter({
      ratePerSecond: documentRatePerSecond,
      burst: documentBurst
    });
    this.#pollIntervalMs = Math.max(500, pollIntervalMs);
    this.#pollTimeoutMs = Math.max(this.#pollIntervalMs, pollTimeoutMs);
    this.#maxDocumentBytes = maxDocumentBytes;
    this.#maxDecompressedBytes = Math.max(
      1024,
      Number(maxDecompressedBytes) || DEFAULT_MAX_DECOMPRESSED_BYTES
    );
    this.#downloadTimeoutMs = Math.max(1000, Number(downloadTimeoutMs) || 30000);
  }

  /**
   * @param {{
   *   dataStartTime: string,
   *   dataEndTime?: string,
   *   marketplaceIds: string[],
   *   neededOrderIds?: Iterable<string>|Set<string>|null
   * }} window
   * @returns {Promise<{
   *   addresses: Map<string, { city: string|null, stateOrRegion: string|null, countryCode: string|null }>,
   *   reportId: string|null,
   *   processingStatus: string,
   *   rowCount: number,
   *   bytes: number
   * }>}
   */
  async fetchAddressIndex({
    dataStartTime,
    dataEndTime,
    marketplaceIds,
    neededOrderIds = null
  }) {
    const reportId = await this.#createReport({
      dataStartTime,
      dataEndTime,
      marketplaceIds
    });
    const report = await this.#waitForReport(reportId);

    // Amazon cancels order reports when the window contains no eligible data.
    if (report.processingStatus !== 'DONE' || !report.reportDocumentId) {
      if (report.processingStatus === 'CANCELLED') {
        return {
          addresses: new Map(),
          reportId,
          processingStatus: 'CANCELLED',
          rowCount: 0,
          bytes: 0
        };
      }
      throw Object.assign(
        new Error(`Orders report ${reportId} ended with status ${report.processingStatus}`),
        { statusCode: 502, code: 'REPORT_NOT_AVAILABLE' }
      );
    }

    const document = await this.#getReportDocument(report.reportDocumentId);
    const { text, bytes } = await this.#downloadDocument(document);
    const { addresses, rowCount } = parseOrdersReport(text, this.#reportType, {
      neededOrderIds
    });

    return {
      addresses,
      reportId,
      processingStatus: 'DONE',
      rowCount,
      bytes
    };
  }

  async #createReport({ dataStartTime, dataEndTime, marketplaceIds }) {
    await this.#createLimiter.acquire();

    const body = {
      reportType: this.#reportType,
      marketplaceIds
    };
    if (dataStartTime) {
      body.dataStartTime = dataStartTime;
    }
    if (dataEndTime) {
      body.dataEndTime = dataEndTime;
    }

    const response = await this.#client.post(this.#createPath, body);
    const reportId = response?.reportId || response?.payload?.reportId || null;
    if (!reportId) {
      throw Object.assign(new Error('createReport did not return a reportId'), {
        statusCode: 502,
        code: 'REPORT_CREATE_FAILED'
      });
    }
    return reportId;
  }

  async #waitForReport(reportId) {
    const deadline = Date.now() + this.#pollTimeoutMs;

    while (true) {
      await this.#pollLimiter.acquire();
      const response = await this.#client.get(`${this.#createPath}/${reportId}`);
      const report = response?.payload || response || {};
      const status = String(report.processingStatus || '').toUpperCase();

      if (TERMINAL_STATUSES.has(status)) {
        return { ...report, processingStatus: status };
      }

      if (Date.now() >= deadline) {
        throw Object.assign(
          new Error(
            `Orders report ${reportId} not ready within ${this.#pollTimeoutMs}ms (status ${status || 'UNKNOWN'})`
          ),
          { statusCode: 504, code: 'REPORT_TIMEOUT', reportId }
        );
      }

      await sleep(Math.min(this.#pollIntervalMs, Math.max(0, deadline - Date.now())));
    }
  }

  async #getReportDocument(reportDocumentId) {
    await this.#documentLimiter.acquire();
    const response = await this.#client.get(
      `${this.#documentPath}/${encodeURIComponent(reportDocumentId)}`
    );
    const document = response?.payload || response || {};
    if (!document.url) {
      throw Object.assign(new Error('getReportDocument did not return a url'), {
        statusCode: 502,
        code: 'REPORT_DOCUMENT_FAILED'
      });
    }
    return document;
  }

  /**
   * Pre-signed document URL — fetch WITHOUT the SP-API access token.
   * Forces Accept-Encoding: identity so we control gzip via gunzipSync.
   * Size is enforced after the body is buffered (maxDocumentBytes), then again
   * after decompress (maxDecompressedBytes / gunzip maxOutputLength).
   */
  async #downloadDocument(document) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#downloadTimeoutMs);
    let response;
    try {
      response = await fetch(document.url, {
        headers: { 'accept-encoding': 'identity' },
        signal: controller.signal
      });
    } catch (error) {
      throw Object.assign(new Error('Failed to download report document'), {
        statusCode: 504,
        code: 'REPORT_DOWNLOAD_FAILED',
        cause: error
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw Object.assign(new Error('Failed to download report document'), {
        statusCode: 502,
        code: 'REPORT_DOWNLOAD_FAILED'
      });
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > this.#maxDocumentBytes) {
      throw Object.assign(
        new Error(
          `Report document is ${buffer.byteLength} bytes, over the ${this.#maxDocumentBytes} byte limit`
        ),
        { statusCode: 502, code: 'REPORT_TOO_LARGE' }
      );
    }

    let payload;
    try {
      payload = isGzip(buffer)
        ? gunzipSync(buffer, { maxOutputLength: this.#maxDecompressedBytes })
        : buffer;
    } catch (error) {
      throw Object.assign(
        new Error(
          `Report document decompressed size exceeds the ${this.#maxDecompressedBytes} byte limit`
        ),
        { statusCode: 502, code: 'REPORT_TOO_LARGE', cause: error }
      );
    }

    if (payload.byteLength > this.#maxDecompressedBytes) {
      throw Object.assign(
        new Error(
          `Report document is ${payload.byteLength} bytes uncompressed, over the ${this.#maxDecompressedBytes} byte limit`
        ),
        { statusCode: 502, code: 'REPORT_TOO_LARGE' }
      );
    }

    return {
      text: decodeReportText(payload, response.headers.get('content-type')),
      bytes: buffer.byteLength
    };
  }
}

/**
 * Parse report body based on configured report type (XML default, or flat TSV).
 * @param {string} text
 * @param {string} [reportType]
 * @param {{ neededOrderIds?: Iterable<string>|Set<string>|null }} [options]
 */
export function parseOrdersReport(text, reportType = DEFAULT_REPORT_TYPE, options = {}) {
  if (isFlatFileReportType(reportType) || looksLikeFlatFile(text)) {
    return parseOrdersFlatFile(text, options);
  }
  return parseOrdersXmlFile(text, options);
}

function isFlatFileReportType(reportType) {
  return String(reportType || '').toUpperCase().includes('FLAT_FILE');
}

function looksLikeFlatFile(text) {
  const firstLine = String(text || '')
    .split(/\r?\n/, 1)[0]
    .toLowerCase();
  return firstLine.includes('amazon-order-id') && firstLine.includes('\t');
}

function toNeededOrderIdSet(neededOrderIds) {
  if (!neededOrderIds) {
    return null;
  }
  if (neededOrderIds instanceof Set) {
    return neededOrderIds.size > 0 ? neededOrderIds : null;
  }
  const set = new Set([...neededOrderIds].filter(Boolean));
  return set.size > 0 ? set : null;
}

/**
 * Parses GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL (and similar) XML.
 * Address fields live under FulfillmentData/Address: City, State, Country.
 * When neededOrderIds is set, only those order IDs are indexed (smaller Map).
 */
export function parseOrdersXmlFile(text, options = {}) {
  const addresses = new Map();
  const needed = toNeededOrderIdSet(options.neededOrderIds);
  if (!text) {
    return { addresses, rowCount: 0 };
  }

  // Iterate matches — avoid materializing a full array of every <Order> block.
  const orderRe = /<Order\b[\s\S]*?<\/Order>/gi;
  let rowCount = 0;
  let match;

  while ((match = orderRe.exec(String(text))) !== null) {
    rowCount += 1;
    const block = match[0];
    const orderId =
      xmlTagValue(block, 'AmazonOrderID') || xmlTagValue(block, 'AmazonOrderId');
    if (!orderId) {
      continue;
    }
    if (needed && !needed.has(orderId)) {
      continue;
    }

    const addressSection =
      xmlTagInner(block, 'Address') || xmlTagInner(block, 'ShippingAddress') || block;

    const address = {
      city: xmlTagValue(addressSection, 'City'),
      stateOrRegion:
        xmlTagValue(addressSection, 'State') ||
        xmlTagValue(addressSection, 'StateOrRegion'),
      countryCode:
        xmlTagValue(addressSection, 'CountryCode') ||
        xmlTagValue(addressSection, 'Country')
    };

    const existing = addresses.get(orderId);
    if (!existing || (!hasAnyValue(existing) && hasAnyValue(address))) {
      addresses.set(orderId, address);
    }

    if (needed && addresses.size >= needed.size) {
      let complete = true;
      for (const id of needed) {
        if (!addresses.has(id)) {
          complete = false;
          break;
        }
      }
      if (complete) {
        break;
      }
    }
  }

  return { addresses, rowCount };
}

function xmlTagValue(xml, tagName) {
  const inner = xmlTagInner(xml, tagName);
  if (inner === null) {
    return null;
  }
  const value = inner
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim();
  return value === '' ? null : value;
}

function xmlTagInner(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)</${tagName}>`, 'i');
  const match = re.exec(xml);
  return match ? match[1] : null;
}

/**
 * Parses the tab-delimited orders flat file into an order-id keyed address index.
 * One row per order item — first row with address data wins.
 */
export function parseOrdersFlatFile(text, options = {}) {
  const addresses = new Map();
  const needed = toNeededOrderIdSet(options.neededOrderIds);
  if (!text) {
    return { addresses, rowCount: 0 };
  }

  const lines = text.split(/\r?\n/);
  const header = lines.shift();
  if (!header) {
    return { addresses, rowCount: 0 };
  }

  const columns = header.split('\t').map((name) => name.trim().toLowerCase());
  const orderIdIndex = columns.indexOf('amazon-order-id');
  if (orderIdIndex === -1) {
    throw Object.assign(
      new Error('Orders report is missing the amazon-order-id column'),
      { statusCode: 502, code: 'REPORT_FORMAT_UNEXPECTED' }
    );
  }

  const cityIndex = columns.indexOf('ship-city');
  const stateIndex = columns.indexOf('ship-state');
  const countryIndex = columns.indexOf('ship-country');

  let rowCount = 0;
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    rowCount += 1;

    const fields = line.split('\t');
    const orderId = (fields[orderIdIndex] || '').trim();
    if (!orderId) {
      continue;
    }
    if (needed && !needed.has(orderId)) {
      continue;
    }

    const address = {
      city: cell(fields, cityIndex),
      stateOrRegion: cell(fields, stateIndex),
      countryCode: cell(fields, countryIndex)
    };

    const existing = addresses.get(orderId);
    if (!existing || (!hasAnyValue(existing) && hasAnyValue(address))) {
      addresses.set(orderId, address);
    }

    if (needed && addresses.size >= needed.size) {
      let complete = true;
      for (const id of needed) {
        if (!addresses.has(id)) {
          complete = false;
          break;
        }
      }
      if (complete) {
        break;
      }
    }
  }

  return { addresses, rowCount };
}

function cell(fields, index) {
  if (index === -1) {
    return null;
  }
  const value = (fields[index] || '').trim();
  return value === '' ? null : value;
}

function hasAnyValue(address) {
  return Boolean(address.city || address.stateOrRegion || address.countryCode);
}

function isGzip(buffer) {
  return buffer.byteLength > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/** Decode report bytes using Content-Type charset when present (NA files may be cp1252). */
function decodeReportText(buffer, contentType) {
  const match = /charset=([^;]+)/i.exec(contentType || '');
  const charset = (match?.[1] || 'utf-8').trim().replace(/^"|"$/g, '');
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
