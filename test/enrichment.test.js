'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateListTransactionsParams } from '../srv/lib/enrich/validate-params.js';
import {
  sanitizeErrorMessageForLog,
  sanitizeMetricsForLog
} from '../srv/amazon-transactions-service.js';
import {
  extractAmazonOrderId,
  enrichTransactions,
  isShipmentOrRefund,
  isDeferredTransaction,
  partitionByTransactionStatus,
  summarizeTransactionGroup
} from '../srv/lib/enrich/enrich-transactions.js';

describe('validateListTransactionsParams', () => {
  it('requires postedAfter when no related identifier filter', () => {
    assert.throws(
      () => validateListTransactionsParams({}),
      /postedAfter is required/
    );
  });

  it('accepts postedAfter alone', () => {
    const result = validateListTransactionsParams({
      postedAfter: '2026-01-01T00:00:00Z'
    });
    assert.equal(result.postedAfter, '2026-01-01T00:00:00.000Z');
  });

  it('interprets offset-less postedAfter as UTC when no timezone', () => {
    const result = validateListTransactionsParams({
      postedAfter: '2026-01-01T00:00:00'
    });
    assert.equal(result.postedAfter, '2026-01-01T00:00:00.000Z');
  });

  it('interprets offset-less postedAfter in a provided timezone', () => {
    const result = validateListTransactionsParams(
      { postedAfter: '2026-01-01T00:00:00' },
      { timeZone: 'America/Los_Angeles' }
    );
    // PST = UTC-8 in January
    assert.equal(result.postedAfter, '2026-01-01T08:00:00.000Z');
  });

  it('requires relatedIdentifier pair together', () => {
    assert.throws(
      () =>
        validateListTransactionsParams({
          relatedIdentifierName: 'ORDER_ID'
        }),
      /must be provided together/
    );
  });

  it('rejects invalid transactionStatus', () => {
    assert.throws(
      () =>
        validateListTransactionsParams({
          postedAfter: '2026-01-01T00:00:00Z',
          transactionStatus: 'DONE'
        }),
      /transactionStatus must be one of/
    );
  });

  it('defaults addressSource to orders', () => {
    const result = validateListTransactionsParams({
      postedAfter: '2026-01-01T00:00:00Z'
    });
    assert.equal(result.addressSource, 'orders');
  });

  it('accepts addressSource=report', () => {
    const result = validateListTransactionsParams({
      postedAfter: '2026-01-01T00:00:00Z',
      addressSource: 'report'
    });
    assert.equal(result.addressSource, 'report');
  });

  it('rejects addressSource=report-then-orders', () => {
    assert.throws(
      () =>
        validateListTransactionsParams({
          postedAfter: '2026-01-01T00:00:00Z',
          addressSource: 'report-then-orders'
        }),
      /addressSource must be one of/
    );
  });

  it('rejects invalid addressSource', () => {
    assert.throws(
      () =>
        validateListTransactionsParams({
          postedAfter: '2026-01-01T00:00:00Z',
          addressSource: 'csv'
        }),
      /addressSource must be one of/
    );
  });

  it('defaults responseDetail to slim', () => {
    const result = validateListTransactionsParams({
      postedAfter: '2026-01-01T00:00:00Z'
    });
    assert.equal(result.responseDetail, 'slim');
  });

  it('accepts responseDetail=full', () => {
    const result = validateListTransactionsParams({
      postedAfter: '2026-01-01T00:00:00Z',
      responseDetail: 'full'
    });
    assert.equal(result.responseDetail, 'full');
  });

  it('rejects invalid responseDetail', () => {
    assert.throws(
      () =>
        validateListTransactionsParams({
          postedAfter: '2026-01-01T00:00:00Z',
          responseDetail: 'minimal'
        }),
      /responseDetail must be one of/
    );
  });
});

describe('log sanitizers', () => {
  it('replaces orderIds with orderIdCount', () => {
    assert.deepEqual(
      sanitizeMetricsForLog({
        source: 'orders',
        orderIds: ['111-2222222-3333333', '444-5555555-6666666'],
        reportHits: 1
      }),
      {
        source: 'orders',
        reportHits: 1,
        orderIdCount: 2
      }
    );
  });

  it('redacts S/4 error messages', () => {
    assert.equal(
      sanitizeErrorMessageForLog({
        code: 'S4_API_ERROR',
        message: 'S/4HANA $batch part failed HTTP 400: secret'
      }),
      'S4_API_ERROR'
    );
  });
});

