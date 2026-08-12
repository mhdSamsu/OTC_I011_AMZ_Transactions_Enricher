'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { OrdersReportApi, parseOrdersFlatFile, parseOrdersXmlFile } from '../srv/lib/amazon/orders-report-api.js';
import {
  AddressResolver,
  ADDRESS_SOURCES,
  buildReportWindow
} from '../srv/lib/address/address-resolver.js';

const HEADER = [
  'amazon-order-id',
  'merchant-order-id',
  'purchase-date',
  'last-updated-date',
  'order-status',
  'order-item-id',
  'ship-city',
  'ship-state',
  'ship-postal-code',
  'ship-country'
].join('\t');

function row(orderId, city, state, country, itemId = '1') {
  return [
    orderId,
    'M-1',
    '2026-07-29T20:00:00+00:00',
    '2026-07-29T23:10:00+00:00',
    'Shipped',
    itemId,
    city,
    state,
    '98101',
    country
  ].join('\t');
}

function flatFile(rows) {
  return [HEADER, ...rows].join('\n');
}

function stubDocumentFetch(body, { gzip = false, contentType = 'text/plain; charset=utf-8' } = {}) {
  const payload = gzip ? gzipSync(Buffer.from(body, 'utf8')) : Buffer.from(body, 'utf8');
  const seen = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null)
      },
      async arrayBuffer() {
        return payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
      }
    };
  };

  return {
    seen,
    restore() {
      globalThis.fetch = originalFetch;
    }
  };
}

function stubReportClient({ statuses = ['DONE'] } = {}) {
  const calls = [];
  let pollIndex = 0;

  return {
    calls,
    async post(path, body) {
      calls.push({ method: 'POST', path, body });
      return { reportId: 'REPORT-1' };
    },
    async get(path) {
      calls.push({ method: 'GET', path });
      if (path.startsWith('/reports/2021-06-30/reports/')) {
        const processingStatus = statuses[Math.min(pollIndex, statuses.length - 1)];
        pollIndex += 1;
        return {
          processingStatus,
          reportDocumentId: processingStatus === 'DONE' ? 'DOC-1' : undefined
        };
      }
      return { url: 'https://s3.invalid/report', compressionAlgorithm: 'GZIP' };
    }
  };
}

const FAST_LIMITS = {
  createRatePerSecond: 1000,
  createBurst: 50,
  pollRatePerSecond: 1000,
  pollBurst: 50,
  documentRatePerSecond: 1000,
  documentBurst: 50,
  pollIntervalMs: 500
};

describe('parseOrdersFlatFile', () => {
  it('indexes addresses by order id and keeps the row that has data', () => {
    const { addresses, rowCount } = parseOrdersFlatFile(
      flatFile([
        row('111-0000001-0000001', 'Seattle', 'WA', 'US'),
        row('111-0000001-0000001', '', '', '', '2'),
        row('111-0000002-0000002', 'Toronto', 'ON', 'CA')
      ])
    );

    assert.equal(rowCount, 3);
    assert.equal(addresses.size, 2);
    assert.deepEqual(addresses.get('111-0000001-0000001'), {
      city: 'Seattle',
      stateOrRegion: 'WA',
      countryCode: 'US'
    });
    assert.equal(addresses.get('111-0000002-0000002').countryCode, 'CA');
  });

  it('rejects a file without the amazon-order-id column', () => {
    assert.throws(() => parseOrdersFlatFile('a\tb\nx\ty'), /amazon-order-id/);
  });
});

