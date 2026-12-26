const feedError = require('./error');

function isNonemptyText(value) {
  return typeof value === 'string' && value.trim() !== '';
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

    const epoch = entry.publishedEpoch;
    if (epoch === null) entry.publishedEpoch = feed.buildEpoch;
    else if (newest === null || epoch > newest) newest = epoch;
  }
  if (!isNonemptyText(feed.description)) {
    throw feedError(
      'FEED_MISSING_DESCRIPTION',
      'RSS requires a channel description. Add a non-empty <meta name="description"> to the index page or set feeds.description in pugneum.json.',
    );
  }

  feed.updatedEpoch = newest ?? feed.buildEpoch;
  return feed;
}

exports.isNonemptyText = isNonemptyText;
exports.prepareFeed = prepareFeed;
