'use strict';

/**
 * S/4HANA OData via axios + BTP Destination.
 * Reads use OData V2 $batch (multipart GET parts) with CSRF.
 */
import https from 'node:https';
import axios from 'axios';
import { getDestination } from '@sap-cloud-sdk/connectivity';

/**
 * Run multiple OData GETs in one or more $batch POSTs.
 *
 * @param {{
 *   destinationName: string,
 *   path: string,
 *   queries: Array<Record<string, string|undefined>>,
 *   timeoutMs?: number,
 *   maxRequestsPerBatch?: number
 * }} opts
 * @returns {Promise<unknown[]>} parsed JSON body per GET part (same order as queries)
 */
export async function s4BatchGet(opts) {
  const {
    destinationName,
    path,
    queries,
    timeoutMs = 120000,
    maxRequestsPerBatch = 50
  } = opts;

  if (!Array.isArray(queries) || queries.length === 0) {
    return [];
  }

  const conn = await resolveConnection(destinationName);
  const { serviceRootPath, entityName } = splitEntityPath(path);
  const batchUrl = `${conn.baseUrl}${serviceRootPath}/$batch`;
  const serviceRootUrl = `${conn.baseUrl}${serviceRootPath}`;
  const maxParts = Math.max(1, Number(maxRequestsPerBatch) || 50);

  const results = [];
  for (let i = 0; i < queries.length; i += maxParts) {
    const slice = queries.slice(i, i + maxParts);
    const parts = await postBatch({
      conn,
      batchUrl,
      serviceRootUrl,
      entityName,
      queries: slice,
      timeoutMs
    });
    results.push(...parts);
  }
  return results;
}

/**
 * Single OData GET (kept for diagnostics / fallbacks).
 * @param {{
 *   destinationName: string,
 *   path: string,
 *   query?: Record<string, string|undefined>,
 *   timeoutMs?: number
 * }} opts
 */
export async function s4Get(opts) {
  const bodies = await s4BatchGet({
    ...opts,
    queries: [opts.query || {}]
  });
  return bodies[0];
}

/**
 * Build OData V2 multipart $batch request body (CRLF).
 * @param {string} boundary
 * @param {string[]} relativeGetUrls — e.g. A_SalesOrder?$filter=...
 */
export function buildODataBatchBody(boundary, relativeGetUrls) {
  const chunks = [];
  for (const relativeUrl of relativeGetUrls) {
    chunks.push(
      `--${boundary}`,
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `GET ${relativeUrl} HTTP/1.1`,
      'Accept: application/json',
      '',
      ''
    );
  }
  chunks.push(`--${boundary}--`, '');
  return chunks.join('\r\n');
}

/**
 * Parse OData V2 multipart $batch response into JSON bodies.
 * Throws if any part has a non-2xx status.
 * @param {string} contentType
 * @param {string} body
 * @returns {unknown[]}
 */
export function parseODataBatchResponse(contentType, body) {
  const boundary = extractBoundary(contentType);
  if (!boundary) {
    throw Object.assign(new Error('S/4HANA $batch response missing multipart boundary'), {
      code: 'S4_API_ERROR',
      statusCode: 502
    });
  }

  const text = typeof body === 'string' ? body : String(body ?? '');
  const delimiter = `--${boundary}`;
  const rawParts = text.split(delimiter).slice(1);
  const results = [];

  for (const raw of rawParts) {
    if (raw.trim() === '--' || raw.trim().startsWith('--')) {
      continue;
    }
    const httpStart = raw.indexOf('HTTP/');
    if (httpStart < 0) {
      continue;
    }
    const httpPart = raw.slice(httpStart);
    const headerEnd = httpPart.indexOf('\r\n\r\n');
    const headerEndLf = httpPart.indexOf('\n\n');
    const splitAt =
      headerEnd >= 0
        ? headerEnd
        : headerEndLf >= 0
          ? headerEndLf
          : -1;
    if (splitAt < 0) {
      continue;
    }
    const headerBlock = httpPart.slice(0, splitAt);
    let payload = httpPart.slice(
      splitAt + (headerEnd >= 0 ? 4 : 2)
    );
    // Trailing boundary noise / whitespace
    payload = payload.replace(/\r?\n--$/, '').trim();

    const statusMatch = headerBlock.match(/HTTP\/[\d.]+\s+(\d{3})/);
    const status = statusMatch ? Number(statusMatch[1]) : 0;
    if (status < 200 || status >= 300) {
      const err = new Error(
        `S/4HANA $batch part failed HTTP ${status}: ${payload.slice(0, 200)}`
      );
      err.code = 'S4_API_ERROR';
      err.statusCode = status >= 400 && status < 600 ? status : 502;
      err.details = payload;
      throw err;
    }

    if (!payload) {
      results.push(null);
      continue;
    }
    try {
      results.push(JSON.parse(payload));
    } catch {
      const err = new Error(
        `S/4HANA $batch part returned non-JSON: ${payload.slice(0, 200)}`
      );
      err.code = 'S4_API_ERROR';
      err.statusCode = 502;
      throw err;
    }
  }

  return results;
}

