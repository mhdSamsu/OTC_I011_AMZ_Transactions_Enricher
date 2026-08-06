'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildShipmentCustomerReference,
  collectRefundCustomerReferences,
  collectRefundLookupKeys,
  collectShipmentCustomerReferences,
  filterMissingTransactions,
  isTransactionPostedInS4,
  normalizeAmzSkuForMaterialMatch,
  normalizeOrderIdForAssignment
} from '../srv/lib/s4-sales-order-match.js';
import {
  buildODataBatchBody,
  parseODataBatchResponse,
  splitEntityPath,
  assertTrustAllAllowed
} from '../srv/lib/s4-http.js';
import { S4SalesOrderApi } from '../srv/lib/s4-sales-order-api.js';
import {
  buildRefundLookupFilter,
  S4CreditMemoApi
} from '../srv/lib/s4-credit-memo-api.js';
import {
  extractRelatedIdentifier,
  extractTransactionSkus,
  extractTotalAmount
} from '../srv/lib/enrich-transactions.js';

function shipmentTx(overrides = {}) {
  return {
    transactionType: 'Shipment',
    transactionId: 'ship-1',
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
      { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'X1Y2Z3' }
    ],
    totalAmount: { currencyCode: 'USD', currencyAmount: 40 },
    ...overrides
  };
}

function refundTx(overrides = {}) {
  return {
    transactionType: 'Refund',
    transactionId: 'ref-1',
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
      { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.abc123' }
    ],
    totalAmount: { currencyCode: 'USD', currencyAmount: -25.5 },
    items: [
      {
        contexts: [{ contextType: 'ProductContext', sku: 'SKU-A' }],
        relatedIdentifiers: []
      },
      {
        contexts: [{ contextType: 'ProductContext', sku: 'SKU-B' }],
        relatedIdentifiers: []
      }
    ],
    ...overrides
  };
}

describe('OData $batch helpers', () => {
  it('splits entity path into service root and entity', () => {
    assert.deepEqual(
      splitEntityPath('/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder'),
      {
        serviceRootPath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV',
        entityName: 'A_SalesOrder'
      }
    );
  });

  it('builds multipart body with CRLF and GET parts', () => {
    const body = buildODataBatchBody('batch_x', [
      "A_SalesOrder?%24filter=PurchaseOrderByCustomer%20eq%20'a'"
    ]);
    assert.match(body, /^--batch_x\r\n/);
    assert.match(body, /GET A_SalesOrder\?/);
    assert.match(body, /--batch_x--/);
  });

  it('parses multipart batch response JSON parts', () => {
    const boundary = 'batch_resp';
    const payload = JSON.stringify({
      d: { results: [{ SalesOrder: '1' }] }
    });
    const body = [
      `--${boundary}`,
      'Content-Type: application/http',
      '',
      'HTTP/1.1 200 OK',
      'Content-Type: application/json',
      '',
      payload,
      `--${boundary}--`,
      ''
    ].join('\r\n');

    const parts = parseODataBatchResponse(
      `multipart/mixed; boundary=${boundary}`,
      body
    );
    assert.equal(parts.length, 1);
    assert.equal(parts[0].d.results[0].SalesOrder, '1');
  });

  it('fails batch parts without echoing response body', () => {
    const boundary = 'batch_err';
    const body = [
      `--${boundary}`,
      'Content-Type: application/http',
      '',
      'HTTP/1.1 400 Bad Request',
      'Content-Type: application/json',
      '',
      '{"error":{"message":"secret customer ref"}}',
      `--${boundary}--`,
      ''
    ].join('\r\n');

    assert.throws(
      () =>
        parseODataBatchResponse(`multipart/mixed; boundary=${boundary}`, body),
      (err) =>
        err.code === 'S4_API_ERROR' &&
        !String(err.message).includes('secret customer ref')
    );
  });
});

describe('extract helpers for S/4 matching', () => {
  it('reads SHIPMENT_ID and SKUs', () => {
    const tx = shipmentTx();
    assert.equal(extractRelatedIdentifier(tx, 'SHIPMENT_ID'), 'X1Y2Z3');
    assert.equal(extractTotalAmount(refundTx()), -25.5);
    assert.deepEqual(extractTransactionSkus(refundTx()), ['SKU-A', 'SKU-B']);
  });
});

