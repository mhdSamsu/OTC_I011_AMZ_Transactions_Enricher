'use strict';

/**
 * S/4HANA OData via BTP Destination + SAP Cloud SDK HTTP client.
 * Uses OData V2 $batch (multipart GET parts) with CSRF.
 * OnPremise destinations require a bound Connectivity service (Cloud Connector).
 */
import { getDestination } from '@sap-cloud-sdk/connectivity';
import { executeHttpRequest } from '@sap-cloud-sdk/http-client';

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

  const destination = await resolveDestination(destinationName);
  const { serviceRootPath, entityName } = splitEntityPath(path);
  const maxParts = Math.max(1, Number(maxRequestsPerBatch) || 50);

  const results = [];
  for (let i = 0; i < queries.length; i += maxParts) {
    const slice = queries.slice(i, i + maxParts);
    const parts = await postBatch({
      destination,
      serviceRootPath,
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
 * Throws if any part has a non-2xx status (message has no response body).
 * @param {string} contentType
 * @param {string} body
 * @returns {unknown[]}
 */
export function parseODataBatchResponse(contentType, body) {
  const boundary = extractBoundary(contentType);
  if (!boundary) {
    throw Object.assign(
      new Error('S/4HANA $batch response missing multipart boundary'),
      {
        code: 'S4_API_ERROR',
        statusCode: 502
      }
    );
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
    let payload = httpPart.slice(splitAt + (headerEnd >= 0 ? 4 : 2));
    payload = payload.replace(/\r?\n--$/, '').trim();

    const statusMatch = headerBlock.match(/HTTP\/[\d.]+\s+(\d{3})/);
    const status = statusMatch ? Number(statusMatch[1]) : 0;
    if (status < 200 || status >= 300) {
      const err = new Error(`S/4HANA $batch part failed HTTP ${status}`);
      err.code = 'S4_API_ERROR';
      err.statusCode = status >= 400 && status < 600 ? status : 502;
      throw err;
    }

    if (!payload) {
      results.push(null);
      continue;
    }
    try {
      results.push(JSON.parse(payload));
    } catch {
      const err = new Error('S/4HANA $batch part returned non-JSON');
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

/** @internal exported for tests */
export function isProductionRuntime() {
  return (
    Boolean(process.env.VCAP_APPLICATION) ||
    process.env.NODE_ENV === 'production'
  );
}

/** @internal exported for tests */
export function assertTrustAllAllowed(destination) {
  if (!isProductionRuntime()) {
    return;
  }
  if (isTrustAllEnabled(destination)) {
    const err = new Error(
      'S/4HANA TrustAll / S4_TRUST_ALL is not allowed in production. ' +
        'Use a destination URL whose hostname matches the TLS certificate.'
    );
    err.code = 'S4_TLS_CONFIG_ERROR';
    err.statusCode = 502;
    throw err;
  }
}

async function postBatch({
  destination,
  serviceRootPath,
  entityName,
  queries,
  timeoutMs
}) {
  const csrf = await fetchCsrfToken(destination, serviceRootPath, timeoutMs);
  const boundary = `batch_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const relativeUrls = queries.map((query) => {
    const qs = serializeODataQuery(query);
    return qs ? `${entityName}?${qs}` : entityName;
  });
  const body = buildODataBatchBody(boundary, relativeUrls);
  const sapClient = resolveSapClient(destination);

  try {
    const response = await executeHttpRequest(
      destination,
      {
        method: 'POST',
        url: `${serviceRootPath}/$batch`,
        data: body,
        headers: {
          Accept: 'multipart/mixed',
          'Content-Type': `multipart/mixed;boundary=${boundary}`,
          ...(sapClient ? { 'sap-client': String(sapClient) } : {}),
          ...(csrf.token ? { 'x-csrf-token': csrf.token } : {}),
          ...(csrf.cookie ? { Cookie: csrf.cookie } : {})
        },
        timeout: timeoutMs,
        params: sapClient ? { 'sap-client': String(sapClient) } : undefined
      },
      { fetchCsrfToken: false }
    );

    const status = response.status;
    if (status < 200 || status >= 300) {
      const err = new Error(`S/4HANA $batch HTTP ${status}`);
      err.code = 'S4_API_ERROR';
      err.statusCode = status >= 400 && status < 600 ? status : 502;
      throw err;
    }

    const contentType =
      headerValue(response.headers, 'content-type') ||
      headerValue(response.headers, 'Content-Type') ||
      '';
    const data =
      typeof response.data === 'string'
        ? response.data
        : response.data == null
          ? ''
          : String(response.data);
    return parseODataBatchResponse(contentType, data);
  } catch (error) {
    rethrowS4Error(error);
  }
}

async function fetchCsrfToken(destination, serviceRootPath, timeoutMs) {
  const sapClient = resolveSapClient(destination);
  const headers = {
    'x-csrf-token': 'Fetch',
    Accept: 'application/json',
    ...(sapClient ? { 'sap-client': String(sapClient) } : {})
  };
  const params = sapClient ? { 'sap-client': String(sapClient) } : undefined;

  const tryRequest = async (url, method) => {
    const response = await executeHttpRequest(
      destination,
      {
        method,
        url,
        headers,
        timeout: timeoutMs,
        params
      },
      { fetchCsrfToken: false }
    );
    const token =
      headerValue(response.headers, 'x-csrf-token') ||
      headerValue(response.headers, 'X-CSRF-Token');
    const setCookie = response.headers?.['set-cookie'];
    const cookie = Array.isArray(setCookie)
      ? setCookie.map((c) => String(c).split(';')[0]).join('; ')
      : setCookie
        ? String(setCookie).split(';')[0]
        : undefined;
    return {
      token:
        token && String(token).toLowerCase() !== 'required'
          ? String(token)
          : null,
      cookie
    };
  };

  try {
    let csrf = await tryRequest(`${serviceRootPath}/`, 'head');
    if (!csrf.token) {
      csrf = await tryRequest(serviceRootPath, 'get');
    }
    return csrf;
  } catch {
    return { token: null, cookie: undefined };
  }
}

async function resolveDestination(destinationName) {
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

  assertTrustAllAllowed(destination);
  return destination;
}

function isTrustAllEnabled(destination) {
  const props = destination?.originalProperties || {};
  return (
    isTrue(props.TrustAll) ||
    isTrue(props.trustAll) ||
    isTrue(process.env.S4_TRUST_ALL) ||
    destination?.isTrustingAllCertificates === true
  );
}

function resolveSapClient(destination) {
  const props = destination?.originalProperties || {};
  return (
    firstNonEmpty(
      props['sap-client'],
      props.sapClient,
      process.env.S4_SAP_CLIENT
    ) || undefined
  );
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    return headers.get(name) || headers.get(name.toLowerCase());
  }
  return headers[name] || headers[name.toLowerCase()];
}

function extractBoundary(contentType) {
  const match = String(contentType || '').match(/boundary="?([^";]+)"?/i);
  return match ? match[1] : null;
}

function rethrowS4Error(error) {
  if (
    error.code === 'S4_API_ERROR' ||
    error.code === 'S4_DESTINATION_MISSING' ||
    error.code === 'S4_TLS_CONFIG_ERROR' ||
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    throw error;
  }
  const causeCode = error.cause?.code || error.code;
  const err = new Error('S/4HANA request failed');
  err.code =
    causeCode === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    causeCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    causeCode === 'DEPTH_ZERO_SELF_SIGNED_CERT'
      ? causeCode
      : 'S4_API_ERROR';
  err.statusCode = 502;
  err.cause = error;
  throw err;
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
