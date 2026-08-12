/**
 * OTC_I011_AMZ_Transactions_Enricher
 * ----------------------------------
 * CAP facade over SP-API Finances listTransactions.
 *
 * Operations:
 * - listTransactionsWithShippingAddress — enrich all Shipment/Refund rows
 * - listMissingTransactionsWithShippingAddress — same shape, but only rows
 *   not yet in S/4 (Sales Order Customer Ref / Credit Memo PurchaseOrderByCustomer)
 *
 * Key request params (beyond Finances listTransactions):
 * - timezone — IANA id for postedDate / process timestamps (default UTC)
 * - addressSource — orders (default: getOrder + one report for misses) | report
 * - responseDetail — slim (default: Finances-shaped items + shippingAddress) | full
 *
 * Response: deferred + released groups (by Amazon transactionStatus).
 * Accept: application/xml → ListTransactionsResult (skipped for responseDetail=full).
 */
service AmazonTransactionsService @(
  path     : 'amazon-transactions',
  requires : 'AmazonTransactions.Read'
) {

  /**
   * Shipping enrichment from Orders getOrder (RECIPIENT) and/or Reports
   * GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL. Role-based PII; RDT not
   * required for the _GENERAL report type or Orders v2026-01-01.
   * Status: RESOLVED | NOT_APPLICABLE | UNAVAILABLE (incl. HTTP 404) | ERROR.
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
   * Finances transaction + enrichment.
   * Default responseDetail=slim: header + contexts + items in Finances shape
   * (description, relatedIdentifiers, totalAmount, breakdowns, contexts) +
   * shippingAddress. Transaction-level breakdowns are omitted.
   * Use full for the entire Finances graph.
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
    addressSource          : String,
    /**
     * Response payload size:
     * slim (default: header fields + shippingAddress) | full (entire Finances graph)
     */
    responseDetail         : String
  ) returns ListTransactionsResult;

  /**
   * Same parameters and response as listTransactionsWithShippingAddress.
   * Compares Amazon Shipment / Refund rows to S/4HANA and returns
   * only transactions that are not yet posted (for delayed Finances catch-up).
   *
   * Match rules:
   *   Shipment — Customer Reference = OrderID-ShipmentID (Sales Order)
   *   Refund   — PurchaseOrderByCustomer = REFUND_ID (Credit Memo Request)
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
    addressSource          : String,
    responseDetail         : String
  ) returns ListTransactionsResult;

}
