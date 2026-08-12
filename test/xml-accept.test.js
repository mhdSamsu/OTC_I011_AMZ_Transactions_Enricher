'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jsonToXml, sanitizeTag } from '../srv/lib/http/json-to-xml.js';
import { wantsXml, isLargeEnrichmentPath, shouldSkipXmlConversion } from '../srv/lib/http/xml-accept-middleware.js';

describe('jsonToXml', () => {
  it('converts nested objects and arrays', () => {
    const xml = jsonToXml(
      {
        deferred: {
          summary: { total: 1, ShipmentCount: 1 },
          transactions: [{ transactionId: 'tx-1', transactionType: 'Shipment' }]
        }
      },
      'ListTransactionsResult'
    );

    assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
    assert.match(xml, /<ListTransactionsResult>/);
    assert.match(xml, /<ShipmentCount>1<\/ShipmentCount>/);
    assert.match(xml, /<transactionId>tx-1<\/transactionId>/);
  });

  it('escapes XML special characters', () => {
    const xml = jsonToXml({ note: 'a < b & c > d' }, 'root');
    assert.match(xml, /<note>a &lt; b &amp; c &gt; d<\/note>/);
  });

  it('sanitizes @odata keys', () => {
    assert.equal(sanitizeTag('@odata.context'), '_odata.context');
  });
});

describe('wantsXml', () => {
  it('detects Accept application/xml', () => {
    assert.equal(wantsXml({ headers: { accept: 'application/xml' }, query: {} }), true);
  });

  it('keeps JSON when Accept is application/json', () => {
    assert.equal(wantsXml({ headers: { accept: 'application/json' }, query: {} }), false);
  });

  it('honors $format=xml', () => {
    assert.equal(wantsXml({ headers: {}, query: { $format: 'xml' } }), true);
  });
});

describe('isLargeEnrichmentPath', () => {
  it('detects listTransactions enrichment paths', () => {
    assert.equal(
      isLargeEnrichmentPath({
        path: '/odata/v4/amazon-transactions/listTransactionsWithShippingAddress()'
      }),
      true
    );
    assert.equal(
      isLargeEnrichmentPath({
        url: '/odata/v4/amazon-transactions/listMissingTransactionsWithShippingAddress()'
      }),
      true
    );
    assert.equal(isLargeEnrichmentPath({ path: '/health' }), false);
  });
});

describe('shouldSkipXmlConversion', () => {
  it('allows XML for slim enrich requests (default)', () => {
    assert.equal(
      shouldSkipXmlConversion({
        path: "/odata/v4/amazon-transactions/listTransactionsWithShippingAddress(postedAfter='2026-01-01T00:00:00Z')"
      }),
      false
    );
  });

  it('skips XML when responseDetail=full on enrich paths', () => {
    assert.equal(
      shouldSkipXmlConversion({
        path: "/odata/v4/amazon-transactions/listTransactionsWithShippingAddress(responseDetail='full')"
      }),
      true
    );
  });

  it('does not skip non-enrich paths', () => {
    assert.equal(shouldSkipXmlConversion({ path: '/health' }), false);
  });
});
