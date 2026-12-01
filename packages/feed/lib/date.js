const {parseAuthoredDate} = require('pugneum-filesystem/feed-config');

// Parse a date string to a Date, normalizing zoneless ISO values to UTC and
// falling back to `fallback` (then to now) when the input is empty or invalid.
function parseDate(dateStr, fallback) {
  return (
    parseAuthoredDate(dateStr) ||
    parseAuthoredDate(fallback) ||
    new Date(Date.now())
  );
}

exports.parseAuthoredDate = parseAuthoredDate;
exports.parseDate = parseDate;
