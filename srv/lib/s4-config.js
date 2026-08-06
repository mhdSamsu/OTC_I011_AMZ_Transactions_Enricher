'use strict';

/**
 * S/4HANA lookup settings for missing-transaction matching.
 * Connectivity: axios + BTP destination (see s4-http.js).
 */
import { getDestination } from '@sap-cloud-sdk/connectivity';

const DEFAULT_DESTINATION = 'S425_ODATA';
const DEFAULT_SALES_ORDER_PATH =
  '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder';
const DEFAULT_CREDIT_MEMO_PATH =
  '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest';

let cached;

/**
 * @returns {Promise<{
 *   destinationName: string,
 *   salesOrderPath: string,
 *   creditMemoPath: string,
 *   shipmentCustomerRefField: string,
 *   refundCustomerRefField: string,
 *   refundAssignmentRefField: string,
 *   refundItemNavigation: string,
 *   refundMaterialField: string,
 *   filterBatchSize: number,
 *   batchMaxRequests: number,
 *   requestTimeoutMs: number
 * }>}
 */
export async function getS4Config() {
  if (!cached) {
    cached = loadS4Config();
  }
  return cached;
}

/** @internal test helper */
export function __resetS4ConfigCacheForTests() {
  cached = undefined;
}

async function loadS4Config() {
  const destinationName =
    process.env.S4_DESTINATION || DEFAULT_DESTINATION;

  let props = {};
  try {
    const destination = await getDestination({ destinationName });
    if (destination) {
      props = destination.originalProperties || {};
    }
  } catch {
    // Destination may be unavailable in unit tests with injected httpBatch.
  }

  const cfg = (key, fallback) =>
    firstNonEmpty(props[key], process.env[key], fallback);

  return {
    destinationName,
    salesOrderPath: cfg('S4_SALES_ORDER_PATH', DEFAULT_SALES_ORDER_PATH),
    creditMemoPath: cfg('S4_CREDIT_MEMO_PATH', DEFAULT_CREDIT_MEMO_PATH),
    shipmentCustomerRefField: cfg(
      'S4_SHIPMENT_CUSTOMER_REF_FIELD',
      cfg('S4_CUSTOMER_REF_FIELD', 'PurchaseOrderByCustomer')
    ),
    refundCustomerRefField: cfg(
      'S4_REFUND_CUSTOMER_REF_FIELD',
      cfg('S4_CUSTOMER_REF_FIELD', 'PurchaseOrderByCustomer')
    ),
    refundAssignmentRefField: cfg(
      'S4_REFUND_ASSIGNMENT_REF_FIELD',
      'AssignmentReference'
    ),
    refundItemNavigation: cfg(
      'S4_REFUND_ITEM_NAV',
      cfg('S4_ITEM_NAV', 'to_Item')
    ),
    refundMaterialField: cfg(
      'S4_REFUND_MATERIAL_FIELD',
      cfg('S4_MATERIAL_FIELD', 'Material')
    ),
    filterBatchSize: Number(cfg('S4_FILTER_BATCH_SIZE', '50')),
    batchMaxRequests: Number(cfg('S4_BATCH_MAX_REQUESTS', '50')),
    requestTimeoutMs: Number(cfg('S4_TIMEOUT_MS', '120000'))
  };
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value) !== '') {
      return String(value);
    }
  }
  return undefined;
}
