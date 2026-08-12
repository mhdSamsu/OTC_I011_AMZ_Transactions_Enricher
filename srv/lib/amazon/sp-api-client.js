'use strict';

import cds from '@sap/cds';

/**
 * Thin SP-API HTTP client.
 * Auth: LWA access token (SigV4 no longer required).
 *
 * Shared retry for Finances / Orders / Reports:
 * - Retry only after failure (429 / 5xx / network); success never retries
 * - Optional per-call `retryWaitMs` forces a fixed wait (Orders uses 1 min)
 * - Otherwise prefer Retry-After when present
 * - Otherwise exponential backoff with jitter
 * - Default maxRetries = 3 (1 try + 3 retries)
 * @see https://developer-docs.amazon.com/sp-api/docs/usage-plans-and-rate-limits
 */
const LOG = cds.log('sp-api-client');

export class SpApiClient {
  #endpoint;
  #userAgent;
  #tokenManager;
  #maxRetries;
  #timeoutMs;
  #lastRateLimitHeader = null;

  constructor({ endpoint, userAgent, tokenManager, maxRetries = 3, timeoutMs = 30000 }) {
    this.#endpoint = endpoint.replace(/\/$/, '');
    this.#userAgent = userAgent;
    this.#tokenManager = tokenManager;
    this.#maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.#timeoutMs = timeoutMs;
  }

  /**
   * @param {string} path
   * @param {{
   *   query?: object,
   *   maxRetries?: number,
   *   retryWaitMs?: number,
   *   retryLogContext?: object|(() => object)
   * }} [options]
   */
  async get(path, { query, maxRetries, retryWaitMs, retryLogContext } = {}) {
    return this.#request('GET', path, { query, maxRetries, retryWaitMs, retryLogContext });
  }

  /**
   * @param {string} path
   * @param {unknown} body
   * @param {{
   *   query?: object,
   *   maxRetries?: number,
   *   retryWaitMs?: number,
   *   retryLogContext?: object|(() => object)
   * }} [options]
   */
  async post(path, body, { query, maxRetries, retryWaitMs, retryLogContext } = {}) {
    return this.#request('POST', path, { query, body, maxRetries, retryWaitMs, retryLogContext });
  }

  async #request(method, path, { query, body, maxRetries, retryWaitMs, retryLogContext } = {}) {
    const url = new URL(`${this.#endpoint}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') {
          continue;
        }
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item !== undefined && item !== null && item !== '') {
              url.searchParams.append(key, String(item));
            }
          }
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }

    // Retries only after failure (429 / 5xx / network). Success never retries.
    const retries =
      maxRetries === undefined || maxRetries === null
        ? this.#maxRetries
        : Math.max(0, Number(maxRetries) || 0);

    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      attempt += 1;
      const accessToken = await this.#tokenManager.getAccessToken();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

      try {
        const headers = {
          Accept: 'application/json',
          'user-agent': this.#userAgent,
          'x-amz-access-token': accessToken
        };

        const init = { method, headers, signal: controller.signal };
        if (body !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(body);
        }

        const response = await fetch(url, init);
        const rateLimitHeader =
          response.headers.get('x-amzn-RateLimit-Limit') ||
          response.headers.get('x-amzn-ratelimit-limit');
        if (rateLimitHeader) {
          this.#lastRateLimitHeader = rateLimitHeader;
        }

        const text = await response.text();
        const data = text ? safeJson(text) : null;

        if (response.ok) {
          return data;
        }

        const retryable = response.status === 429 || response.status >= 500;
        // attempt 1 = first try; retries = additional attempts after failure
        if (!retryable || attempt > retries) {
          throw Object.assign(new Error(`SP-API ${method} ${path} failed`), {
            statusCode: response.status,
            code: response.status === 429 ? 'SP_API_RATE_LIMIT' : 'SP_API_ERROR',
            details: data?.errors || data,
            rateLimit: rateLimitHeader || this.#lastRateLimitHeader || null
          });
        }

        const retryAfter = response.headers.get('retry-after');
        const waitMs = backoffMs(attempt, response.status, retryAfter, retryWaitMs);

        // Every 429 before wait/retry (includes caller context such as success counts).
        if (response.status === 429) {
          LOG.warn('SP-API HTTP 429 received — will retry', {
            method,
            path: pathForLog(path),
            attempt,
            maxRetries: retries,
            waitMs,
            retryAfter: retryAfter || null,
            fixedRetryWaitMs: Number.isFinite(Number(retryWaitMs)) ? Number(retryWaitMs) : null,
            rateLimit: rateLimitHeader || this.#lastRateLimitHeader || null,
            ...resolveRetryLogContext(retryLogContext)
          });
        }

        await sleep(waitMs);
      } catch (error) {
        if (
          error.code === 'SP_API_ERROR' ||
          error.code === 'SP_API_RATE_LIMIT' ||
          error.code === 'LWA_TOKEN_ERROR'
        ) {
          throw error;
        }
        if (attempt > retries) {
          throw Object.assign(new Error(`SP-API ${method} ${path} network failure`), {
            statusCode: 503,
            code: 'SP_API_NETWORK_ERROR',
            cause: error
          });
        }
        await sleep(backoffMs(attempt, 0, null, retryWaitMs));
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: '[non-json response]' };
  }
}

/**
 * @param {number} attempt — 1-based
 * @param {number} statusCode
 * @param {string|null} retryAfterHeader
 * @param {number} [fixedRetryWaitMs] — when set, always wait this long (no Retry-After / exponential)
 */
function backoffMs(attempt, statusCode, retryAfterHeader, fixedRetryWaitMs) {
  const fixed = Number(fixedRetryWaitMs);
  if (Number.isFinite(fixed) && fixed >= 0) {
    return fixed;
  }

  const fromHeader = parseRetryAfterMs(retryAfterHeader);
  if (fromHeader !== null) {
    // Small jitter so concurrent callers do not retry in lockstep.
    return fromHeader + Math.floor(Math.random() * 250);
  }

  // 429 without Retry-After: longer exponential backoff so retries
  // do not stampede Amazon's Orders quota.
  if (statusCode === 429) {
    const base = Math.min(60_000, 2_000 * 2 ** (attempt - 1));
    return base + Math.floor(Math.random() * 1_000);
  }

  // 5xx / network: shorter backoff with jitter
  const base = Math.min(8_000, 250 * 2 ** (attempt - 1));
  return base + Math.floor(Math.random() * 200);
}

function parseRetryAfterMs(retryAfterHeader) {
  if (!retryAfterHeader) {
    return null;
  }
  const trimmed = String(retryAfterHeader).trim();
  const seconds = Number(trimmed);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const when = Date.parse(trimmed);
  if (!Number.isNaN(when)) {
    return Math.max(0, when - Date.now());
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Merge optional caller fields into 429 retry logs (e.g. Orders success counts). */
function resolveRetryLogContext(retryLogContext) {
  if (retryLogContext == null) {
    return {};
  }
  try {
    const value =
      typeof retryLogContext === 'function' ? retryLogContext() : retryLogContext;
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** Redact trailing resource id (e.g. Amazon order id) from log paths. */
function pathForLog(path) {
  const value = String(path || '');
  if (!value.includes('/')) {
    return value;
  }
  return value.replace(/\/[^/]+\/?$/, '/*');
}
