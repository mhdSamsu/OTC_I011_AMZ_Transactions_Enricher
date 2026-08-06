'use strict';

/**
 * Normalize an SP-API resource path: ensure a leading slash and no trailing slash.
 * @param {string|undefined|null} value
 * @param {string} fallback
 * @returns {string}
 */
export function normalizeApiPath(value, fallback) {
  const raw = String(value || fallback || '').trim();
  if (!raw) {
    return fallback;
  }
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '') || fallback;
}