describe('parseOrdersXmlFile', () => {
  it('indexes City/State/Country from FulfillmentData Address', () => {
    const xml = `<?xml version="1.0"?>
<AmazonEnvelope>
  <Message>
    <Order>
      <AmazonOrderID>111-0000001-0000001</AmazonOrderID>
      <FulfillmentData>
        <Address>
          <City>Seattle</City>
          <State>WA</State>
          <PostalCode>98101</PostalCode>
          <Country>US</Country>
        </Address>
      </FulfillmentData>
    </Order>
    <Order>
      <AmazonOrderID>111-0000002-0000002</AmazonOrderID>
      <FulfillmentData>
        <Address>
          <City></City>
          <State></State>
          <Country></Country>
        </Address>
      </FulfillmentData>
    </Order>
  </Message>
</AmazonEnvelope>`;

    const { addresses, rowCount } = parseOrdersXmlFile(xml);
    assert.equal(rowCount, 2);
    assert.deepEqual(addresses.get('111-0000001-0000001'), {
      city: 'Seattle',
      stateOrRegion: 'WA',
      countryCode: 'US'
    });
    assert.equal(addresses.get('111-0000002-0000002').city, null);
  });

  it('indexes only neededOrderIds when provided', () => {
    const xml = `<?xml version="1.0"?>
<AmazonEnvelope>
  <Message>
    <Order>
      <AmazonOrderID>111-0000001-0000001</AmazonOrderID>
      <FulfillmentData><Address><City>Seattle</City><State>WA</State><Country>US</Country></Address></FulfillmentData>
    </Order>
    <Order>
      <AmazonOrderID>111-0000002-0000002</AmazonOrderID>
      <FulfillmentData><Address><City>Austin</City><State>TX</State><Country>US</Country></Address></FulfillmentData>
    </Order>
  </Message>
</AmazonEnvelope>`;
    const { addresses, rowCount } = parseOrdersXmlFile(xml, {
      neededOrderIds: ['111-0000002-0000002']
    });
    assert.equal(rowCount, 2);
    assert.equal(addresses.has('111-0000001-0000001'), false);
    assert.equal(addresses.get('111-0000002-0000002').city, 'Austin');
  });
});

describe('OrdersReportApi', () => {
  it('creates, polls, downloads and parses one XML report by default', async () => {
    const client = stubReportClient({ statuses: ['IN_QUEUE', 'IN_PROGRESS', 'DONE'] });
    const xml = `<?xml version="1.0"?><AmazonEnvelope><Message>
      <Order>
        <AmazonOrderID>111-0000001-0000001</AmazonOrderID>
        <FulfillmentData><Address>
          <City>Seattle</City><State>WA</State><Country>US</Country>
        </Address></FulfillmentData>
      </Order>
    </Message></AmazonEnvelope>`;
    const download = stubDocumentFetch(xml, {
      gzip: true,
      contentType: 'application/xml; charset=utf-8'
    });

    try {
      const api = new OrdersReportApi(client, FAST_LIMITS);
      const result = await api.fetchAddressIndex({
        dataStartTime: '2026-07-29T20:00:00.000Z',
        dataEndTime: '2026-07-29T23:59:00.000Z',
        marketplaceIds: ['ATVPDKIKX0DER']
      });

      assert.equal(result.processingStatus, 'DONE');
      assert.equal(result.addresses.get('111-0000001-0000001').city, 'Seattle');

      const create = client.calls.find((c) => c.method === 'POST');
      assert.equal(create.path, '/reports/2021-06-30/reports');
      assert.equal(
        create.body.reportType,
        'GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL'
      );
      assert.equal(download.seen.length, 1);
      assert.ok(!('x-amz-access-token' in (download.seen[0].init?.headers || {})));
    } finally {
      download.restore();
    }
  });

  it('still parses flat-file reports when that report type is configured', async () => {
    const client = stubReportClient({ statuses: ['DONE'] });
    const download = stubDocumentFetch(
      flatFile([row('111-0000001-0000001', 'Seattle', 'WA', 'US')])
    );

    try {
      const api = new OrdersReportApi(client, {
        ...FAST_LIMITS,
        reportType: 'GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL'
      });
      const result = await api.fetchAddressIndex({
        dataStartTime: '2026-07-29T20:00:00.000Z',
        marketplaceIds: ['ATVPDKIKX0DER']
      });
      assert.equal(result.addresses.get('111-0000001-0000001').city, 'Seattle');
    } finally {
      download.restore();
    }
  });

  it('treats CANCELLED as an empty window rather than an error', async () => {
    const client = stubReportClient({ statuses: ['CANCELLED'] });
    const api = new OrdersReportApi(client, FAST_LIMITS);

    const result = await api.fetchAddressIndex({
      dataStartTime: '2026-07-29T20:00:00.000Z',
      marketplaceIds: ['ATVPDKIKX0DER']
    });

    assert.equal(result.processingStatus, 'CANCELLED');
    assert.equal(result.addresses.size, 0);
  });
});

