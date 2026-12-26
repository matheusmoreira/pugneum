'use strict';

const path = require('node:path');

// Standalone feeds and directory builds share this pure preflight, including
// when generation is disabled and the optional feed package is unavailable.
function validateFeedConfig(feeds = {}, sharedDirectory, makeError) {
  function invalidOptions(message) {
    throw makeError('FEED_INVALID_OPTIONS', 'Invalid feed options: ' + message);
  }
  if (!feeds || typeof feeds !== 'object' || Array.isArray(feeds))
    invalidOptions('feeds must be an object when provided');
  const {
    enabled = true,
    url,
    title,
    author,
    description,
    buildDate,
    index = 'index.html',
    selector = 'article',
    atom = 'atom.xml',
    rss = 'rss.xml',
  } = feeds;
  if (typeof enabled !== 'boolean')
    invalidOptions('feeds.enabled must be a boolean when provided');
  for (const [key, value] of Object.entries({
    url,
    title,
    author,
    description,
    buildDate,
  }))
    if (value !== undefined && typeof value !== 'string')
      invalidOptions('feeds.' + key + ' must be a string when provided');
  const buildEpoch =
    buildDate === undefined
      ? undefined
      : captureBuildEpoch(buildDate, makeError);
  validateFilename(index, 'feeds.index', invalidOptions);
  if (typeof selector !== 'string' || !/^[A-Za-z][-:\w]*$/.test(selector))
    invalidOptions('feeds.selector must be one element tag name');
  validateFilename(atom, 'feeds.atom', invalidOptions);
  validateFilename(rss, 'feeds.rss', invalidOptions);
  const atomKey = path.normalize(atom);
  const rssKey = path.normalize(rss);
  if (atomKey === rssKey)
    invalidOptions(
      'feeds.atom and feeds.rss must resolve to different destinations',
    );
  if (
    atomKey.startsWith(rssKey + path.sep) ||
    rssKey.startsWith(atomKey + path.sep)
  )
    invalidOptions(
      'feeds.atom and feeds.rss must not contain one another as directories',
    );
  if (sharedDirectory) {
    const indexKey = path.normalize(index);
    if (atomKey === indexKey)
      invalidOptions('feeds.atom must not replace a feed input: ' + atom);
    if (rssKey === indexKey)
      invalidOptions('feeds.rss must not replace a feed input: ' + rss);
  }
  return {
    enabled,
    url,
    title,
    author,
    description,
    buildDate,
    buildEpoch,
    index,
    selector: selector.toLowerCase(),
    atom: path.normalize(atom),
    rss: path.normalize(rss),
  };
}

function validateFilename(value, field, invalidOptions) {
  if (typeof value !== 'string' || value.trim() === '')
    invalidOptions(field + ' must be a non-empty string');
  if (value.includes('\0'))
    invalidOptions(field + ' must not contain a null byte');
  if (path.parse(value).root !== '')
    invalidOptions(field + ' must be a relative filename');
  const normalized = path.normalize(value);
  if (normalized === '.')
    invalidOptions(field + ' must name a file below its configured directory');
  if (normalized === '..' || normalized.startsWith('..' + path.sep))
    invalidOptions(field + ' must stay below its configured directory');
  if (['.', '..'].includes(path.basename(value)))
    invalidOptions(
      field + ' must name a file without a terminal directory component',
    );
  if (path.sep === '\\' && value.includes(':'))
    invalidOptions(field + ' must not contain a Windows stream name');
  if ((path.sep === '\\' ? /[\\/]$/ : /\/$/).test(value))
    invalidOptions(field + ' must name a file without a trailing separator');
}

// Shared date handling for the Atom and RSS serializers.
//
// `data-published-at` values are author-controlled strings.
// The only formats pugneum documents are ISO-8601 date-only (YYYY-MM-DD) and
// ISO-8601 datetime. A zoneless value would otherwise be parsed in the build
// machine's local timezone by `new Date(...)`, so identical source would emit
// different timestamps depending on where it is built. We pin zoneless ISO
// values to UTC: a date-only string becomes midnight UTC, and a datetime with
// no timezone designator gets a trailing `Z`.

// YYYY-MM-DD with nothing after it.
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
// YYYY-MM-DDThh:mm(:ss)?(.fff)? with NO trailing Z and NO +hh:mm/-hh:mm offset.
const ZONELESS_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?$/;
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?(?:Z|[+-](\d{2}):(\d{2}))?$/;

function normalizeToUtc(dateStr) {
  if (DATE_ONLY.test(dateStr)) {
    return dateStr + 'T00:00:00Z';
  }
  if (ZONELESS_DATETIME.test(dateStr)) {
    return dateStr + 'Z';
  }
  return dateStr;
}

function hasValidIsoComponents(dateStr) {
  const dateOnly = DATE_ONLY.exec(dateStr);
  if (dateOnly) {
    return isCalendarDate(
      Number(dateOnly[1]),
      Number(dateOnly[2]),
      Number(dateOnly[3]),
    );
  }

  const datetime = ISO_DATETIME.exec(dateStr);
  if (!datetime) return false;

  if (
    !isCalendarDate(
      Number(datetime[1]),
      Number(datetime[2]),
      Number(datetime[3]),
    ) ||
    Number(datetime[4]) > 23 ||
    Number(datetime[5]) > 59 ||
    (datetime[6] !== undefined && Number(datetime[6]) > 59) ||
    (datetime[8] !== undefined && Number(datetime[8]) > 23) ||
    (datetime[9] !== undefined && Number(datetime[9]) > 59)
  ) {
    return false;
  }

  return true;
}

function isCalendarDate(year, month, day) {
  const monthLengths = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= monthLengths[month - 1]
  );
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

// Parse an authored value without a fallback. Extraction uses this once to
// retain the epoch used for ordering and serialization; null marks an invalid
// value so callers can apply their documented policy explicitly.
function parseAuthoredDate(dateStr) {
  if (dateStr === null || dateStr === undefined || dateStr === '') {
    return null;
  }
  if (typeof dateStr === 'string') {
    if (!hasValidIsoComponents(dateStr)) return null;
    // Date can shift leading zeros in long fractions. Give it only the
    // milliseconds. The feed model retains the full authored precision.
    dateStr = dateStr.replace(/(\.\d{3})\d+/, '$1');
  }
  const d = new Date(normalizeToUtc(dateStr));
  // An authored four-digit year can cross the Atom boundary after the offset.
  const year = d.getUTCFullYear();
  return year >= 0 && year <= 9999 ? d : null;
}

function captureBuildEpoch(configuredBuildDate, makeError) {
  if (configuredBuildDate === undefined) return Date.now();

  const parsed = parseAuthoredDate(configuredBuildDate);
  if (!parsed) {
    throw makeError(
      'FEED_INVALID_BUILD_DATE',
      'Feed build date must be a valid ISO-8601 date or datetime. Correct feeds.buildDate in pugneum.json.',
    );
  }
  return parsed.getTime();
}

module.exports = validateFeedConfig;
module.exports.captureBuildEpoch = captureBuildEpoch;
module.exports.parseAuthoredDate = parseAuthoredDate;
