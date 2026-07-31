'use strict';

/**
 * Finances API — listTransactions
 * Pages through nextToken until Amazon returns no further pages.
 */
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_FINANCES_TRANSACTIONS_PATH = '/finances/2024-06-19/transactions';

export class FinancesApi {
  #client;
  #maxPages;
  #transactionsPath;

  constructor(
    client,
    {
      maxPages = DEFAULT_MAX_PAGES,
      financesTransactionsPath = DEFAULT_FINANCES_TRANSACTIONS_PATH
    } = {}
  ) {
    this.#client = client;
    this.#maxPages = Math.max(1, maxPages);
    this.#transactionsPath = normalizeApiPath(
      financesTransactionsPath,
      DEFAULT_FINANCES_TRANSACTIONS_PATH
    );
  }

  /**
   * Single-page listTransactions call.
   * @param {object} params — same query params as SP-API listTransactions
   * @returns {Promise<{ transactions: object[], nextToken: string|null }>}
   */
  async listTransactions(params = {}) {
    const response = await this.#client.get(this.#transactionsPath, {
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

function normalizeApiPath(value, fallback) {
  const raw = String(value || fallback || '').trim();
  if (!raw) {
    return fallback;
  }
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '') || fallback;
}
