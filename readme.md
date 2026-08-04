# OTC_I011_AMZ_Transactions_Enricher (SAP BTP CAP)

CAP service that calls Amazon SP-API **Finances `listTransactions`**, keeps **Shipment** and **Refund** rows, then attaches **shipping address** (city / stateOrRegion / countryCode) for each transaction’s `ORDER_ID`.

Address enrichment (default: **`report-then-orders`**):

1. **Reports API** — one `GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` flat file for a padded time window  
2. **Orders API v2026-01-01 `getOrder`** (`includedData=RECIPIENT`) — only for order IDs the report missed (or if the report fails)

## Endpoint

```
GET /odata/v4/amazon-transactions/listTransactionsWithShippingAddress(
  postedAfter='2026-07-29T16:00:00-07:00',
  postedBefore='2026-07-29T16:30:00-07:00',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles',
  addressSource='report-then-orders'
)
```

**Missing / delayed Finances catch-up** (same parameters and response shape). Returns only Shipment / Refund rows that are **not** yet in S/4HANA:

```
GET /odata/v4/amazon-transactions/listMissingTransactionsWithShippingAddress(
  postedAfter='2026-07-27T00:00:00-07:00',
  postedBefore='2026-07-30T00:00:00-07:00',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles'
)
```

| Amazon type | Match to S/4 sales order |
| --- | --- |
| Shipment | Customer Reference (`PurchaseOrderByCustomer`) = `{OrderID}-{ShipmentID}` |
| Refund | Customer Reference = `OrderID` **and** SKU multiset = Material multiset (Amazon SKU with >1 `-` drops last `-<segment>` before compare) |

Requires BTP destination **`S4HANA_SALES`** (or `S4_DESTINATION`). S/4 OData is called with **axios** using OData V2 **`$batch`** (multipart GET parts + CSRF) against the destination URL/auth (optional `TrustAll` / `sap-client`):

| OData entity | Path (default) | Used for |
| --- | --- | --- |
| `A_SalesOrder` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` | Shipment match |
| `A_CreditMemoRequest` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` | Refund match |

Query parameters match SP-API `listTransactions`, plus optional `timezone` (IANA id).  
When `timezone` is omitted, timestamps stay in **UTC** (`...Z`).

**Response format**

- Default / `Accept: application/json` → JSON  
- `Accept: application/xml` (or `?$format=xml`) → XML  

**Response shape** — Shipment/Refund rows split by Amazon `transactionStatus`:

```json
{
  "deferred": {
    "transactions": [],
    "summary": {
      "PostedAfter": "2026-07-29T16:00:00-07:00",
      "PostedBefore": "2026-07-29T16:30:00-07:00",
      "ShipmentCount": 2,
      "RefundCount": 1,
      "unavailableAddresses": 0,
      "Error": 0,
      "total": 3
    }
  },
  "released": {
    "transactions": [],
    "summary": { }
  },
  "timezone": "America/Los_Angeles",
  "processStart": "...",
  "processEnd": "...",
  "processTime": "12345ms"
}
```

| Group | `transactionStatus` |
| --- | --- |
| `deferred` | `DEFERRED` |
| `released` | `RELEASED`, `DEFERRED_RELEASED` |

Per-transaction `shippingAddress.shippingAddressStatus`: `RESOLVED` \| `NOT_APPLICABLE` \| `UNAVAILABLE` \| `ERROR`.

## How address enrichment works

```text
listTransactions → filter Shipment/Refund → collect ORDER_IDs
        ↓
buildReportWindow(postedAfter/Before ± lookback/lookahead)
        ↓
createReport → poll getReport → getReportDocument → parse TSV
        ↓
Map orderId → { city, stateOrRegion, countryCode }
        ↓
missing IDs → getOrder (v2026-01-01, includedData=RECIPIENT)
```

| `addressSource` | Behaviour |
| --- | --- |
| `report-then-orders` (default) | Report first; `getOrder` for misses / report failure |
| `report` | Report only; misses stay `UNAVAILABLE` |
| `orders` | `getOrder` only (no report) |

Report windows are padded because Finances uses **posted** time while the orders report uses **last-updated** time. Defaults: lookback **120** minutes, lookahead **15** minutes.

Watch CF / local logs for `address resolution` (`reportHits`, `ordersCalls`, `reportMs`, `ordersMs`) to tune lookback.

## BTP Destination (credentials)

Create HTTP destination **`Amazon_SP_API`** (or set `SP_API_DESTINATION`):

| Property | Value |
| --- | --- |
| URL | `https://sellingpartnerapi-na.amazon.com` (or EU / FE host) |
| ProxyType | Internet |
| Authentication | BasicAuthentication |
| User | LWA client id |
| Password | LWA client secret |

**Additional properties**

| Key | Value |
| --- | --- |
| `REFRESH_TOKEN` | Seller refresh token |
| `REGION` | `NA` \| `EU` \| `FE` |

Optional `TIMEZONE` (destination / env) applies only when the request omits `timezone`. A per-call `timezone` query parameter overrides it.

