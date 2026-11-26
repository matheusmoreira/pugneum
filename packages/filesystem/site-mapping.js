'use strict';

const path = require('node:path');

function decodeSegment(segment) {
  const decoded = decodeURIComponent(segment);
  if (
    decoded.includes('/') ||
    decoded.includes(path.sep) ||
    decoded.includes('\0') ||
    decoded === '.' ||
    decoded === '..'
  )
    throw new TypeError('Invalid URL path segment');
  return decoded;
}

function invalidFilenameSegment(segment) {
  return (
    segment === '..' ||
    segment.includes('\0') ||
    (path.sep === '\\' && segment.includes(':'))
  );
}

// The public directory URL of a physical output root. This only maps names;
// callers still use rooted filesystem IO to verify the actual files.
module.exports = function createSiteMapping(siteUrl) {
  if (typeof siteUrl !== 'string') throw new TypeError('Expected a site URL');
  const root = new URL(siteUrl);
  if (
    !['http:', 'https:'].includes(root.protocol) ||
    root.username ||
    root.password ||
    /[?#]/.test(root.href)
  )
    throw new TypeError(
      'Expected an HTTP(S) directory URL without credentials, query, or fragment',
    );
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  const prefix = root.pathname.slice(1, -1).split('/').map(decodeSegment);
  if (root.pathname === '/') prefix.length = 0;
  // Canonical spelling also makes preview mount changes independent of the
  // author's choice of equivalent percent encodings.
  root.pathname =
    '/' + prefix.map(encodeURIComponent).join('/') + (prefix.length ? '/' : '');

  function locate(value) {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin !== root.origin ||
      url.username ||
      url.password
    )
      return null;
    const segments = url.pathname.slice(1).split('/');
    if (segments.length < prefix.length) return null;
    // An outside-mount suffix need not be a valid native filename here.
    try {
      if (
        prefix.some(
          (part, index) => part !== decodeURIComponent(segments[index]),
        )
      )
        return null;
    } catch (_) {
      return null;
    }
    const suffix = segments.slice(prefix.length).filter(Boolean);
    const filenames = suffix.map(decodeSegment);
    if (filenames.some(invalidFilenameSegment))
      throw new TypeError('Invalid output path');
    const relative = filenames.join(path.sep);
    const trailingSlash = relative !== '' && url.pathname.endsWith('/');
    // Preserve encoded names and empty segments belonging to the mount.
    // A root alias always redirects to the configured mount itself.
    return {
      path: trailingSlash ? relative + path.sep : relative,
      href: url.href,
      documentUrl(directory = false) {
        const document = new URL(url);
        document.pathname = relative
          ? '/' +
            segments.slice(0, prefix.length).concat(suffix).join('/') +
            (trailingSlash || directory ? '/' : '')
          : root.pathname;
        return document;
      },
    };
  }

  return Object.freeze({
    href: root.href,
    pathname: root.pathname,
    locate,
    url(filename) {
      if (typeof filename !== 'string' || path.parse(filename).root !== '')
        throw new TypeError('Expected a relative output path');
      const normalized = path.normalize(filename);
      const segments = normalized === '.' ? [] : normalized.split(path.sep);
      if (segments.some(invalidFilenameSegment))
        throw new TypeError('Invalid output path');
      const url = new URL(root.href);
      url.pathname += segments.map(encodeURIComponent).join('/');
      return url;
    },
    path(value) {
      return locate(value)?.path ?? null;
    },
  });
};

// Ordered physical candidates for an already mapped output-relative path.
// The directory flag also determines redirects and relative content URL bases.
module.exports.fileCandidates = function fileCandidates(
  filename,
  extensionless = false,
) {
  if (!filename || filename.endsWith(path.sep))
    return [{path: path.join(filename, 'index.html'), directory: true}];
  const candidates = [
    {path: filename, directory: false},
    {path: path.join(filename, 'index.html'), directory: true},
  ];
  if (extensionless)
    candidates.push({path: filename + '.html', directory: false});
  return candidates;
};

// Preserve whether an authored base was usable so consumers can distinguish
// URL resolution from metadata that defaults to the document's directory.
module.exports.resolveDocumentBase = function resolveDocumentBase(
  baseHref,
  documentUrl,
) {
  if (baseHref && !/^[\t\n\f\r ]+$/.test(baseHref)) {
    try {
      const url = new URL(baseHref, documentUrl);
      new URL('.', url);
      return {url: url.href, authored: true};
    } catch (_) {}
  }
  return {url: String(documentUrl), authored: false};
};
