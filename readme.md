# OTC_I011_AMZ_Transactions_Enricher (SAP BTP CAP)

CAP service that calls Amazon SP-API **Finances `listTransactions`**, keeps **Shipment** and **Refund** rows, then attaches **shipping address** (city / stateOrRegion / countryCode) for each transaction’s `ORDER_ID`.

Address enrichment (default: **`orders`**):

1. **Orders API v2026-01-01 `getOrder`** (`includedData=RECIPIENT`)  
2. **One** Reports API call (`GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`) only for order IDs still missing an address  
3. Optional **`addressSource=report`** — report only (skip getOrder)

![AMZ Transactions Enricher — Architecture](docs/amz-transactions-enricher-architecture.png)

## Code map

| Path | Role |
| --- | --- |
| `srv/amazon-transactions-service.cds` / `.js` | OData contract + thin CAP adapter |
| `srv/lib/enrich/transaction-enricher.js` | Pipeline composition root (pull → optional S/4 → address → combine) |
| `srv/lib/enrich/enrich-transactions.js` | Slim/full projection, ORDER_ID, DEFERRED/RELEASED |
| `srv/lib/address/address-resolver.js` | `orders` (getOrder + report misses) / `report` strategies |
| `srv/lib/amazon/orders-api.js` | getOrder + 800-call pause + 429 counter reset |
| `srv/lib/amazon/orders-report-api.js` | create / poll / download / parse orders report |
| `srv/lib/amazon/finances-api.js` | listTransactions paging |
| `srv/lib/s4/s4-sales-order-match.js` | Missing-tx match keys (Shipment / Refund) |
| `srv/lib/http/xml-accept-middleware.js` | Accept XML → convert (skip `responseDetail=full`) |
| `srv/server.js` | compression, `/health`, XML middleware |

## Endpoint

```
GET /odata/v4/amazon-transactions/listTransactionsWithShippingAddress(
  postedAfter='2026-07-29T16:00:00-07:00',
  postedBefore='2026-07-29T16:30:00-07:00',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles',
  addressSource='orders',
  responseDetail='slim'
)
```

**`responseDetail`** (default **`slim`**): header fields + **`contexts`** + **`items`** in Finances shape (`description`, `totalAmount`, `relatedIdentifiers`, **`breakdowns`**, **`contexts`**) + `shippingAddress`. Transaction-level `breakdowns` are omitted. Use `responseDetail='full'` for the entire Finances graph. Responses are **gzip**-compressed when the client sends `Accept-Encoding: gzip`.

**Response format**

- Default / `Accept: application/json` → JSON  
- `Accept: application/xml` (or `?$format=xml`) → XML with root **`ListTransactionsResult`** (works with default **`slim`**)  
- XML conversion is **skipped** only for enrich calls with `responseDetail='full'` (too large), or when `XML_ACCEPT_ENRICH=false`

**Missing / delayed Finances catch-up** (same parameters and response shape). Returns only Shipment / Refund rows that are **not** yet in S/4HANA:

```
GET /odata/v4/amazon-transactions/listMissingTransactionsWithShippingAddress(
  postedAfter='2026-07-27T00:00:00-07:00',
  postedBefore='2026-07-30T00:00:00-07:00',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles'
)
```

| Amazon type | Match to S/4 |
| --- | --- |
| Shipment | Sales Order Customer Reference (`PurchaseOrderByCustomer`) = `{OrderID}-{ShipmentID}` |
| Refund | Credit Memo Request: `PurchaseOrderByCustomer` = `REFUND_ID` |

Requires BTP destination **`S425_ODATA`** (or `S4_DESTINATION`). S/4 OData is called with the **SAP Cloud SDK HTTP client** (Connectivity-aware) using OData V2 **`$batch`**. OnPremise destinations need Cloud Connector + the app’s Connectivity binding.

