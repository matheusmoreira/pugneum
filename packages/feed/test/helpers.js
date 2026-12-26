var fs = require('fs');
var path = require('path');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const {
  parseAuthoredDate,
  captureBuildEpoch,
} = require('pugneum-filesystem/feed-config');
const {prepareFeed} = require('../lib/model');
const feedError = require('../lib/error');

function temporaryDirectory(t, prefix) {
  var directory = createTempDirectory(prefix);
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function temporaryHtml(t, prefix, content) {
  var directory = temporaryDirectory(t, prefix);
  var filename = path.join(directory, 'fixture.html');
  fs.writeFileSync(filename, content);
  return filename;
}

function makeEntry(overrides) {
  const entry = Object.assign(
    {
      url: 'https://example.com/post',
      title: 'Post',
      published: '2026-01-01',
      author: 'Author',
      content: '<p>Content</p>',
    },
    overrides,
  );
  entry.publishedEpoch = parseAuthoredDate(entry.published)?.getTime() ?? null;
  return entry;
}

function makeFeed(overrides) {
  var feed = {
    url: 'https://example.com/',
    atomUrl: 'https://example.com/atom.xml',
    rssUrl: 'https://example.com/rss.xml',
    title: 'Test',
    description: 'A test feed',
    author: 'Author',
    entries: [],
    buildDate: '2026-01-01T00:00:00Z',
    ...overrides,
  };
  feed.buildEpoch = captureBuildEpoch(feed.buildDate, feedError);
  return prepareFeed(feed);
}

exports.temporaryDirectory = temporaryDirectory;
exports.temporaryHtml = temporaryHtml;
exports.makeEntry = makeEntry;
exports.makeFeed = makeFeed;
