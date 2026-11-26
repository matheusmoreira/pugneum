'use strict';

const path = require('node:path');

function decodePath(pathname) {
  return pathname
    .slice(1)
    .split('/')
    .map((segment) => {
      const decoded = decodeURIComponent(segment);
      if (/[\\/\0]/.test(decoded) || decoded === '.' || decoded === '..')
        throw new TypeError('Invalid URL path segment');
      return decoded;
    });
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
    root.search ||
    root.hash
  )
    throw new TypeError(
      'Expected an HTTP(S) directory URL without credentials, query, or fragment',
    );
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  const prefix = decodePath(root.pathname).slice(0, -1);
  // Canonical spelling also makes preview mount changes independent of the
  // author's choice of equivalent percent encodings.
  root.pathname =
    '/' + prefix.map(encodeURIComponent).join('/') + (prefix.length ? '/' : '');

  return Object.freeze({
    href: root.href,
    pathname: root.pathname,
    url(filename) {
      if (typeof filename !== 'string' || path.isAbsolute(filename))
        throw new TypeError('Expected a relative output path');
      const normalized = path.normalize(filename);
      const segments = normalized === '.' ? [] : normalized.split(path.sep);
      if (segments.some((part) => part === '..' || /[\\/\0]/.test(part)))
        throw new TypeError('Invalid output path');
      const url = new URL(root.href);
      url.pathname += segments.map(encodeURIComponent).join('/');
      return url;
    },
    path(value) {
      const url = new URL(value);
      if (url.origin !== root.origin || url.username || url.password)
        return null;
      const segments = decodePath(url.pathname);
      if (prefix.some((part, index) => part !== segments[index])) return null;
      return segments.slice(prefix.length).join(path.sep);
    },
  });
};
