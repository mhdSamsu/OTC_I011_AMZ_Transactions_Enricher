# OTC_I011_AMZ_Transactions_Enricher (SAP BTP CAP)

CAP service that calls Amazon SP-API **Finances `listTransactions`**, resolves each transaction's `ORDER_ID`, then calls **Orders `getOrder`** to attach **shipping address** PII.

## Endpoint

```
GET /odata/v4/amazon-transactions/listTransactionsWithShippingAddress(
  postedAfter='2026-01-01T00:00:00Z',
  postedBefore='2026-01-31T00:00:00Z',
  marketplaceId='ATVPDKIKX0DER',
  transactionStatus='RELEASED',
  relatedIdentifierName='ORDER_ID',
  relatedIdentifierValue='111-2222222-3333333',
  timezone='America/New_York'
)
```

Query parameters match SP-API `listTransactions`, plus optional `timezone` (IANA id).
When `timezone` is omitted, timestamps stay in **UTC** (`...Z`).

Response format:

- Default / `Accept: application/json` → JSON
- `Accept: application/xml` (or `?$format=xml`) → XML

Response splits Shipment/Refund rows by Amazon `transactionStatus`:

```json
{
  "deferred": {
    "transactions": [],
    "summary": {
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
      "ShipmentCount": 2,
      "RefundCount": 1,
      "unavailableAddresses": 0,
      "Error": 0,
      "total": 3
    }
  }
}
```

- `deferred` — `transactionStatus = DEFERRED`
- `released` — `RELEASED` and `DEFERRED_RELEASED`

## BTP Destination (required for credentials)

Create an HTTP destination named **`Amazon_SP_API`** (or set `SP_API_DESTINATION`):

| Property | Value |
| --- | --- |
| URL | `https://sellingpartnerapi-na.amazon.com` (or EU / FE host) |
| ProxyType | Internet |
| Authentication | BasicAuthentication |
| User | LWA client id |
| Password | LWA client secret |

**Additional properties:**

| Key | Value |
| --- | --- |
| `REFRESH_TOKEN` | Seller refresh token |
| `REGION` | `NA` \| `EU` \| `FE` |

**Optional tuning** (Destination additional properties or local `.env`; defaults below):

| Key | Default |
| --- | --- |
| `TIMEZONE` | _(none — UTC unless request/destination sets it)_ |
| `SP_API_GET_ORDERS_RATE` | `0.0167` (getOrders requests/sec) |
| `SP_API_GET_ORDERS_BURST` | `20` |
| `SP_API_GET_ORDER_RATE` | `0.5` (getOrder fallback requests/sec) |
| `SP_API_GET_ORDER_BURST` | `30` |
| `SP_API_MAX_RETRIES` | `4` |
| `SP_API_TIMEOUT_MS` | `30000` |
| `SP_API_USER_AGENT` | `OTC_I011_AMZ_Transactions_Enricher/1.0 (Language=Node.js; Platform=SAP-BTP-CAP)` |
| `SP_API_MAX_TRANSACTION_PAGES` | `500` |

Optional `TIMEZONE` (destination / env) is used only when the request omits `timezone`. A per-call `timezone` query parameter overrides it.

## Local run

1. Copy `.env.example` → `.env`.
2. Set the `destinations` JSON in `.env` with the same properties as the BTP destination (Cloud SDK local lookup).
3. `npm install`
4. `npm run watch`
5. Authenticate as mocked user `alice` / `alice` (role `AmazonTransactions.Read`).

## BTP deploy

```bash
mbt build
cf deploy mta_archives/OTC_I011_AMZ_Transactions_Enricher_1.0.0.mtar
```

Ensure destination **`Amazon_SP_API`** exists in the subaccount. Assign role collection **AmazonTransactionsReaders** to callers.

For BTP services and monthly cost, see [docs/BTP-Services-and-Monthly-Cost.md](docs/BTP-Services-and-Monthly-Cost.md).

## Amazon prerequisites

- Finances API access for `listTransactions`
- Orders API + **Direct-to-Consumer Shipping (Restricted)** role for shipping address
- App authorized with a seller refresh token

## Security notes

- Secrets only via BTP Destination (or local `destinations` JSON for hybrid)
- XSUAA scope `AmazonTransactions.Read` required in production
- Shipping addresses are never written to application logs