describe('enrichTransactions', () => {
  it('maps shipping address when ORDER_ID is present', () => {
    const transactions = [
      {
        transactionId: 'tx-1',
        transactionType: 'Shipment',
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' }
        ],
        totalAmount: { currencyCode: 'USD', currencyAmount: 10 }
      }
    ];

    const addressByOrderId = new Map([
      [
        '111-2222222-3333333',
        {
          status: 'RESOLVED',
          address: {
            name: 'Jane Doe',
            city: 'Seattle',
            countryCode: 'US'
          }
        }
      ]
    ]);

    const [enriched] = enrichTransactions(transactions, addressByOrderId);
    assert.equal(enriched.shippingAddress.orderId, '111-2222222-3333333');
    assert.equal(enriched.shippingAddress.shippingAddressStatus, 'RESOLVED');
    assert.equal(enriched.shippingAddress.city, 'Seattle');
    assert.equal(enriched.shippingAddress.countryCode, 'US');
  });

  it('marks transactions without ORDER_ID as NOT_APPLICABLE', () => {
    const [enriched] = enrichTransactions(
      [{ transactionId: 'tx-2', relatedIdentifiers: [] }],
      new Map()
    );
    assert.equal(enriched.shippingAddress.shippingAddressStatus, 'NOT_APPLICABLE');
    assert.equal(enriched.shippingAddress.orderId, null);
    assert.equal(extractAmazonOrderId({ relatedIdentifiers: [] }), null);
  });

  it('preserves all Finances transaction fields', () => {
    const transactions = [
      {
        transactionId: 'tx-3',
        transactionType: 'Shipment',
        description: 'Order Payment',
        items: [
          {
            description: 'Item title',
            totalAmount: { currencyCode: 'USD', currencyAmount: 10 },
            contexts: [{ contextType: 'ProductContext', asin: 'B07FGXZQZ1', sku: 'sku-12' }]
          }
        ],
        contexts: [{ contextType: 'AmazonPayContext', storeName: 'Store 1' }],
        breakdowns: [
          {
            breakdownType: 'Sales',
            breakdownAmount: { currencyCode: 'USD', currencyAmount: 10 },
            breakdowns: []
          }
        ],
        relatedIdentifiers: []
      }
    ];

    const [enriched] = enrichTransactions(transactions, new Map(), undefined, {
      responseDetail: 'full'
    });
    assert.equal(enriched.description, 'Order Payment');
    assert.equal(enriched.items[0].contexts[0].asin, 'B07FGXZQZ1');
    assert.equal(enriched.contexts[0].storeName, 'Store 1');
    assert.equal(enriched.breakdowns[0].breakdownType, 'Sales');
  });

  it('keeps Finances item shape when responseDetail=slim (default)', () => {
    const transactions = [
      {
        transactionId: 'tx-slim',
        transactionType: 'Shipment',
        description: 'Order Payment',
        items: [
          {
            description: 'Vitamin D',
            totalAmount: { currencyCode: 'USD', currencyAmount: 12 },
            relatedIdentifiers: [
              {
                itemRelatedIdentifierName: 'ORDER_ADJUSTMENT_ITEM_ID',
                itemRelatedIdentifierValue: 'item-1'
              }
            ],
            contexts: [
              {
                contextType: 'ProductContext',
                asin: 'B07FGXZQZ1',
                sku: 'sku-12',
                quantityShipped: 2
              }
            ],
            breakdowns: [
              {
                breakdownType: 'Sales',
                breakdownAmount: { currencyCode: 'USD', currencyAmount: 12 },
                breakdowns: [
                  {
                    breakdownType: 'ProductCharges',
                    breakdownAmount: { currencyCode: 'USD', currencyAmount: 10 },
                    breakdowns: []
                  }
                ]
              }
            ]
          }
        ],
        contexts: [{ contextType: 'AmazonPayContext', storeName: 'Store' }],
        breakdowns: [{ breakdownType: 'Sales' }],
        relatedIdentifiers: []
      }
    ];
    const [enriched] = enrichTransactions(transactions, new Map());
    assert.equal(enriched.transactionId, 'tx-slim');
    assert.equal(enriched.breakdowns, undefined);
    assert.deepEqual(enriched.contexts, [
      { contextType: 'AmazonPayContext', storeName: 'Store' }
    ]);
    assert.equal(enriched.items.length, 1);
    assert.deepEqual(enriched.items[0], {
      description: 'Vitamin D',
      totalAmount: { currencyCode: 'USD', currencyAmount: 12 },
      relatedIdentifiers: [
        {
          itemRelatedIdentifierName: 'ORDER_ADJUSTMENT_ITEM_ID',
          itemRelatedIdentifierValue: 'item-1'
        }
      ],
      breakdowns: [
        {
          breakdownType: 'Sales',
          breakdownAmount: { currencyCode: 'USD', currencyAmount: 12 },
          breakdowns: [
            {
              breakdownType: 'ProductCharges',
              breakdownAmount: { currencyCode: 'USD', currencyAmount: 10 },
              breakdowns: []
            }
          ]
        }
      ],
      contexts: [
        {
          contextType: 'ProductContext',
          asin: 'B07FGXZQZ1',
          sku: 'sku-12',
          quantityShipped: 2
        }
      ]
    });
    assert.equal(enriched.items[0].sku, undefined);
    assert.equal(enriched.items[0].asin, undefined);
    assert.equal(enriched.items[0].quantityShipped, undefined);
  });
});

