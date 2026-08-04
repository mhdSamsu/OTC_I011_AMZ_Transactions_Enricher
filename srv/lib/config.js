'use strict';

/**
 * Central configuration loader.
 * Credentials come from a BTP Destination (never hard-coded).
 */
import { loadConfigFromDestination } from './destination-config.js';

let cached;

/**
 * Load and cache SP-API config from the destination named by
 * SP_API_DESTINATION (default: Amazon_SP_API).
 */
export async function getConfig() {
  if (!cached) {
    cached = await loadConfigFromDestination();
  }
  return cached;
}
