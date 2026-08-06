'use strict';

/**
 * Login with Amazon (LWA) access-token manager.
 * Caches the token in memory and refreshes shortly before expiry.
 * Credentials are never written to logs.
 */
export class LwaTokenManager {
  #tokenUrl;
  #clientId;
  #clientSecret;
  #refreshToken;
  #cachedToken = null;
  #expiresAtMs = 0;
  #inflight = null;

  constructor({ tokenUrl, clientId, clientSecret, refreshToken }) {
    this.#tokenUrl = tokenUrl;
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#refreshToken = refreshToken;
  }

  async getAccessToken() {
    const skewMs = 60_000; // refresh 60s early
    if (this.#cachedToken && Date.now() < this.#expiresAtMs - skewMs) {
      return this.#cachedToken;
    }

    // Deduplicate concurrent refresh attempts
    if (this.#inflight) {
      return this.#inflight;
    }

    this.#inflight = this.#refresh();
    try {
      return await this.#inflight;
    } finally {
      this.#inflight = null;
    }
  }

  async #refresh() {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.#refreshToken,
      client_id: this.#clientId,
      client_secret: this.#clientSecret
    });

    const controller = new AbortController();
    const timeoutMs = Number(process.env.SP_API_TIMEOUT_MS || 30000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(this.#tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
        },
        body,
        signal: controller.signal
      });
    } catch (error) {
      throw Object.assign(new Error('Failed to obtain LWA access token'), {
        statusCode: 503,
        code: 'LWA_TOKEN_ERROR',
        cause: error
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // Do not echo response body — may contain sensitive diagnostics
      throw Object.assign(new Error('Failed to obtain LWA access token'), {
        statusCode: response.status,
        code: 'LWA_TOKEN_ERROR'
      });
    }

    const payload = await response.json();
    this.#cachedToken = payload.access_token;
    this.#expiresAtMs = Date.now() + Number(payload.expires_in || 3600) * 1000;
    return this.#cachedToken;
  }
}