describe('isShipmentOrRefund', () => {
  it('keeps only Shipment and Refund', () => {
    assert.equal(isShipmentOrRefund({ transactionType: 'Shipment' }), true);
    assert.equal(isShipmentOrRefund({ transactionType: 'Refund' }), true);
    assert.equal(isShipmentOrRefund({ transactionType: 'refund' }), true);
    assert.equal(isShipmentOrRefund({ transactionType: 'ServiceFee' }), false);
    assert.equal(isShipmentOrRefund({ transactionType: 'Adjustment' }), false);
    assert.equal(isShipmentOrRefund({}), false);
  });
});

describe('partitionByTransactionStatus', () => {
  it('treats only DEFERRED as deferred', () => {
    assert.equal(isDeferredTransaction({ transactionStatus: 'DEFERRED' }), true);
    assert.equal(isDeferredTransaction({ transactionStatus: 'deferred' }), true);
    assert.equal(isDeferredTransaction({ transactionStatus: 'RELEASED' }), false);
    assert.equal(isDeferredTransaction({ transactionStatus: 'DEFERRED_RELEASED' }), false);
  });

  it('splits DEFERRED from RELEASED and drops DEFERRED_RELEASED', () => {
    const { deferred, released } = partitionByTransactionStatus([
      { transactionId: 'd1', transactionStatus: 'DEFERRED' },
      { transactionId: 'r1', transactionStatus: 'RELEASED' },
      { transactionId: 'r2', transactionStatus: 'DEFERRED_RELEASED' },
      { transactionId: 'r3', transactionStatus: 'released' }
    ]);

    assert.deepEqual(
      deferred.map((t) => t.transactionId),
      ['d1']
    );
    assert.deepEqual(
      released.map((t) => t.transactionId),
      ['r1', 'r3']
    );
  });
});

describe('summarizeTransactionGroup', () => {
  it('counts shipments, refunds, unavailable addresses, and errors', () => {
    const group = summarizeTransactionGroup([
      {
        transactionType: 'Shipment',
        shippingAddress: { shippingAddressStatus: 'RESOLVED' }
      },
      {
        transactionType: 'Shipment',
        shippingAddress: { shippingAddressStatus: 'UNAVAILABLE' }
      },
      {
        transactionType: 'Refund',
        shippingAddress: { shippingAddressStatus: 'ERROR' }
      }
    ]);

    assert.equal(group.summary.ShipmentCount, 2);
    assert.equal(group.summary.RefundCount, 1);
    assert.equal(group.summary.unavailableAddresses, 1);
    assert.equal(group.summary.Error, 1);
    assert.equal(group.summary.total, 3);
    assert.equal(group.summary.PostedAfter, null);
    assert.equal(group.summary.PostedBefore, null);
    assert.equal(group.summary.transactionStatus, null);
    assert.equal(group.transactions.length, 3);
  });

  it('includes PostedAfter, PostedBefore, and transactionStatus in summary', () => {
    const group = summarizeTransactionGroup(
      [{ transactionType: 'Shipment', shippingAddress: { shippingAddressStatus: 'RESOLVED' } }],
      {
        postedAfter: '2026-01-01T00:00:00Z',
        postedBefore: '2026-01-31T23:59:59Z',
        transactionStatus: 'DEFERRED'
      }
    );

    assert.equal(group.summary.PostedAfter, '2026-01-01T00:00:00Z');
    assert.equal(group.summary.PostedBefore, '2026-01-31T23:59:59Z');
    assert.equal(group.summary.transactionStatus, 'DEFERRED');
  });

  it('keeps transactionStatus on empty groups', () => {
    const group = summarizeTransactionGroup([], {
      transactionStatus: 'RELEASED'
    });
    assert.equal(group.summary.total, 0);
    assert.equal(group.summary.transactionStatus, 'RELEASED');
  });
});

