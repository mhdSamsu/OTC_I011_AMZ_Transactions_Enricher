'use strict';

/**
 * Optional timezone helpers.
 * When no timezone is provided, timestamps stay in UTC (Zulu) format.
 */

/**
 * Resolve and validate an optional IANA time zone id.
 * Empty / missing → null (UTC / default ISO format).
 * @param {string} [value]
 * @returns {string|null}
 */
export function resolveTimezone(value) {
  if (value === undefined || value === null) {
    return null;
  }
  const timeZone = String(value).trim();
  if (!timeZone) {
    return null;
  }
  assertValidTimezone(timeZone);
  return timeZone;
}

/**
 * @param {string} timeZone
 */
export function assertValidTimezone(timeZone) {
  try {
    Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
  } catch {
    throw Object.assign(
      new Error(
        `Invalid timezone '${timeZone}'. Use an IANA id such as America/New_York.`
      ),
      { statusCode: 400, code: 'VALIDATION_ERROR' }
    );
  }
}

/**
 * Format an instant.
 * - With timeZone → ISO-8601 with that zone's offset (no milliseconds)
 * - Without timeZone → UTC `...Z` (no milliseconds)
 *
 * @param {Date|string|number} value
 * @param {string|null} [timeZone]
 * @returns {string|null}
 */
export function formatTimestamp(value, timeZone) {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  if (!timeZone) {
    return formatUtc(date);
  }

  return formatInTimezone(date, timeZone);
}

/**
 * Format as UTC without milliseconds: 2026-07-03T13:00:00Z
 * @param {Date|string|number} value
 * @returns {string|null}
 */
export function formatUtc(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Format an instant as ISO-8601 with numeric offset in the given time zone.
 * Example: 2026-07-03T06:00:00-07:00
 *
 * @param {Date|string|number} value
 * @param {string} timeZone
 * @returns {string|null}
 */
export function formatInTimezone(value, timeZone) {
  if (value === undefined || value === null || value === '' || !timeZone) {
    return formatUtc(value);
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'longOffset'
    })
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );

  const offset = normalizeOffset(parts.timeZoneName);
  return (
    `${parts.year}-${parts.month}-${parts.day}` +
    `T${parts.hour}:${parts.minute}:${parts.second}` +
    offset
  );
}

/**
 * Parse a date-time string.
 * - With Z or ±offset → absolute instant
 * - Without offset + timeZone → wall clock in that zone
 * - Without offset + no timeZone → treated as UTC
 *
 * @param {string} value
 * @param {string|null} [timeZone]
 * @returns {Date}
 */
export function parseDateTime(value, timeZone) {
  const raw = String(value || '').trim();
  if (!raw) {
    return new Date(NaN);
  }

  if (hasExplicitOffset(raw)) {
    return new Date(raw);
  }

  if (!timeZone) {
    // Offset-less → UTC
    const normalized = /T/.test(raw) ? `${raw}Z` : `${raw}T00:00:00Z`;
    return new Date(normalized);
  }

  return zonedWallTimeToUtc(raw, timeZone);
}

function hasExplicitOffset(value) {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
}

/**
 * Convert a wall-clock local time in `timeZone` to a UTC Date.
 * Accepts `YYYY-MM-DD`, `YYYY-MM-DDTHH:mm`, `YYYY-MM-DDTHH:mm:ss`, optional `.sss`.
 */
function zonedWallTimeToUtc(value, timeZone) {
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?)?$/
  );
  if (!match) {
    return new Date(value);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] || '0');
  const minute = Number(match[5] || '0');
  const second = Number(match[6] || '0');
  const ms = Number((match[7] || '0').padEnd(3, '0'));

  let utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const offsetMs = getTimeZoneOffsetMs(new Date(utcMs), timeZone);
  utcMs -= offsetMs;

  const offsetMs2 = getTimeZoneOffsetMs(new Date(utcMs), timeZone);
  if (offsetMs2 !== offsetMs) {
    utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs2;
  }

  return new Date(utcMs);
}

function getTimeZoneOffsetMs(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );

  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );

  return asUtc - date.getTime();
}

function normalizeOffset(timeZoneName) {
  if (!timeZoneName) {
    return 'Z';
  }
  if (timeZoneName === 'GMT' || timeZoneName === 'UTC') {
    return 'Z';
  }
  const match = timeZoneName.match(/GMT([+-]\d{1,2})(?::?(\d{2}))?/i);
  if (!match) {
    return 'Z';
  }
  const sign = match[1].startsWith('-') ? '-' : '+';
  const hours = Math.abs(Number(match[1])).toString().padStart(2, '0');
  const minutes = (match[2] || '00').padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}