| OData entity | Path (default) | Used for |
| --- | --- | --- |
| `A_SalesOrder` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` | Shipment match |
| `A_CreditMemoRequest` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` | Refund match |

Query parameters match SP-API `listTransactions`, plus optional `timezone` (IANA id).  
When `timezone` is omitted, timestamps stay in **UTC** (`...Z`).

**Response shape** — Shipment/Refund rows split by Amazon `transactionStatus`:

```json
{
  "deferred": {
    "transactions": [],
    "summary": {
      "PostedAfter": "2026-07-29T16:00:00-07:00",
      "PostedBefore": "2026-07-29T16:30:00-07:00",
      "transactionStatus": "DEFERRED",
      "ShipmentCount": 2,
      "RefundCount": 1,
      "unavailableAddresses": 0,
      "Error": 0,
      "total": 3
    }
  },
  "released": {
    "transactions": [],
    "summary": {
      "PostedAfter": "2026-07-29T16:00:00-07:00",
      "PostedBefore": "2026-07-29T16:30:00-07:00",
      "transactionStatus": "RELEASED",
      "ShipmentCount": 0,
      "RefundCount": 0,
      "unavailableAddresses": 0,
      "Error": 0,
      "total": 0
    }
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
| `released` | `RELEASED` |

`DEFERRED_RELEASED` is ignored (not returned). Request `transactionStatus` accepts only `DEFERRED` or `RELEASED`.

Per-transaction `shippingAddress.shippingAddressStatus`:

| Status | Meaning |
| --- | --- |
| `RESOLVED` | City / stateOrRegion / countryCode filled |
| `NOT_APPLICABLE` | Transaction has no `ORDER_ID` |
| `UNAVAILABLE` | No address yet — includes getOrder with empty recipient, **HTTP 404 (order not found)**, and report misses |
| `ERROR` | getOrder failed after retries (e.g. **429**, 403, network) — not used for 404 |

`UNAVAILABLE` and `ERROR` both participate in the default **one XML report** fallback when `addressSource=orders`.

## How address enrichment works

**Default (`orders`) — optimized:**

```text
listTransactions → filter Shipment/Refund → collect ORDER_IDs
        ↓
getOrder (v2026-01-01, includedData=RECIPIENT) per order
  (404 → UNAVAILABLE; empty recipient → UNAVAILABLE; 429/other → ERROR)
        ↓
collect misses (UNAVAILABLE / ERROR)
        ↓
if misses: ONE createReport → poll → download → parse XML
        ↓
fill only misses from report (skip report entirely when none)
```

**Optional (`report`):**

```text
listTransactions → filter Shipment/Refund → collect ORDER_IDs
        ↓
ONE createReport (XML by last update) → parse
        ↓