describe('timezone helpers', () => {
  it('uses UTC when timezone is omitted', async () => {
    const { formatTimestamp, resolveTimezone } = await import('../srv/lib/enrich/timezone.js');
    assert.equal(resolveTimezone(undefined), null);
    assert.equal(resolveTimezone(''), null);
    assert.equal(resolveTimezone('America/New_York'), 'America/New_York');
    assert.equal(formatTimestamp('2026-01-01T08:00:00.000Z', null), '2026-01-01T08:00:00Z');
  });

  it('formats instants in a provided timezone with offset', async () => {
    const { formatInTimezone } = await import('../srv/lib/enrich/timezone.js');
    const formatted = formatInTimezone('2026-01-01T08:00:00.000Z', 'America/Los_Angeles');
    assert.equal(formatted, '2026-01-01T00:00:00-08:00');
  });

  it('formats postedDate during enrichment when timezone is set', () => {
    const [enriched] = enrichTransactions(
      [
        {
          transactionId: 'tx-tz',
          transactionType: 'Shipment',
          postedDate: '2026-01-01T08:00:00.000Z',
          relatedIdentifiers: []
        }
      ],
      new Map(),
      'America/Los_Angeles'
    );
    assert.equal(enriched.postedDate, '2026-01-01T00:00:00-08:00');
  });

  it('keeps UTC postedDate when timezone is omitted', () => {
    const [enriched] = enrichTransactions(
      [
        {
          transactionId: 'tx-utc',
          transactionType: 'Shipment',
          postedDate: '2026-01-01T08:00:00.000Z',
          relatedIdentifiers: []
        }
      ],
      new Map(),
      null
    );
    assert.equal(enriched.postedDate, '2026-01-01T08:00:00Z');
  });
});

describe('FinancesApi.listAllTransactions', () => {
  it('follows nextToken until exhausted', async () => {
    const { FinancesApi } = await import('../srv/lib/amazon/finances-api.js');
    const calls = [];
    const client = {
      async get(_path, { query }) {
        calls.push(query.nextToken || null);
        if (!query.nextToken) {
          return {
            payload: {
              transactions: [{ transactionId: 'tx-1' }],
              nextToken: 'page-2'
            }
          };
        }
        if (query.nextToken === 'page-2') {
          return {
            payload: {
              transactions: [{ transactionId: 'tx-2' }],
              nextToken: 'page-3'
            }
          };
        }
        return {
          payload: {
            transactions: [{ transactionId: 'tx-3' }]
          }
        };
      }
    };

    const api = new FinancesApi(client);
    const result = await api.listAllTransactions({
      postedAfter: '2026-01-01T00:00:00Z'
    });

    assert.deepEqual(
      result.transactions.map((t) => t.transactionId),
      ['tx-1', 'tx-2', 'tx-3']
    );
    assert.equal(result.nextToken, null);
    assert.deepEqual(calls, [null, 'page-2', 'page-3']);
    assert.equal(result.financesTransactionsSeen, 3);
  });

  it('filters while paging when keepTransaction is provided', async () => {
    const { FinancesApi } = await import('../srv/lib/amazon/finances-api.js');
    const client = {
      async get() {
        return {
          payload: {
            transactions: [
              { transactionId: 'ship', transactionType: 'Shipment' },
              { transactionId: 'fee', transactionType: 'ServiceFee' },
              { transactionId: 'ref', transactionType: 'Refund' }
            ]
          }
        };
      }
    };
    const result = await new FinancesApi(client).listAllTransactions(
      { postedAfter: '2026-01-01T00:00:00Z' },
      {
        keepTransaction: (tx) =>
          ['SHIPMENT', 'REFUND'].includes(String(tx.transactionType).toUpperCase())
      }
    );
    assert.deepEqual(
      result.transactions.map((t) => t.transactionId),
      ['ship', 'ref']
    );
    assert.equal(result.financesTransactionsSeen, 3);
  });

  it('stops when the first page has no nextToken', async () => {
    const { FinancesApi } = await import('../srv/lib/amazon/finances-api.js');
    const client = {
      async get() {
        return {
          payload: {
            transactions: [{ transactionId: 'only' }]
          }
        };
      }
    };

    const result = await new FinancesApi(client).listAllTransactions({
      postedAfter: '2026-01-01T00:00:00Z'
    });
    assert.equal(result.transactions.length, 1);
    assert.equal(result.nextToken, null);
  });
});
