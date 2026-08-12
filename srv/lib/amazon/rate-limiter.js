'use strict';

/**
 * Client-side token-bucket limiter aligned with SP-API usage plans.
 * Used by Reports create/poll/document calls. Orders getOrder currently relies
 * on reactive retries + the 800-call pause instead of this limiter.
 *
 * @see https://developer-docs.amazon.com/sp-api/docs/usage-plans-and-rate-limits
 */
export class TokenBucketRateLimiter {
  #ratePerSecond;
  #burst;
  #tokens;
  #lastRefillMs;
  #queue = Promise.resolve();

  /**
   * @param {{ ratePerSecond: number, burst: number }} options
   */
  constructor({ ratePerSecond, burst }) {
    this.#ratePerSecond = Math.max(0.0001, Number(ratePerSecond) || 0.0167);
    this.#burst = Math.max(1, Math.floor(Number(burst) || 20));
    this.#tokens = this.#burst;
    this.#lastRefillMs = Date.now();
  }

  /** Acquire one request token (waits if the bucket is empty). */
  async acquire() {
    const run = this.#queue.then(() => this.#acquireNow());
    // Keep the chain alive even if a waiter rejects.
    this.#queue = run.catch(() => {});
    return run;
  }

  async #acquireNow() {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      this.#refill();
      if (this.#tokens >= 1) {
        this.#tokens -= 1;
        return;
      }
      const deficit = 1 - this.#tokens;
      const waitMs = Math.ceil((deficit / this.#ratePerSecond) * 1000);
      await sleep(Math.max(50, waitMs));
    }
  }

  #refill() {
    const now = Date.now();
    const elapsedSec = (now - this.#lastRefillMs) / 1000;
    if (elapsedSec <= 0) {
      return;
    }
    this.#tokens = Math.min(this.#burst, this.#tokens + elapsedSec * this.#ratePerSecond);
    this.#lastRefillMs = now;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
