'use strict';

/**
 * Convert JSON values to XML elements (no external dependency).
 */

/**
 * @param {unknown} value
 * @param {string} [rootTag]
 * @returns {string}
 */
export function jsonToXml(value, rootTag = 'response') {
  const tag = sanitizeTag(rootTag);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${valueToXml(value, tag)}`;
}

/**
 * @param {unknown} value
 * @param {string} tag
 * @returns {string}
 */
export function valueToXml(value, tag) {
  const safeTag = sanitizeTag(tag);

  if (value === null || value === undefined) {
    return `<${safeTag}/>`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `<${safeTag}/>`;
    }
    const itemTag = singularize(safeTag);
    return `<${safeTag}>${value.map((item) => valueToXml(item, itemTag)).join('')}</${safeTag}>`;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return `<${safeTag}/>`;
    }
    const inner = entries
      .map(([key, child]) => valueToXml(child, key))
      .join('');
    return `<${safeTag}>${inner}</${safeTag}>`;
  }

  if (typeof value === 'boolean' || typeof value === 'number') {
    return `<${safeTag}>${String(value)}</${safeTag}>`;
  }

  return `<${safeTag}>${escapeXml(String(value))}</${safeTag}>`;
}

export function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function sanitizeTag(name) {
  let tag = String(name || 'item')
    .replace(/^@/, '_')
    .replace(/[^A-Za-z0-9_.-]/g, '_');
  if (!/^[A-Za-z_]/.test(tag)) {
    tag = `_${tag}`;
  }
  return tag || 'item';
}

function singularize(tag) {
  if (tag.endsWith('ies')) {
    return `${tag.slice(0, -3)}y`;
  }
  if (tag.endsWith('ses') || tag.endsWith('xes') || tag.endsWith('zes')) {
    return tag.slice(0, -2);
  }
  if (tag.endsWith('s') && tag.length > 1) {
    return tag.slice(0, -1);
  }
  return 'item';
}
