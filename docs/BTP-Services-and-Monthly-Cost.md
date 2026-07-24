# BTP Services & Monthly Cost — OTC_I011_AMZ_Transactions_Enricher

This document describes the **SAP BTP services** used by `OTC_I011_AMZ_Transactions_Enricher` and how **monthly cost** is calculated.

> **Scope:** SAP BTP only (Cloud Foundry + platform services).  
> Amazon SP-API call charges are **not** included (typically $0 from Amazon).

---

## 1. Solution overview

The application is a **Node.js CAP service** deployed to **SAP BTP Cloud Foundry**. It:

1. Calls Amazon SP-API Finances `listTransactions`
2. Filters to **Shipment** and **Refund** only, then splits into **deferred** (`DEFERRED`) vs **released** (`RELEASED` / `DEFERRED_RELEASED`)
3. Calls Orders `getOrder` for shipping address enrichment
4. Exposes an OData endpoint secured by **XSUAA**
5. Loads Amazon LWA credentials from a **BTP Destination** (`Amazon_SP_API`)

Defined in `mta.yaml`:

| Module / resource | Name |
| --- | --- |
| Application module | `OTC_I011_AMZ_Transactions_Enricher-srv` |
| Auth service | `OTC_I011_AMZ_Transactions_Enricher-auth` (XSUAA) |
| Connectivity | `OTC_I011_AMZ_Transactions_Enricher-destination` (Destination) |

---

## 2. Services used

### 2.1 Cloud Foundry Runtime (application host) — **billable**

| Attribute | Value |
| --- | --- |
| App name | `OTC_I011_AMZ_Transactions_Enricher-srv` |
| Runtime | Cloud Foundry / Node.js buildpack |
| Memory | **256 MB** (`0.25 GB`) |
| Instances | **1** |
| Disk | 512 MB |
| Role | Hosts the CAP OData API and outbound SP-API calls |

**This is the primary BTP cost driver.**

Billing unit: **GB-hour** (memory allocated × hours the app is staged/running).

---

### 2.2 Authorization & Trust Management (XSUAA) — usually **included / no separate charge**

| Attribute | Value |
| --- | --- |
| Service | `xsuaa` |
| Plan | `application` |
| Instance | `OTC_I011_AMZ_Transactions_Enricher-auth` |
| Role | OAuth2 / scopes (`AmazonTransactions.Read`), role collection `AmazonTransactionsReaders` |

Typical commercial treatment: covered by the BTP subaccount / platform entitlement; **not charged per API call**.

---

### 2.3 Destination service — usually **free / included**

| Attribute | Value |
| --- | --- |
| Service | `destination` |
| Plan | `lite` |
| Instance | `OTC_I011_AMZ_Transactions_Enricher-destination` |
| Role | Stores / resolves destination **`Amazon_SP_API`** (URL, Basic Auth LWA client id/secret, `REFRESH_TOKEN`, `REGION`) |

Typical commercial treatment: **lite plan is included** with the subaccount; no meaningful monthly line item for this app.

---

### 2.4 Services **not** used (no cost from this MTA)

| Service | Used? |
| --- | --- |
| SAP HANA Cloud / database | No |
| Integration Suite | No |
| Event Mesh | No |
| Connectivity (Cloud Connector) | No (Internet destination only) |
| HTML5 Application Repository / Approuter | No (API-only module) |

---

## 3. How monthly cost is calculated (verified against SAP CF Runtime docs)

### 3.1 What the Monitoring & Troubleshooting guide covers

