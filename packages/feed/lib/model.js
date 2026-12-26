const feedError = require('./error');
const {stripIllegalXml} = require('./xml');

// Date represents the UTC millisecond. Keep the remaining authored digits
// as decimal text so neither output nor ordering depends on floating point.
function fractionTail(value) {
  if (typeof value !== 'string') return '';
  return /\.\d{3}(\d+)/.exec(value)?.[1] ?? '';
}

function comparePublishedDesc(a, b) {
  if (a.publishedEpoch === null) return b.publishedEpoch === null ? 0 : 1;
  if (b.publishedEpoch === null) return -1;
  const difference = b.publishedEpoch - a.publishedEpoch;
  if (difference !== 0) return difference;
  const left = fractionTail(a.published);
  const right = fractionTail(b.published);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const digit = (right[i] ?? '0') - (left[i] ?? '0');
    if (digit !== 0) return digit;
  }
  return 0;
}

function atomInstant(epoch, source) {
  return (
    new Date(epoch).toISOString().slice(0, -1) + fractionTail(source) + 'Z'
  );
}

function isNonemptyText(value) {
  return typeof value === 'string' && stripIllegalXml(value).trim() !== '';
}

// The generator owns these records. Both formats consume the same validated feed.
function prepareFeed(feed) {
  if (!isNonemptyText(feed.title)) {
    throw feedError(
      'FEED_MISSING_TITLE',
      'Feed title is required. Add a non-empty <title> to the index page or set feeds.title in pugneum.json.',
    );
  }
  if (!isNonemptyText(feed.author)) feed.author = null;
  let newest = null;
  for (const entry of feed.entries) {
    if (!isNonemptyText(entry.title)) {
      throw feedError(
        'FEED_MISSING_ENTRY_TITLE',
        'Feed entry title is required' +
          (isNonemptyText(entry.url) ? ' for ' + entry.url : '') +
          '. Add a non-empty <title> to the article page or non-empty link text to the index entry.',
      );
    }

    if (!isNonemptyText(entry.author)) entry.author = feed.author;
    if (entry.author === null) {
      throw feedError(
        'FEED_MISSING_AUTHOR',
        'Atom requires an author for every entry. Add a non-empty <meta name="author"> to the article or index page, or set feeds.author in pugneum.json.',
      );
    }

    if (entry.publishedEpoch === null) {
      entry.publishedEpoch = feed.buildEpoch;
      entry.published = feed.buildDate;
    } else if (!newest || comparePublishedDesc(entry, newest) < 0)
      newest = entry;
  }
  if (!isNonemptyText(feed.description)) {
    throw feedError(
      'FEED_MISSING_DESCRIPTION',
      'RSS requires a channel description. Add a non-empty <meta name="description"> to the index page or set feeds.description in pugneum.json.',
    );
  }

  feed.updatedEpoch = newest?.publishedEpoch ?? feed.buildEpoch;
  feed.updated = newest ? newest.published : feed.buildDate;
  return feed;
}

exports.isNonemptyText = isNonemptyText;
exports.prepareFeed = prepareFeed;
exports.comparePublishedDesc = comparePublishedDesc;
exports.atomInstant = atomInstant;