describe('buildReportWindow', () => {
  it('pads the posted window and keeps dataEndTime in the past', () => {
    const window = buildReportWindow(
      {
        postedAfter: '2026-07-29T23:00:00.000Z',
        postedBefore: '2026-07-29T23:30:00.000Z'
      },
      { lookbackMs: 60 * 60 * 1000, lookaheadMs: 15 * 60 * 1000 }
    );

    assert.equal(window.dataStartTime, '2026-07-29T22:00:00.000Z');
    assert.equal(window.dataEndTime, '2026-07-29T23:45:00.000Z');
  });
});

describe('AddressResolver', () => {
  const ORDER_IDS = ['111-0000001-0000001', '111-0000002-0000002'];

  function ordersApiStub(resultsById = {}) {
    const requested = [];
    return {
      requested,
      async getShippingAddressesByOrderIds(ids) {
        requested.push([...ids]);
        return {
          addresses: new Map(
            ids.map((id) => {
              if (resultsById[id]) {
                return [id, resultsById[id]];
              }
              return [
                id,
                {
                  status: 'RESOLVED',
                  address: { city: 'FromOrders', stateOrRegion: 'WA', countryCode: 'US' },
                  message: null
                }
              ];
            })
          ),
          stats: {
            ordersSuccesses: ids.length,
            ordersErrors: 0,
            orders429Count: 0,
            ordersSuccessesBeforeFirst429: null
          }
        };
      }
    };
  }

  function reportApiStub(index, { fail = false } = {}) {
    return {
      calls: 0,
      async fetchAddressIndex() {
        this.calls += 1;
        if (fail) {
          throw Object.assign(new Error('report broke'), { code: 'REPORT_TIMEOUT' });
        }
        return {
          addresses: new Map(Object.entries(index)),
          reportId: 'REPORT-1',
          processingStatus: 'DONE',
          rowCount: Object.keys(index).length,
          bytes: 128
        };
      }
    };
  }

  it('resolves everything from the report without calling getOrder', async () => {
    const ordersApi = ordersApiStub();
    const reportApi = reportApiStub({
      [ORDER_IDS[0]]: { city: 'Seattle', stateOrRegion: 'WA', countryCode: 'US' },
      [ORDER_IDS[1]]: { city: 'Toronto', stateOrRegion: 'ON', countryCode: 'CA' }
    });
    const resolver = new AddressResolver({
      ordersApi,
      reportApi
    });

    const { addresses, metrics } = await resolver.resolve(ORDER_IDS, {
      marketplaceId: 'ATVPDKIKX0DER',
      postedAfter: '2026-07-29T23:00:00.000Z',
      postedBefore: '2026-07-29T23:30:00.000Z',
      source: ADDRESS_SOURCES.REPORT
    });

    assert.equal(reportApi.calls, 1);
    assert.equal(metrics.reportHits, 2);
    assert.equal(metrics.ordersCalls, 0);
    assert.equal(ordersApi.requested.length, 0);
    assert.equal(addresses.get(ORDER_IDS[1]).address.city, 'Toronto');
  });

  it('marks report misses as UNAVAILABLE without calling getOrder', async () => {
    const ordersApi = ordersApiStub();
    const reportApi = reportApiStub({
      [ORDER_IDS[0]]: { city: 'Seattle', stateOrRegion: 'WA', countryCode: 'US' }
    });
    const resolver = new AddressResolver({
      ordersApi,
      reportApi
    });

    const { addresses, metrics } = await resolver.resolve(ORDER_IDS, {
      marketplaceId: 'ATVPDKIKX0DER',
      postedAfter: '2026-07-29T23:00:00.000Z',
      source: ADDRESS_SOURCES.REPORT
    });

    assert.equal(ordersApi.requested.length, 0);
    assert.equal(metrics.reportHits, 1);
    assert.equal(metrics.ordersCalls, 0);
    assert.equal(addresses.get(ORDER_IDS[0]).address.city, 'Seattle');
    assert.equal(addresses.get(ORDER_IDS[1]).status, 'UNAVAILABLE');
  });

  it('surfaces report failure when source is report', async () => {
    const ordersApi = ordersApiStub();
    const reportApi = reportApiStub({}, { fail: true });
    const resolver = new AddressResolver({
      ordersApi,
      reportApi
    });

    await assert.rejects(
      () =>
        resolver.resolve(ORDER_IDS, {
          marketplaceId: 'ATVPDKIKX0DER',
          postedAfter: '2026-07-29T23:00:00.000Z',
          source: ADDRESS_SOURCES.REPORT
        }),
      /report broke/
    );
    assert.equal(ordersApi.requested.length, 0);
  });

  it('uses getOrder and skips report when all addresses resolve', async () => {
    const ordersApi = ordersApiStub();
    const reportApi = reportApiStub({});
    const resolver = new AddressResolver({
      ordersApi,
      reportApi
    });

    const { metrics, addresses } = await resolver.resolve(ORDER_IDS, {
      marketplaceId: 'ATVPDKIKX0DER',
      postedAfter: '2026-07-29T23:00:00.000Z',
      source: ADDRESS_SOURCES.ORDERS
    });

    assert.equal(reportApi.calls, 0);
    assert.equal(metrics.reportUsed, false);
    assert.equal(metrics.reportFallback, false);
    assert.equal(metrics.ordersCalls, 2);
    assert.equal(addresses.get(ORDER_IDS[0]).address.city, 'FromOrders');
  });

  it('runs one report fallback only for getOrder misses', async () => {
    const ordersApi = ordersApiStub({
      [ORDER_IDS[0]]: {
        status: 'RESOLVED',
        address: { city: 'Seattle', stateOrRegion: 'WA', countryCode: 'US' },
        message: null
      },
      [ORDER_IDS[1]]: {
        status: 'UNAVAILABLE',
        address: null,
        message: null
      }
    });
    const reportApi = reportApiStub({
      [ORDER_IDS[1]]: { city: 'Toronto', stateOrRegion: 'ON', countryCode: 'CA' }
    });
    const resolver = new AddressResolver({ ordersApi, reportApi });

    const { addresses, metrics } = await resolver.resolve(ORDER_IDS, {
      marketplaceId: 'ATVPDKIKX0DER',
      postedAfter: '2026-07-29T23:00:00.000Z',
      source: ADDRESS_SOURCES.ORDERS
    });

    assert.equal(reportApi.calls, 1);
    assert.equal(metrics.reportFallback, true);
    assert.equal(metrics.reportFallbackCandidates, 1);
    assert.equal(metrics.reportHits, 1);
    assert.equal(addresses.get(ORDER_IDS[0]).address.city, 'Seattle');
    assert.equal(addresses.get(ORDER_IDS[1]).status, 'RESOLVED');
    assert.equal(addresses.get(ORDER_IDS[1]).address.city, 'Toronto');
  });

  it('keeps getOrder errors when report fallback fails', async () => {
    const ordersApi = ordersApiStub({
      [ORDER_IDS[0]]: {
        status: 'ERROR',
        address: null,
        message: 'Orders API rate limit exceeded (HTTP 429). Retries exhausted; retry later.'
      }
    });
    const reportApi = reportApiStub({}, { fail: true });
    const resolver = new AddressResolver({ ordersApi, reportApi });

    const { addresses, metrics } = await resolver.resolve([ORDER_IDS[0]], {
      marketplaceId: 'ATVPDKIKX0DER',
      postedAfter: '2026-07-29T23:00:00.000Z',
      source: ADDRESS_SOURCES.ORDERS
    });

    assert.equal(metrics.reportFallback, false);
    assert.equal(metrics.reportError, 'REPORT_TIMEOUT');
    assert.equal(addresses.get(ORDER_IDS[0]).status, 'ERROR');
  });
});
