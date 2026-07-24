'use strict';

/**
 * Thin SP-API HTTP client.
 * Auth: LWA access token (SigV4 no longer required).
 * Includes retry/backoff for 429 and 5xx responses.
 */
export class SpApiClient {
  #endpoint;
  #userAgent;
  #tokenManager;
  #maxRetries;
  #timeoutMs;

  constructor({ endpoint, userAgent, tokenManager, maxRetries = 4, timeoutMs = 30000 }) {
    this.#endpoint = endpoint.replace(/\/$/, '');
    this.#userAgent = userAgent;
    this.#tokenManager = tokenManager;
    this.#maxRetries = maxRetries;
    this.#timeoutMs = timeoutMs;
  }

  async get(path, { query } = {}) {
    return this.#request('GET', path, { query });
  }

  async post(path, body, { query } = {}) {
    return this.#request('POST', path, { query, body });
  }

  async #request(method, path, { query, body } = {}) {
    const url = new URL(`${this.#endpoint}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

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
        const text = await response.text();
        const data = text ? safeJson(text) : null;

        if (response.ok) {
          return data;
        }

        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt > this.#maxRetries) {
          throw Object.assign(new Error(`SP-API ${method} ${path} failed`), {
            statusCode: response.status,
            code: 'SP_API_ERROR',
            // Expose Amazon error list only — never credentials
            details: data?.errors || data
          });
        }

        await sleep(backoffMs(attempt, response.headers.get('retry-after')));
      } catch (error) {
        if (error.code === 'SP_API_ERROR' || error.code === 'LWA_TOKEN_ERROR') {
          throw error;
        }
        if (attempt > this.#maxRetries) {
          throw Object.assign(new Error(`SP-API ${method} ${path} network failure`), {
            statusCode: 503,
            code: 'SP_API_NETWORK_ERROR',
            cause: error
          });
        }
        await sleep(backoffMs(attempt));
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

function backoffMs(attempt, retryAfterHeader) {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (!Number.isNaN(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }
  // Exponential backoff with jitter: 250ms, 500ms, 1s, 2s...
  const base = Math.min(8000, 250 * 2 ** (attempt - 1));
  return base + Math.floor(Math.random() * 200);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