describe('buildShipmentCustomerReference', () => {
  it('joins OrderID-ShipmentID', () => {
    assert.equal(
      buildShipmentCustomerReference(shipmentTx()),
      '111-2222222-3333333-X1Y2Z3'
    );
  });

  it('returns null when shipment id is missing', () => {
    assert.equal(
      buildShipmentCustomerReference(
        shipmentTx({
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' }
          ]
        })
      ),
      null
    );
  });
});

describe('isTransactionPostedInS4', () => {
  it('matches shipment by customer reference', () => {
    const salesOrders = [
      {
        customerReference: '111-2222222-3333333-X1Y2Z3'
      }
    ];
    assert.equal(isTransactionPostedInS4(shipmentTx(), salesOrders, []), true);
    assert.equal(
      isTransactionPostedInS4(shipmentTx(), [{ customerReference: 'other' }], []),
      false
    );
  });

  it('matches refund by PurchaseOrderByCustomer = REFUND_ID', () => {
    const creditMemos = [
      {
        customerReference: 'amzn1.refund.abc123',
        assignmentReference: '',
        materials: []
      }
    ];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), true);
  });

  it('does not match refund PO path on OrderID', () => {
    const creditMemos = [
      {
        customerReference: '111-2222222-3333333',
        assignmentReference: '',
        materials: []
      }
    ];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), false);
  });

  it('matches refund by AssignmentReference + Material', () => {
    const creditMemos = [
      {
        customerReference: '',
        assignmentReference: '11122222223333333',
        materials: ['SKU-A']
      }
    ];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), true);
  });

  it('rejects refund when AssignmentReference matches but Material does not', () => {
    const creditMemos = [
      {
        customerReference: '',
        assignmentReference: '11122222223333333',
        materials: ['OTHER-SKU']
      }
    ];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), false);
  });

  it('rejects refund when neither REFUND_ID nor Assignment+Material match', () => {
    const creditMemos = [
      {
        customerReference: 'other-refund',
        assignmentReference: '999',
        materials: ['SKU-A', 'SKU-B']
      }
    ];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), false);
  });

  it('strips trailing Amazon SKU segment when matching Material', () => {
    const creditMemos = [
      {
        customerReference: '',
        assignmentReference: '11122222223333333',
        materials: ['SKU-A']
      }
    ];
    const tx = refundTx({
      items: [
        {
          contexts: [{ contextType: 'ProductContext', sku: 'SKU-A-US' }],
          relatedIdentifiers: []
        }
      ]
    });
    assert.equal(isTransactionPostedInS4(tx, [], creditMemos), true);
  });
});

describe('normalizeOrderIdForAssignment', () => {
  it('strips hyphens from Amazon order id', () => {
    assert.equal(
      normalizeOrderIdForAssignment('112-2766703-1949010'),
      '11227667031949010'
    );
  });
});

describe('assertTrustAllAllowed', () => {
  it('blocks TrustAll when NODE_ENV=production', () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.throws(
        () =>
          assertTrustAllAllowed({
            originalProperties: { TrustAll: 'true' }
          }),
        /not allowed in production/
      );
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

describe('normalizeAmzSkuForMaterialMatch', () => {
  it('keeps SKU with zero or one hyphen', () => {
    assert.equal(normalizeAmzSkuForMaterialMatch('SKU'), 'SKU');
    assert.equal(normalizeAmzSkuForMaterialMatch('SKU-A'), 'SKU-A');
  });

  it('removes last hyphen segment when more than one hyphen', () => {
    assert.equal(normalizeAmzSkuForMaterialMatch('SKU-A-US'), 'SKU-A');
    assert.equal(normalizeAmzSkuForMaterialMatch('A-B-C-D'), 'A-B-C');
  });
});

describe('filterMissingTransactions', () => {
  it('keeps only unposted shipment and refund rows', () => {
    const postedShipment = shipmentTx({ transactionId: 'posted' });
    const missingShipment = shipmentTx({
      transactionId: 'missing',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'ABC' }
      ]
    });
    const missingRefund = refundTx({ transactionId: 'missing-refund' });

    const salesOrders = [
      {
        customerReference: '111-2222222-3333333-X1Y2Z3'
      }
    ];
    const creditMemos = [];

    const missing = filterMissingTransactions(
      [postedShipment, missingShipment, missingRefund],
      salesOrders,
      creditMemos
    );

    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['missing', 'missing-refund']
    );
  });

  it('collects shipment refs and refund lookup keys separately', () => {
    const shipmentRefs = collectShipmentCustomerReferences([shipmentTx(), refundTx()]);
    const refundRefs = collectRefundCustomerReferences([shipmentTx(), refundTx()]);
    const lookup = collectRefundLookupKeys([shipmentTx(), refundTx()]);
    assert.deepEqual(shipmentRefs, ['111-2222222-3333333-X1Y2Z3']);
    assert.deepEqual(refundRefs, ['amzn1.refund.abc123']);
    assert.deepEqual(lookup, {
      refundIds: ['amzn1.refund.abc123'],
      assignmentRefs: ['11122222223333333']
    });
  });
});