Map orderId → { city, stateOrRegion, countryCode }
(misses stay UNAVAILABLE — no getOrder)
```

| `addressSource` | Behaviour |
| --- | --- |
| `orders` (default) | `getOrder` first; **one** report for remaining misses |
| `report` | Report only; misses stay `UNAVAILABLE` |

Report type default: **`GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`** (City / State / Country under `FulfillmentData/Address`). Flat-file remains available via `SP_API_ORDERS_REPORT_TYPE=GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`.

Report windows are padded because Finances uses **posted** time while the orders report uses **last-updated** time. Defaults: lookback **120** minutes, lookahead **15** minutes. Fallback needs `postedAfter` + `marketplaceId`; if the report fails in `orders` mode, getOrder results are kept (`UNAVAILABLE` / `ERROR`).

**Ops logs** (step + completion — no order ID lists):

Each request logs timed stages, then a final summary:

| Log | Meaning |
| --- | --- |
| `Pull Transactions completed` | Finances pull + Shipment/Refund filter (`duration` / `elapsedMs`) |
| `Match S/4 completed` | Only for `listMissing…` (S/4 lookup + missing filter) |
| `Resolve Address completed` | getOrder / report address resolution |
| `Combine Address completed` | Join addresses onto txs + DEFERRED/RELEASED split |
| `list… completed` | End-to-end totals (`processStart` / `processEnd` / `processTime`) |

| Field | Meaning |
| --- | --- |
| `ordersCalls` / `ordersSuccesses` / `ordersErrors` | getOrder volume (`ordersErrors` excludes HTTP 404 → `UNAVAILABLE`) |
| `orders429Count` / `ordersSuccessesBeforeFirst429` | Throttle signal (quota tuning) |
| `SP-API HTTP 429 received — will retry` | Every real 429 before wait/retry; also after every **800** getOrder calls since last pause/429 (`reason: ORDERS_MAX_CALLS_BEFORE_WAIT`, then `waitMs` and continue). A real 429 (retries exhausted) resets that counter. |
| `Orders getOrder HTTP 429 after retries` | First order whose getOrder still 429 after all retries |
| `reportFallback` / `reportFallbackCandidates` / `reportHits` | Whether the one XML report ran and how many misses it filled |
| `reportMs` / `ordersMs` | Timing for lookback / CPI timeout planning |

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

Also create HTTP destination **`S425_ODATA`** to the S/4HANA host. Authentication: **Basic** (or OAuth2ClientCredentials if configured on the destination — Cloud SDK injects tokens). For **OnPremise** / Cloud Connector destinations set `ProxyType: OnPremise` (app binds **Connectivity**). For local TLS hostname mismatches only, `TrustAll=true` is allowed in development — **never** enable TrustAll on BTP production destinations; use a hostname covered by the server certificate. Optional `sap-client=100` as needed.

## Configuration (env / MTA / Destination)

Also set on the CAP app via `mta.yaml` `properties:` or local `.env`.

### API paths (host comes from Destination URL)

| Key | Default |
| --- | --- |
| `SP_API_ORDERS_PATH` | `/orders/2026-01-01/orders` |
| `SP_API_ORDERS_MAX_CALLS_BEFORE_WAIT` | `800` (pause after this many getOrder calls, then continue) |
| `SP_API_ORDERS_RETRY_WAIT_MS` | `60000` (Orders retry / max-call pause wait) |
| `SP_API_FINANCES_TRANSACTIONS_PATH` | `/finances/2024-06-19/transactions` |
| `SP_API_CREATE_REPORT_PATH` | `/reports/2021-06-30/reports` |
| `SP_API_REPORT_DOCUMENT_PATH` | `/reports/2021-06-30/documents` |
| `S4_DESTINATION` | `S425_ODATA` |
| `S4_SALES_ORDER_PATH` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` |
| `S4_CREDIT_MEMO_PATH` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` |
| `S4_FILTER_BATCH_SIZE` | `50` (refs per GET part inside `$batch`) |
| `S4_BATCH_MAX_REQUESTS` | `50` (GET parts per `$batch` POST) |
| `S4_TIMEOUT_MS` | `120000` |

### Address report tuning

| Key | Default |
| --- | --- |
| `SP_API_ORDERS_REPORT_TYPE` | `GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` |
| `SP_API_REPORT_POLL_INTERVAL_MS` | `5000` |
| `SP_API_REPORT_POLL_TIMEOUT_MS` | `300000` |
| `SP_API_REPORT_LOOKBACK_MINUTES` | `120` |
| `SP_API_REPORT_LOOKAHEAD_MINUTES` | `15` |
| `SP_API_REPORT_MAX_BYTES` | `67108864` (compressed download cap) |
| `SP_API_REPORT_MAX_DECOMPRESSED_BYTES` | `67108864` (gunzip / uncompressed cap) |

### SP-API HTTP client (Finances / Orders / Reports)

| Key | Default |
| --- | --- |
| `SP_API_MAX_RETRIES` | `3` (retry only after failure: 429 / 5xx / network; Finances/Reports honor `Retry-After`; Orders getOrder always waits **1 minute** between retries) |
| `SP_API_TIMEOUT_MS` | `30000` |
| `SP_API_USER_AGENT` | `OTC_I011_AMZ_Transactions_Enricher/1.0 (...)` |
| `SP_API_MAX_TRANSACTION_PAGES` | `500` |

All Amazon SP-API calls share this client. Success never retries; on throttling/errors the client waits and retries up to `SP_API_MAX_RETRIES`. Orders `getOrder` always uses a fixed **60s** retry wait (ignores `Retry-After` / exponential backoff).

Keep **`instances: 1`** in `mta.yaml`. Concurrent enrichments share the same Amazon quota.

## Local run

1. Copy `.env.example` → `.env`.  
2. Set the `destinations` JSON in `.env` (same shape as BTP destinations; Cloud SDK local lookup).
   Include both `Amazon_SP_API` and `S425_ODATA`.
3. `npm install`  
4. `npm run watch` → http://localhost:4004  
5. Auth: mocked user `alice` / `alice` (role `AmazonTransactions.Read`).

Example local `destinations` value (single line):

```json
[{"name":"Amazon_SP_API","url":"https://sellingpartnerapi-na.amazon.com","authentication":"BasicAuthentication","username":"amzn1.application-oa2-client.xxxxxxxx","password":"xxxxxxxx","REFRESH_TOKEN":"Atzr|xxxxxxxx","REGION":"NA"},{"name":"S425_ODATA","url":"https://your-s4-host.example.com:44300","authentication":"BasicAuthentication","username":"S4_API_USER","password":"S4_API_PASSWORD","TrustAll":"true","sap-client":"100"}]
```

For refund matching, Cloud SDK `$batch`-reads Credit Memo Requests at `S4_CREDIT_MEMO_PATH` (`A_CreditMemoRequest`), filtering by `PurchaseOrderByCustomer` (`REFUND_ID`).

```bash
npm test
```

## BTP deploy

```bash
mbt build
cf deploy mta_archives/OTC_I011_AMZ_Transactions_Enricher_1.0.0.mtar
```

Ensure destinations **`Amazon_SP_API`** and **`S425_ODATA`** exist in the subaccount. Assign role collections:
- **AmazonTransactionsReaders** → `listTransactionsWithShippingAddress`
- **AmazonTransactionsS4Reconcilers** → `listMissingTransactionsWithShippingAddress` (S/4 OData)

Deploy binds **Destination**, **Connectivity** (for OnPremise S/4), **XSUAA**, and **Application Logging**. Health check: `GET /health` → `{ "status": "UP" }`.

For long windows, align CPI HTTP Receiver timeout with realistic `processTime`:

- `getOrder` per unique order (Amazon default ~0.5 rps / burst ~30; retries on 429/5xx)  
- plus **at most one** report poll (up to `SP_API_REPORT_POLL_TIMEOUT_MS`, default 5 min) when addresses are still missing  

Prefer windows under a few hours; stagger US/CA jobs so they do not overlap. Keep **`instances: 1`**.

## Amazon prerequisites

- Finances API access for `listTransactions`  
- **Orders API v2026-01-01** + **Direct-to-Consumer Shipping (Restricted)** role for recipient / shipping fields  
- **Reports API** for `GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` (default address fallback / `addressSource=report`)  
- App authorized with a seller refresh token  

RDT is **not** required for the `_GENERAL` report type or Orders v2026-01-01 (role-based PII).

## Security notes

- Secrets only via BTP Destination (or local `destinations` JSON for hybrid)  
- XSUAA scopes: `AmazonTransactions.Read` and `AmazonTransactions.S4Reconcile.Read`  
- Only city / stateOrRegion / countryCode are returned; street, name, phone, and postal code are dropped  
- Shipping addresses and Amazon order ID lists are not written to application logs  
- **Do not** set `TrustAll` / `S4_TRUST_ALL` on production destinations (blocked when `NODE_ENV=production` or on CF)
