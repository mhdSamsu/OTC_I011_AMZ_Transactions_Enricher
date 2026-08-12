'use strict';

import { normalizeApiPath } from './api-path.js';

/**
 * Finances API v2024-06-19 — listTransactions with nextToken paging.
 *
 * listAllTransactions walks pages until nextToken is exhausted or maxPages
 * is hit. Optional keepTransaction predicate filters each page in-memory
 * (enricher keeps SHIPMENT/REFUND only so other types never reach address lookup).
 */
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_FINANCES_TRANSACTIONS_PATH = '/finances/2024-06-19/transactions';

export class FinancesApi {
  #client;
  #maxPages;
  #transactionsPath;

  /**
   * @param {import('./sp-api-client.js').SpApiClient} client
   * @param {{ maxPages?: number, financesTransactionsPath?: string }} [options]
   */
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
   * @param {object} params — SP-API listTransactions query parameters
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

    const payload = response?.payload ?? response ?? {};
    return {
      transactions: Array.isArray(payload.transactions) ? payload.transactions : [],
      nextToken: payload.nextToken || null
    };
  }

  /**
   * Page through nextToken until exhausted (or maxPages is reached).
   * Optional keepTransaction drops non-matching rows while paging so
   * ServiceFee / Adjustment / etc. never accumulate in memory.
   *
   * @param {object} params
   * @param {{ keepTransaction?: (tx: object) => boolean }} [options]
   * @returns {Promise<{
   *   transactions: object[],
   *   nextToken: null,
   *   financesTransactionsSeen: number
   * }>}
   */
  async listAllTransactions(params = {}, options = {}) {
    const keepTransaction =
      typeof options.keepTransaction === 'function' ? options.keepTransaction : null;
    const transactions = [];
    let financesTransactionsSeen = 0;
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

      financesTransactionsSeen += result.transactions.length;
      for (const tx of result.transactions) {
        if (!keepTransaction || keepTransaction(tx)) {
          transactions.push(tx);
        }
      }

      nextToken = result.nextToken || null;
      if (!nextToken) {
        return { transactions, nextToken: null, financesTransactionsSeen };
      }
    }

    throw Object.assign(
      new Error(`Exceeded max pages (${this.#maxPages}) while paging listTransactions`),
      { statusCode: 502, code: 'PAGINATION_LIMIT' }
    );
  }
}