describe('S4SalesOrderApi', () => {
  it('queries S/4 via OData $batch with filter chunks', async () => {
    const calls = [];
    const api = new S4SalesOrderApi(
      {
        destinationName: 'S4HANA_SALES',
        salesOrderPath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder',
        shipmentCustomerRefField: 'PurchaseOrderByCustomer',
        filterBatchSize: 2,
        batchMaxRequests: 50
      },
      {
        httpBatch: async (opts) => {
          calls.push(opts);
          return opts.queries.map(() => ({
            d: {
              results: [
                {
                  SalesOrder: '5000001',
                  PurchaseOrderByCustomer: '111-2222222-3333333'
                }
              ]
            }
          }));
        }
      }
    );

    const rows = await api.findByCustomerReferences([
      'ref-1',
      'ref-2',
      'ref-3'
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].queries.length, 2);
    assert.match(
      calls[0].queries[0].$filter,
      /PurchaseOrderByCustomer eq 'ref-1'/
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      salesOrder: '5000001',
      customerReference: '111-2222222-3333333'
    });
  });
});

describe('S4CreditMemoApi', () => {
  it('queries credit memos by REFUND_ID or AssignmentReference via OData $batch', async () => {
    const calls = [];
    const api = new S4CreditMemoApi(
      {
        destinationName: 'S4HANA_SALES',
        creditMemoPath:
          '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest',
        refundCustomerRefField: 'PurchaseOrderByCustomer',
        refundAssignmentRefField: 'AssignmentReference',
        refundItemNavigation: 'to_Item',
        refundMaterialField: 'Material',
        filterBatchSize: 2,
        batchMaxRequests: 50
      },
      {
        httpBatch: async (opts) => {
          calls.push(opts);
          return opts.queries.map(() => ({
            d: {
              results: [
                {
                  PurchaseOrderByCustomer: 'amzn1.refund.abc123',
                  AssignmentReference: '11122222223333333',
                  to_Item: {
                    results: [{ Material: 'SKU-A' }, { Material: 'SKU-B' }]
                  }
                }
              ]
            }
          }));
        }
      }
    );

    const rows = await api.findByCustomerReferences({
      refundIds: ['rid-1', 'rid-2', 'rid-3'],
      assignmentRefs: ['11122222223333333']
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].queries.length, 2);
    assert.equal(calls[0].queries[0].$expand, 'to_Item');
    assert.equal(
      calls[0].queries[0].$select,
      'PurchaseOrderByCustomer,AssignmentReference,to_Item/Material'
    );
    assert.match(
      calls[0].queries[0].$filter,
      /PurchaseOrderByCustomer eq 'rid-1' or PurchaseOrderByCustomer eq 'rid-2'/
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      customerReference: 'amzn1.refund.abc123',
      assignmentReference: '11122222223333333',
      materials: ['SKU-A', 'SKU-B']
    });
  });

  it('builds refund lookup filter with REFUND_ID and hyphenless AssignmentReference', () => {
    const filter = buildRefundLookupFilter(
      {
        refundIds: ['amzn1.refund.xyz'],
        assignmentRefs: ['11227667031949010']
      },
      'PurchaseOrderByCustomer',
      'AssignmentReference'
    );
    assert.equal(
      filter,
      "PurchaseOrderByCustomer eq 'amzn1.refund.xyz' or AssignmentReference eq '11227667031949010'"
    );
  });
});
