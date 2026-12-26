var assert = require('node:assert/strict');
var {describe, test} = require('node:test');
var {makeFeed, makeEntry} = require('./helpers');

var fallback = '2000-01-01T00:00:00.000Z';

function publishedDate(published, buildDate = fallback) {
  const feed = makeFeed({buildDate, entries: [makeEntry({published})]});
  const entry = feed.entries[0];
  return new Date(entry.publishedEpoch).toISOString();
}

describe('strict ISO date components', () => {
  [
    '9999-12-31T23:59:59-01:00',
    '0000-01-01T00:00:00+01:00',
    '2026-02-30',
    '2025-02-29',
    '2026-04-31T12:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T23:60:00Z',
    '2026-01-01T23:59:60Z',
    '2026-01-01T12:00:00+24:00',
    '2026-01-01T12:00:00-03:60',
    'March 15, 2026',
    '03/15/2026',
    '   ',
  ].forEach((value) => {
    test('falls back for ' + value, () => {
      assert.strictEqual(publishedDate(value), fallback);
    });
  });

  test('build dates must fit the four-digit UTC year', () => {
    for (const buildDate of [
      '9999-12-31T23:59:59-01:00',
      '0000-01-01T00:00:00+01:00',
    ])
      assert.throws(() => makeFeed({buildDate}), {
        code: 'PUGNEUM:FEED_INVALID_BUILD_DATE',
      });
  });

  test('accepts a leap day with time, fraction, and offset', () => {
    assert.strictEqual(
      publishedDate('2024-02-29T23:59:59.123-03:30'),
      '2024-03-01T03:29:59.123Z',
    );
  });

  test('accepts the last second of an ordinary date', () => {
    assert.strictEqual(
      publishedDate('2026-12-31T23:59:59Z'),
      '2026-12-31T23:59:59.000Z',
    );
  });

  test('accepts a pre-parsed Unix epoch value', () => {
    assert.strictEqual(publishedDate(0), '1970-01-01T00:00:00.000Z');
  });

  test('accepts a Unix epoch fallback without replacing it with now', () => {
    assert.strictEqual(publishedDate(null, 0), '1970-01-01T00:00:00.000Z');
  });
});
