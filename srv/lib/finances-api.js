'use strict';

/**
 * Finances API v2024-06-19 — listTransactions
 * Pages through nextToken until Amazon returns no further pages.
 */
const DEFAULT_MAX_PAGES = 500;

export class FinancesApi {
  #client;
  #maxPages;

  constructor(client, { maxPages = DEFAULT_MAX_PAGES } = {}) {
    this.#client = client;
    this.#maxPages = Math.max(1, maxPages);
  }

  /**
   * Single-page listTransactions call.
   * @param {object} params — same query params as SP-API listTransactions
   * @returns {Promise<{ transactions: object[], nextToken: string|null }>}
   */
  async listTransactions(params = {}) {
    const response = await this.#client.get('/finances/2024-06-19/transactions', {
      query: {
        postedAfter: params.postedAfter,
        postedBefore: params.postedBefore,
        marketplaceId: params.marketplaceId,
        transactionStatus: params.transactionStatus,
        relatedIdentifierName: params.relatedIdentifierName,
        relatedIdentifierValue: params.relatedIdentifierValue,
        nextToken: params.nextToken
      }
    });

    // Amazon may wrap the payload; support both shapes for resilience.
    const payload = response?.payload ?? response ?? {};
    return {
      transactions: Array.isArray(payload.transactions) ? payload.transactions : [],
      nextToken: payload.nextToken || null
    };
  }

  /**
   * Fetches every page until nextToken is absent.
   * @returns {Promise<{ transactions: object[], nextToken: null }>}
   */
  async listAllTransactions(params = {}) {
    const transactions = [];
    let nextToken = params.nextToken || undefined;
    const seenTokens = new Set();

    for (let page = 1; page <= this.#maxPages; page += 1) {
      if (nextToken) {
        if (seenTokens.has(nextToken)) {
          throw Object.assign(
            new Error('Detected repeated nextToken while paging listTransactions'),
            { statusCode: 502, code: 'PAGINATION_LOOP' }
          );
        }
        seenTokens.add(nextToken);
      }

      const result = await this.listTransactions({
        ...params,
        nextToken
      });

      if (result.transactions.length) {
        transactions.push(...result.transactions);
      }

      nextToken = result.nextToken || null;
      if (!nextToken) {
        return { transactions, nextToken: null };
      }
    }

    throw Object.assign(
      new Error(
        `Exceeded max pages (${this.#maxPages}) while paging listTransactions`
      ),
      { statusCode: 502, code: 'PAGINATION_LIMIT' }
    );
  }
}