Also create HTTP destination **`S4HANA_SALES`** to the S/4HANA host (Basic or OAuth). For local on-prem TLS hostname mismatches (Postman with SSL verification off), set destination property **`TrustAll=true`** and **`sap-client=100`** as needed.

## Configuration (env / MTA / Destination)

Also set on the CAP app via `mta.yaml` `properties:` or local `.env`.

### API paths (host comes from Destination URL)

| Key | Default |
| --- | --- |
| `SP_API_ORDERS_PATH` | `/orders/2026-01-01/orders` |
| `SP_API_FINANCES_TRANSACTIONS_PATH` | `/finances/2024-06-19/transactions` |
| `SP_API_CREATE_REPORT_PATH` | `/reports/2021-06-30/reports` |
| `SP_API_REPORT_DOCUMENT_PATH` | `/reports/2021-06-30/documents` |
| `S4_DESTINATION` | `S4HANA_SALES` |
| `S4_SALES_ORDER_PATH` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` |
| `S4_CREDIT_MEMO_PATH` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` |
| `S4_FILTER_BATCH_SIZE` | `50` (refs per GET part inside `$batch`) |
| `S4_BATCH_MAX_REQUESTS` | `50` (GET parts per `$batch` POST) |

### Address report tuning

| Key | Default |
| --- | --- |
| `SP_API_ORDERS_REPORT_TYPE` | `GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` |
| `SP_API_REPORT_POLL_INTERVAL_MS` | `5000` |
| `SP_API_REPORT_POLL_TIMEOUT_MS` | `300000` |
| `SP_API_REPORT_LOOKBACK_MINUTES` | `120` |
| `SP_API_REPORT_LOOKAHEAD_MINUTES` | `15` |
| `SP_API_REPORT_MAX_BYTES` | `67108864` |

### Orders `getOrder` rate limit & HTTP client

| Key | Default |
| --- | --- |
| `SP_API_GET_ORDER_RATE` | `0.5` (requests/sec) |
| `SP_API_GET_ORDER_BURST` | `30` |
| `SP_API_MAX_RETRIES` | `4` (up to 5 attempts; honors `Retry-After` on 429) |
| `SP_API_TIMEOUT_MS` | `30000` |
| `SP_API_USER_AGENT` | `OTC_I011_AMZ_Transactions_Enricher/1.0 (...)` |
| `SP_API_MAX_TRANSACTION_PAGES` | `500` |

Keep **`instances: 1`** in `mta.yaml`. Concurrent enrichments share one Orders token bucket and the same Amazon quota.

## Local run

1. Copy `.env.example` → `.env`.  
2. Set the `destinations` JSON in `.env` (same shape as BTP destinations; Cloud SDK local lookup).
   Include both `Amazon_SP_API` and `S4HANA_SALES`.
3. `npm install`  
4. `npm run watch` → http://localhost:4004  
5. Auth: mocked user `alice` / `alice` (role `AmazonTransactions.Read`).

Example local `destinations` value (single line):

```json
[{"name":"Amazon_SP_API","url":"https://sellingpartnerapi-na.amazon.com","authentication":"BasicAuthentication","username":"amzn1.application-oa2-client.xxxxxxxx","password":"xxxxxxxx","REFRESH_TOKEN":"Atzr|xxxxxxxx","REGION":"NA"},{"name":"S4HANA_SALES","url":"https://your-s4-host.example.com:44300","authentication":"BasicAuthentication","username":"S4_API_USER","password":"S4_API_PASSWORD","TrustAll":"true","sap-client":"100"}]
```

For refund matching, axios `$batch`-reads Credit Memo Requests at `S4_CREDIT_MEMO_PATH` (`A_CreditMemoRequest` + `$expand=to_Item`).

```bash
npm test
```

## BTP deploy

```bash
mbt build
cf deploy mta_archives/OTC_I011_AMZ_Transactions_Enricher_1.0.0.mtar
```

Ensure destination **`Amazon_SP_API`** exists in the subaccount. Assign role collection **AmazonTransactionsReaders** to callers (e.g. CPI OAuth client).

For long windows, align CPI HTTP Receiver timeout with realistic `processTime` (report ~1–3+ min; each leftover `getOrder` is paced at ~0.5 rps). Stagger US/CA jobs so they do not overlap.

## Amazon prerequisites

- Finances API access for `listTransactions`  
- **Reports API** for the orders flat-file report  
- **Orders API v2026-01-01** + **Direct-to-Consumer Shipping (Restricted)** role for recipient / shipping fields  
- App authorized with a seller refresh token  

RDT is **not** required for the `_GENERAL` report type or Orders v2026-01-01 (role-based PII).

## Security notes

- Secrets only via BTP Destination (or local `destinations` JSON for hybrid)  
- XSUAA scope `AmazonTransactions.Read` required in production  
- Only city / stateOrRegion / countryCode are returned; street, name, phone, and postal code are dropped  
- Shipping addresses are never written to application logs  
