/**
 * OTC_I011_AMZ_Transactions_Enricher
 * ----------------------------------
 * CAP facade over SP-API Finances listTransactions, with optional S/4HANA
 * missing-transaction catch-up (Sales Order / Credit Memo Request match).
 * Shipping address enrichment uses Reports and/or Orders getOrder.
 */
service AmazonTransactionsService @(
  path     : 'amazon-transactions',
  requires : 'AmazonTransactions.Read'
) {

  /**
   * Shipping enrichment from Reports flat file (ship-city/state/country)
   * and/or Orders getOrder + RECIPIENT. Role-based PII; RDT not required
   * for the _GENERAL report type or Orders v2026-01-01.
   */
  type ShippingAddress {
    orderId                 : String;
    shippingAddressStatus   : String; // RESOLVED | NOT_APPLICABLE | UNAVAILABLE | ERROR
    shippingAddressMessage  : String;
    city                    : String;
    stateOrRegion           : String;
    countryCode             : String;
  }

  type CurrencyAmount {
    currencyCode   : String(3);
    currencyAmount : Decimal(15, 2);
  }

  type MarketplaceDetails {
    marketplaceId   : String;
    marketplaceName : String;
  }

  type RelatedIdentifier {
    relatedIdentifierName  : String;
    relatedIdentifierValue : String;
  }

  type SellingPartnerMetadata {
    sellingPartnerId : String;
    accountType      : String;
    marketplaceId    : String;
  }

  type ItemRelatedIdentifier {
    itemRelatedIdentifierName  : String;
    itemRelatedIdentifierValue : String;
  }

  /**
   * Money movement detail from Finances (nested up to 3 levels; @open keeps deeper levels).
   */
  @open
  type BreakdownLeaf {
    breakdownType   : String;
    breakdownAmount : CurrencyAmount;
  }

  @open
  type BreakdownNested {
    breakdownType   : String;
    breakdownAmount : CurrencyAmount;
    breakdowns      : many BreakdownLeaf;
  }

  @open
  type Breakdown {
    breakdownType   : String;
    breakdownAmount : CurrencyAmount;
    breakdowns      : many BreakdownNested;
  }

  /**
   * Flat union of Finances Context variants (Product, AmazonPay, Payments, etc.).
   */
  @open
  type TransactionContext {
    contextType         : String;
    asin                : String;
    sku                 : String;
    quantityShipped     : Integer;
    fulfillmentNetwork  : String;
    storeName           : String;
    orderType           : String;
    channel             : String;
    paymentType         : String;
    paymentMethod       : String;
    paymentReference    : String;
    paymentDate         : Timestamp;
    deferralReason      : String;
    maturityDate        : Timestamp;
    startTime           : Timestamp;
    endTime             : Timestamp;
  }

  @open
  type TransactionItem {
    description        : String;
    relatedIdentifiers : many ItemRelatedIdentifier;
    totalAmount        : CurrencyAmount;
    breakdowns         : many Breakdown;
    contexts           : many TransactionContext;
  }

  /**
   * Full Finances Transaction payload, plus enrichment fields.
   * @open keeps any extra Amazon properties in the OData response.
   */
  @open
  type EnrichedTransaction {
    sellingPartnerMetadata  : SellingPartnerMetadata;
    relatedIdentifiers      : many RelatedIdentifier;
    transactionType         : String;
    transactionId           : String;
    transactionStatus       : String;
    description             : String;
    postedDate              : Timestamp;
    totalAmount             : CurrencyAmount;
    marketplaceDetails      : MarketplaceDetails;
    items                   : many TransactionItem;
    contexts                : many TransactionContext;
    breakdowns              : many Breakdown;
    shippingAddress         : ShippingAddress;
  }

  /**
   * Counts for one deferred/released bucket.
   */
  type TransactionStatusSummary {
    PostedAfter            : String;
    PostedBefore           : String;
    /**
     * Bucket status: DEFERRED (deferred group) or RELEASED (released group).
     * Always set, including when the group has zero transactions.
     */
    transactionStatus      : String;
    ShipmentCount          : Integer;
    RefundCount            : Integer;
    unavailableAddresses   : Integer;
    Error                  : Integer;
    total                  : Integer;
  }

  /**
   * One bucket (deferred or released) with its transactions and summary counts.
   */
  type TransactionStatusGroup {
    transactions           : many EnrichedTransaction;
    summary                : TransactionStatusSummary;
  }

  type ListTransactionsResult {
    /**
     * transactionStatus = DEFERRED (funds currently held).
     */
    deferred               : TransactionStatusGroup;
    /**
     * transactionStatus = RELEASED (funds available).
     * DEFERRED_RELEASED rows are ignored.
     */
    released               : TransactionStatusGroup;
    /**
     * IANA time zone used for processStart/processEnd and postedDate.
     * Null/empty when omitted — timestamps stay in UTC (Z).
     */
    timezone               : String;
    processStart           : String;
    processEnd             : String;
    processTime            : String; // e.g. "1234ms"
  }

  /**
   * Combines Finances listTransactions + Reports/Orders shipping address.
   * Automatically follows Amazon nextToken until all pages are fetched.
   *
   * Example (OData V4):
   *   GET /odata/v4/amazon-transactions/listTransactionsWithShippingAddress(
   *     postedAfter='2026-01-01T00:00:00Z',
   *     marketplaceId='ATVPDKIKX0DER'
   *   )
   */
  function listTransactionsWithShippingAddress(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    /**
     * Optional IANA zone (e.g. America/New_York).
     * When omitted, timestamps stay in UTC format.
     */
    timezone               : String,
    /**
     * Shipping address strategy:
     * orders (default: getOrder then one report for misses) | report
     */
    addressSource          : String
  ) returns ListTransactionsResult;

  /**
   * Same parameters and response as listTransactionsWithShippingAddress.
   * Compares Amazon Shipment / Refund rows to S/4HANA and returns
   * only transactions that are not yet posted (for delayed Finances catch-up).
   *
   * Match rules:
   *   Shipment — Customer Reference = OrderID-ShipmentID (Sales Order)
   *   Refund   — PurchaseOrderByCustomer = REFUND_ID
   *              OR (Material = SKU AND AssignmentReference = OrderID without hyphens)
   *              (Amazon SKU: if >1 hyphen, strip last -<segment> before Material compare)
   *
   * Requires scope AmazonTransactions.S4Reconcile.Read (S/4 OData via destination).
   */
  @(requires: 'AmazonTransactions.S4Reconcile.Read')
  function listMissingTransactionsWithShippingAddress(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    timezone               : String,
    addressSource          : String
  ) returns ListTransactionsResult;

}