/**
 * OData V2 string literal: wrap and escape single quotes.
 * @param {string} value
 */
export function odataStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * @param {string} field
 * @param {string[]} values
 */
export function odataInFilter(field, values) {
  return values
    .map((v) => `${field} eq ${odataStringLiteral(v)}`)
    .join(' or ');
}

/**
 * @param {Record<string, string|undefined>} query
 */
export function serializeODataQuery(query) {
  return Object.entries(query || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(
      ([k, v]) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`
    )
    .join('&');
}

/**
 * Unwrap OData V2/V4 list payloads.
 * @param {unknown} data
 * @returns {object[]}
 */
export function unwrapODataResults(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.value)) return data.value;
  if (Array.isArray(data.d)) return data.d;
  if (Array.isArray(data.d?.results)) return data.d.results;
  if (data.d && typeof data.d === 'object' && !Array.isArray(data.d)) {
    return [data.d];
  }
  return [];
}

/**
 * Split entity path into service root + entity set name.
 * @param {string} path
 * @returns {{ serviceRootPath: string, entityName: string }}
 */
export function splitEntityPath(path) {
  const normalized = normalizePath(path).replace(/\/$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) {
    const err = new Error(
      `Invalid S/4 OData entity path '${path}'. Expected /sap/opu/odata/sap/SERVICE/EntitySet`
    );
    err.code = 'S4_API_ERROR';
    err.statusCode = 500;
    throw err;
  }
  return {
    serviceRootPath: normalized.slice(0, idx),
    entityName: normalized.slice(idx + 1)
  };
}

async function postBatch({
  conn,
  batchUrl,
  serviceRootUrl,
  entityName,
  queries,
  timeoutMs
}) {
  const csrf = await fetchCsrfToken(conn, serviceRootUrl, timeoutMs);
  const boundary = `batch_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const relativeUrls = queries.map((query) => {
    const qs = serializeODataQuery(query);
    return qs ? `${entityName}?${qs}` : entityName;
  });
  const body = buildODataBatchBody(boundary, relativeUrls);

  try {
    const response = await axios.post(batchUrl, body, {
      headers: {
        Accept: 'multipart/mixed',
        'Content-Type': `multipart/mixed;boundary=${boundary}`,
        ...(conn.sapClient ? { 'sap-client': String(conn.sapClient) } : {}),
        ...(csrf.token ? { 'x-csrf-token': csrf.token } : {}),
        ...(csrf.cookie ? { Cookie: csrf.cookie } : {})
      },
      auth: conn.auth,
      timeout: timeoutMs,
      httpsAgent: conn.httpsAgent,
      responseType: 'text',
      validateStatus: () => true,
      params: conn.sapClient ? { 'sap-client': String(conn.sapClient) } : undefined
    });

    if (response.status < 200 || response.status >= 300) {
      const err = new Error(
        `S/4HANA $batch HTTP ${response.status}: ${summarizeBody(response.data)}`
      );
      err.code = 'S4_API_ERROR';
      err.statusCode =
        response.status >= 400 && response.status < 600 ? response.status : 502;
      err.details = response.data;
      throw err;
    }

    const contentType =
      response.headers['content-type'] ||
      response.headers['Content-Type'] ||
      '';
    return parseODataBatchResponse(contentType, response.data);
  } catch (error) {
    rethrowS4Error(error);
  }
}

async function fetchCsrfToken(conn, serviceRootUrl, timeoutMs) {
  const headers = {
    'x-csrf-token': 'Fetch',
    Accept: 'application/json',
    ...(conn.sapClient ? { 'sap-client': String(conn.sapClient) } : {})
  };

  const tryUrl = async (url, method) => {
    const response = await axios.request({
      url,
      method,
      headers,
      auth: conn.auth,
      timeout: timeoutMs,
      httpsAgent: conn.httpsAgent,
      validateStatus: () => true,
      params: conn.sapClient ? { 'sap-client': String(conn.sapClient) } : undefined
    });
    const token =
      response.headers['x-csrf-token'] || response.headers['X-CSRF-Token'];
    const setCookie = response.headers['set-cookie'];
    const cookie = Array.isArray(setCookie)
      ? setCookie.map((c) => String(c).split(';')[0]).join('; ')
      : setCookie
        ? String(setCookie).split(';')[0]
        : undefined;
    return {
      token: token && String(token).toLowerCase() !== 'required' ? String(token) : null,
      cookie
    };
  };

  try {
    let csrf = await tryUrl(`${serviceRootUrl}/`, 'head');
    if (!csrf.token) {
      csrf = await tryUrl(serviceRootUrl, 'get');
    }
    return csrf;
  } catch (error) {
    // Some landscapes accept $batch without CSRF for trusted basic auth;
    // continue and let the POST fail clearly if the token was required.
    return { token: null, cookie: undefined, cause: error };
  }
}

async function resolveConnection(destinationName) {
  const destination = await getDestination({ destinationName });
  if (!destination) {
    const err = new Error(
      `BTP destination '${destinationName}' was not found. ` +
        `Create an HTTP destination for S/4HANA OData access.`
    );
    err.code = 'S4_DESTINATION_MISSING';
    err.statusCode = 502;
    throw err;
  }

  const baseUrl = String(destination.url || '').replace(/\/$/, '');
  if (!baseUrl) {
    const err = new Error(`Destination '${destinationName}' has no URL.`);
    err.code = 'S4_DESTINATION_MISSING';
    err.statusCode = 502;
    throw err;
  }

  const props = destination.originalProperties || {};
  const trustAll =
    isTrue(props.TrustAll) ||
    isTrue(props.trustAll) ||
    isTrue(process.env.S4_TRUST_ALL) ||
    destination.isTrustingAllCertificates === true;

  const sapClient =
    firstNonEmpty(
      props['sap-client'],
      props.sapClient,
      process.env.S4_SAP_CLIENT
    ) || undefined;

  return {
    baseUrl,
    sapClient,
    auth: basicAuth(destination, props),
    httpsAgent: trustAll
      ? new https.Agent({ rejectUnauthorized: false })
      : undefined
  };
}

function extractBoundary(contentType) {
  const match = String(contentType || '').match(/boundary="?([^";]+)"?/i);
  return match ? match[1] : null;
}

function rethrowS4Error(error) {
  if (
    error.code === 'S4_API_ERROR' ||
    error.code === 'S4_DESTINATION_MISSING' ||
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    throw error;
  }
  const err = new Error(
    `S/4HANA request failed: ${error.message || 'unknown error'}`
  );
  err.code =
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
      ? error.code
      : 'S4_API_ERROR';
  err.statusCode = 502;
  err.cause = error;
  throw err;
}

function basicAuth(destination, props) {
  const username = firstNonEmpty(
    destination.username,
    props.User,
    props.username
  );
  const password = firstNonEmpty(
    destination.password,
    props.Password,
    props.password
  );
  if (!username || password === undefined || password === null) {
    return undefined;
  }
  return { username: String(username), password: String(password) };
}

function normalizePath(path) {
  if (!path) return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

function isTrue(value) {
  return String(value ?? '').toLowerCase() === 'true';
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value) !== '') {
      return String(value);
    }
  }
  return undefined;
}

function summarizeBody(data) {
  if (data == null) return 'empty body';
  if (typeof data === 'string') return data.slice(0, 200);
  try {
    return JSON.stringify(data).slice(0, 200);
  } catch {
    return 'non-json body';
  }
}