SAP Help: [Monitoring and Troubleshooting (Cloud Foundry Runtime)](https://help.sap.com/docs/cf-runtime/cloud-foundry-runtime/monitoring-and-troubleshooting)

That page is primarily about **operational** health (logs, metrics, troubleshooting). It does **not** replace commercial metering rules. Cost/consumption for CF Runtime is defined under **Service Plans and Metering** and related Help/Community guidance from SAP.

Use monitoring to **right-size memory** (which drives cost); use metering rules below to **estimate the bill**.

### 3.2 Official metering rules (consumption-based: CPEA / Pay-As-You-Go)

Per SAP Product Expert guidance (aligned with SAP Help Portal metering examples):

| Step | Rule |
| --- | --- |
| 1 | Billable memory = **reserved Memory Quota per instance** (`modules.parameters.memory` in `mta.yaml`), **not** actual RAM used |
| 2 | Default if unset = **1024 MB** |
| 3 | Reported each hour via CF App Usage events (`memory_in_mb_per_instance` × instances) |
| 4 | End of month: sum hourly GB values, **divide by 730**, then **round up to the next full GB** |
| 5 | That **whole-GB** figure is what is charged under consumption-based models |

Source (SAP Community, Product Topic Expert — references SAP Help Portal calculation):  
[Optimise your SAP BTP, Cloud Foundry runtime costs](https://community.sap.com/t5/technology-blog-posts-by-sap/optimise-your-sap-btp-cloud-foundry-runtime-costs/ba-p/13523291)

Related SAP Help: [Service Plans and Metering for Cloud Foundry Runtime](https://help.sap.com/docs/btp/sap-business-technology-platform/service-plans-and-metering-for-cloud-foundry-runtime) · [Service Plans and Metering (cf-runtime library)](https://help.sap.com/docs/cf-runtime/cloud-foundry-runtime/service-plans-and-metering)

### 3.3 Verified calculation for this app

From `mta.yaml`:

```yaml
memory: 256M
instances: 1
```

**Always-on for a full commercial month (~730 hours):**

```
Reserved memory        = 256 MB = 0.25 GB per instance
Hourly consumption     = 0.25 GB × 1 instance = 0.25 GB
Month sum (730 hours)  = 0.25 × 730 = 182.5 GB·hours (intermediate)
Average GB             = 182.5 ÷ 730 = 0.25 GB
Billable (round up)    = ceil(0.25) = 1 GB
```

| Scenario | Average reserved GB | Billable GB / month (ceil) |
| --- | --- | --- |
| Always-on **256 MB** × 1 (this app) | 0.25 | **1 GB** |
| Always-on **512 MB** × 1 | 0.50 | **1 GB** |
| Always-on **1024 MB** × 1 | 1.00 | **1 GB** |
| Always-on **1025 MB** × 1 | ~1.00+ | **2 GB** |
| App **stopped** all month | 0 | **0 GB** |

> Important correction vs older “180 GB-hours × unit price” shortcuts: under SAP’s documented consumption model, **256 MB always-on bills as 1 GB**, same as 512 MB or 1 GB reserved — because of **ceil to next full GB**.

### 3.4 Where to get the unit price ($)

1. [SAP Discovery Center — Cloud Foundry Runtime](https://discovery-center.cloud.sap/serviceCatalog/cloud-foundry-runtime?region=all) / [Estimator](https://discovery-center.cloud.sap/estimator)
2. **BTP Cockpit → Usage Analytics** (actual billed consumption) — see also KBA [2842000](https://userapps.support.sap.com/sap/support/knowledge/en/2842000)

```
Monthly cost ≈ Billable GB (after ceil) × Your contract price per GB (or equivalent credit rate)
```

### 3.5 Illustrative monthly estimate (always-on 256 MB)

| Billable quantity | Notes |
| --- | --- |
| **1 GB** CF Runtime / month | After SAP round-up rule |

Exact $ = `1 × (your Discovery Center / contract GB price)`.  
XSUAA + Destination (lite) remain typically **~$0** incremental.

**Monitoring tip (from SAP cost-optimisation guidance):** compare **Memory Quota** (reserved, billed) vs **Memory Usage** (actual) in the CF app UI / Application Logging. If usage stays far below 256 MB you can keep 256 MB; raising memory toward 1 GB does **not** increase the ceil bill until you cross into the next full GB after averaging — but raising past ~1 GB average **does**.

---

## 4. Cost summary table

| BTP service | Plan / size | Metering (SAP) | Est. monthly impact |
| --- | --- | --- | --- |
| Cloud Foundry Runtime | 256 MB, 1 instance | Reserved memory → hourly → /730 → **ceil GB** | **~1 GB billed** if always on |
| XSUAA | `application` | Platform / included | **~$0** |
| Destination | `lite` | Included | **~$0** |
| HANA / Integration Suite | — | — | **Not used** |

---

## 5. Ways to reduce monthly cost

1. **Stop the app** when unused (`cf stop OTC_I011_AMZ_Transactions_Enricher-srv`) — GB-hours drop.
2. Keep memory at **256 MB** unless monitoring shows OOM.
3. Use **1 instance** (already configured); scale only if needed.
4. Prefer scheduled/batch clients over keeping idle traffic patterns that force scale-out (not applicable at 1×256 MB today).
5. Confirm whether your account already includes **CF Runtime entitlement** (credits / free tier / subscription pack).

---

## 6. Current deployment blocker (your org)

The CF org **Nordic Naturals_northern-lights-test-account** was observed with quota name **`SUBSCRIPTION_QUOTA`**:

| Limit | Value |
| --- | --- |
| App memory | **0 MB** |
| App instances | **0** |
| Routes | **0** |
| Service instances | **500** (allowed) |

Meaning: **services can be created**, but **apps/routes cannot run** until a Cloud Foundry **application runtime** quota is assigned.

Until that is fixed, there is **no productive CF Runtime spend** for this app (and no running URL).

---

## 7. What to ask your BTP admin

1. Entitle the subaccount with **Cloud Foundry Runtime** (memory).
2. Assign an org/space quota with **memory + routes** (not empty `SUBSCRIPTION_QUOTA`).
3. Share the **contract unit price** for CF Runtime (or CPEA credit rate).
4. After deploy, review **Usage Analytics** monthly for `Cloud Foundry Runtime` GB-hours.

---

## 8. Official SAP documentation (primary sources)

Use these SAP Help Portal / Discovery Center pages for authoritative definitions, plans, and pricing. Prefer them over unofficial blogs for commercial decisions.

### 8.1 Cloud Foundry Runtime (main cost driver)

| Document | What it covers | Link |
| --- | --- | --- |
| **Monitoring and Troubleshooting** | Operational monitoring (not the price formula itself); use to right-size memory | [help.sap.com — Monitoring and Troubleshooting](https://help.sap.com/docs/cf-runtime/cloud-foundry-runtime/monitoring-and-troubleshooting) |
| **Service Plans and Metering (cf-runtime)** | Plans and metering for CF Runtime | [help.sap.com — Service Plans and Metering](https://help.sap.com/docs/cf-runtime/cloud-foundry-runtime/service-plans-and-metering) |
| **Service Plans and Metering for Cloud Foundry Runtime (BTP)** | Plans, entitlements, billable runtime memory | [help.sap.com — BTP Service Plans and Metering](https://help.sap.com/docs/btp/sap-business-technology-platform/service-plans-and-metering-for-cloud-foundry-runtime) |
| **Optimise CF Runtime costs** (SAP Product Expert) | Reserved memory billing, hourly events, **/730**, **ceil to GB** | [SAP Community](https://community.sap.com/t5/technology-blog-posts-by-sap/optimise-your-sap-btp-cloud-foundry-runtime-costs/ba-p/13523291) |
| **SAP Discovery Center — Cloud Foundry Runtime** | Official price estimator | [discovery-center — Cloud Foundry Runtime](https://discovery-center.cloud.sap/serviceCatalog/cloud-foundry-runtime?region=all) |
| **SAP Discovery Center — Cost Estimator** | Build formal estimate | [discovery-center.cloud.sap/estimator](https://discovery-center.cloud.sap/estimator) |
| **Monitor consumption / credits (KBA)** | Usage Analytics / credit monitoring | [KBA 2842000](https://userapps.support.sap.com/sap/support/knowledge/en/2842000) |
| **Feature Scope Description for SAP BTP** | Runtime separately licensed | [SAP_BTP_FSD.pdf](https://help.sap.com/doc/5e8107bf49684962b897217040398007/Cloud/en-US/SAP_BTP_FSD.pdf) |
| **Managing Entitlements and Quotas** | Entitlement → subaccount quota | [help.sap.com — Managing Entitlements](https://help.sap.com/docs/btp/sap-business-technology-platform/managing-entitlements-using-cockpit) |


### 8.2 Destination service (`lite`)

| Document | What it covers | Link |
| --- | --- | --- |
| **SAP BTP Connectivity (Destination service)** | Purpose of Destination service, Internet destinations, credentials / additional properties | [Connectivity service PDF](https://help.sap.com/doc/92c0b171cceb4db2a93518b34b84febd/Cloud/en-US/connectivity_service.pdf) |
| **SAP Discovery Center — Destination** | Plans (including **lite**), regional availability | [discovery-center — Destination](https://discovery-center.cloud.sap/serviceCatalog/destination?service_plan=lite&region=all) |
| **Create Destination service instance** (example in extension guides) | `cf create-service destination lite <name>` | [Set Up Authentication for S/4HANA Cloud Extensions](https://help.sap.com/doc/6ce62b6bdda340ffbeae3f138c3cb71b/SHIP/en-US/Set_Up_Authentication_for_SAP_S4HANA_Cloud_Extensions.pdf) |

SAP notes that basic platform services such as Destination are often treated as free/basic offerings in Cloud Foundry (see SAP Community overview below); always confirm on Discovery Center for your commercial model.

### 8.3 Authorization and Trust Management (XSUAA)

| Document | What it covers | Link |
| --- | --- | --- |
| **Feature Scope Description — Authorization and Trust Management** | Scopes, roles, IdP trust, environments | [FSD_AuthorizTrustManagement_dev_en.pdf](https://help.sap.com/doc/9ee30e4e471041ec9437c5a6866554ce/Cloud/en-US/FSD_AuthorizTrustManagement_dev_en.pdf) |
| **SAP Discovery Center — Authorization and Trust Management** | Plans (`application`, etc.), regions, pricing tab | [discovery-center — XSUAA](https://discovery-center.cloud.sap/serviceCatalog/authorization-and-trust-management-service?region=all) |
| **What Is the SAP Authorization and Trust Management Service?** | Conceptual overview on Help Portal | [help.sap.com — Authorization and Trust Management](https://help.sap.com/docs/btp/sap-business-technology-platform/what-is-sap-authorization-and-trust-management-service) |

### 8.4 Usage monitoring & commercial models

| Document | What it covers | Link |
| --- | --- | --- |
| **Usage Analytics (BTP Cockpit)** | Monitor actual consumption used for billing | [help.sap.com — Usage Analytics](https://help.sap.com/docs/btp/sap-business-technology-platform/usage-analytics) |
| **Resource Consumption / UAS Reporting API** | Programmatic usage reporting | [api.sap.com — UAS Reporting](https://api.sap.com/api/APIUasReportingService/overview) |
| **Commercial models (CPEA, PAYG, Free Tier)** | How BTP is sold and consumed | [help.sap.com — Commercial Models](https://help.sap.com/docs/btp/sap-business-technology-platform/commercial-models) |
| **SAP BTP service offering overview** (SAP Community, by SAP) | Free/basic services vs charged runtimes; links to Discovery Center | [Understanding SAP BTP service offering](https://community.sap.com/t5/technology-blogs-by-sap/understanding-sap-business-technology-platform-service-offering/ba-p/13547445) |

### 8.5 How to get an official monthly $ estimate from SAP

1. Open **[Discovery Center Estimator](https://discovery-center.cloud.sap/estimator)**.
2. Add **Cloud Foundry Runtime** with billable quantity **1 GB** for this always-on 256 MB app (after SAP ceil rule), or enter 0.25 GB continuous and confirm the estimator’s rounding behaviour for your commercial model.
3. Optionally add **Destination (lite)** and **Authorization and Trust Management (`application`)**.
4. Select your **region** / commercial model (**CPEA** or **Pay-As-You-Go**).
5. Cross-check after go-live with **Usage Analytics** and [Monitoring and Troubleshooting](https://help.sap.com/docs/cf-runtime/cloud-foundry-runtime/monitoring-and-troubleshooting) (memory usage vs reserved quota).

### 8.6 Mapping this app → SAP catalog names

| This project (`mta.yaml`) | SAP service catalog name |
| --- | --- |
| CF app `OTC_I011_AMZ_Transactions_Enricher-srv` (256 MB) | **SAP BTP, Cloud Foundry Runtime** |
| `OTC_I011_AMZ_Transactions_Enricher-auth` | **Authorization and Trust Management** (`xsuaa` / `application`) |
| `OTC_I011_AMZ_Transactions_Enricher-destination` | **Destination** (`destination` / `lite`) |
| Destination `Amazon_SP_API` | Configuration artifact in Destination service (not a separate billed product) |

---

## 9. Document control

| Item | Value |
| --- | --- |
| Application | OTC_I011_AMZ_Transactions_Enricher |
| MTA version | 1.0.0 |
| Region (CF API observed) | `cf.us11.hana.ondemand.com` |
| Prepared for | BTP cost / entitlement discussions |
| Primary pricing source | [SAP Discovery Center](https://discovery-center.cloud.sap/) (not third-party blogs) |
| Disclaimer | Figures in earlier sections are **estimates**. Invoice amounts follow your SAP commercial agreement and actual Usage Analytics. |
