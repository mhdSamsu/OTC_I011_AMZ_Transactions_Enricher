'use strict';

/**
 * Central configuration.
 * Secrets come from a BTP Destination (never hard-code credentials).
 */
import { loadConfigFromDestination } from './destination-config.js';

let cached;

/**
 * Loads (and caches) SP-API config from the BTP destination named by
 * SP_API_DESTINATION (default: amazon-sp-api).
 */
export async function getConfig() {
  if (!cached) {
    cached = await loadConfigFromDestination();
  }
  return cached;
}

/**
 * Test helper — clears the cached destination config.
 */
export function __resetConfigCacheForTests() {
  cached = undefined;
}
