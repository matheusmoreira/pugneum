'use strict';

const http = require('node:http');
const path = require('node:path');
const {MIMEType} = require('node:util');
const fs = require('node:fs');
const rootedFilesystem = require('pugneum-filesystem');
const createSiteMapping = require('pugneum-filesystem/site-mapping');
const {Tokenizer} = require('parse5');

function isPageRequest(location, headers) {
  if (!location) return false;
  const destination = headers['sec-fetch-dest'];
  const navigation = ['document', 'frame', 'iframe'].includes(destination);
  if (destination && !navigation) return false;
  const filename = location.path;
  const pagePath =
    navigation ||
    !path.extname(filename) ||
    filename.endsWith(path.sep) ||
    /\.html?$/i.test(filename);
  const accept = headers.accept || '';
  if (!accept.trim()) return pagePath;
  const types = ['*/*', 'text/*', 'text/html'];
  let specificity = -1;
  let htmlQuality = 0;
  let otherQuality = -1;
  // A quoted media parameter may itself contain a comma or semicolon.
  for (const item of accept.match(/(?:[^",]|"(?:\\.|[^"\\])*")+/g) || []) {
    let range;
    try {
      range = new MIMEType(item);
    } catch (_) {
      continue;
    }
    const quality = Number(range.params.get('q') ?? 1);
    if (!Number.isFinite(quality) || quality < 0 || quality > 1) continue;
    const type = types.indexOf(range.essence);
    if (type === -1) {
      otherQuality = Math.max(otherQuality, quality);
      continue;
    }
    range.params.delete('q');
    let score = type * 2;
    for (const [name, value] of range.params) {
      if (name !== 'charset' || value.toLowerCase() !== 'utf-8') {
        score = -1;
        break;
      }
      score++;
    }
    if (score < 0 || score < specificity) continue;
    htmlQuality =
      score === specificity ? Math.max(htmlQuality, quality) : quality;
    specificity = score;
  }
  if (htmlQuality <= 0) return false;
  // An explicit HTML range applies to dotted navigations. With a wildcard,
  // use the path and avoid serving recovery for a more-preferred subresource.
  return (
    specificity >= 4 || (pagePath && (navigation || otherQuality < htmlQuality))
  );
}

const CLIENT = `(() => {
  const script = document.currentScript;
  const revision = Number(script.dataset.revision);
  const mount = decodeURIComponent(script.dataset.mount);
  let panel;
  new EventSource(new URL('/__pugneum/events', script.src)).onmessage = event => {
    const state = JSON.parse(event.data);
    if (state.ok && state.revision !== revision) {
      if (state.mountPath !== mount) {
        const parts = location.pathname.split('/');
        const prefix = mount.split('/').slice(0, -1);
        const inside = prefix.every((part, i) => decodeURIComponent(parts[i] || '') === decodeURIComponent(part));
        const target = new URL(location.href);
        target.pathname = state.mountPath;
        if (inside) target.pathname += parts.slice(prefix.length).join('/');
        location.replace(target.href);
      } else location.reload();
      return;
    }
    if (state.ok) { if (panel) panel.remove(); panel = undefined; return; }
    if (!panel) {
      panel = document.createElement('pre');
      panel.setAttribute('role', 'alert');
      panel.style.cssText = 'position:fixed;inset:1rem;z-index:2147483647;overflow:auto;margin:0;padding:1.5rem;white-space:pre-wrap;background:#211b1b;color:#fff;border:2px solid #df7777;font:14px/1.5 monospace';
      document.documentElement.appendChild(panel);
    }
    panel.textContent = 'Pugneum build failed\\n\\n' + state.diagnostics.map(d => d.displayMessage).join('\\n\\n');
  };
})();`;
function injectClient(html, script) {
  // Keep the encoding signature first so it cannot become authored body text.
  const signature = html.startsWith('\ufeff') ? '\ufeff' : '';
  html = html.slice(signature.length);
  let offset = 0;
  // Insert in the head when present, or before the first content token. Stop
  // before entering authored raw text or inert content, preserving every byte.
  const tokenizer = new Tokenizer(
    {sourceCodeLocationInfo: true},
    {
      onDoctype({location}) {
        offset = location.endOffset;
      },
      onStartTag({tagName, location}) {
        offset =
          tagName === 'head' || tagName === 'html'
            ? location.endOffset
            : location.startOffset;
        if (tagName !== 'html') tokenizer.pause();
      },
      onCharacter({location}) {
        offset = location.startOffset;
        tokenizer.pause();
      },
      onEndTag() {},
      onNullCharacter() {},
      onWhitespaceCharacter() {},
      onComment() {},
      onEof() {},
    },
  );
  tokenizer.write(html, true);
  return signature + html.slice(0, offset) + script + html.slice(offset);
}
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

module.exports = function preview(port = 3000, onError = () => {}) {
  const clients = new Set();
  let files;
  let hasPublication = false;
  let mount = createSiteMapping('http://127.0.0.1/');
  let extensionless = false;
  let advertisedOrigin;
  let state = {revision: 0, ok: false, diagnostics: [], mountPath: '/'};
  function send(response) {
    response.write('data: ' + JSON.stringify(state) + '\n\n');
  }
  const server = http.createServer((request, response) => {
    if (
      !['127.0.0.1', 'localhost'].includes(
        (request.headers.host || '').split(':')[0],
      )
    ) {
      response.writeHead(403);
      response.end();
      return;
    }
    const origin = `http://${request.headers.host.split(':')[0]}:${
      server.address().port
    }`;
    const script = `<script src="${origin}/__pugneum/client.js" data-revision="${
      state.revision
    }" data-mount="${encodeURIComponent(mount.pathname)}" defer></script>`;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, {Allow: 'GET, HEAD'});
      response.end();
      return;
    }
    let url;
    try {
      if (!request.url.startsWith('/'))
        throw new TypeError('Expected a request path');
      url = new URL('http://127.0.0.1' + request.url);
    } catch (_) {
      response.writeHead(400);
      response.end();
      return;
    }
    if (url.pathname === '/__pugneum/events') {
      if (clients.size >= 100) {
        response.writeHead(503);
        response.end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
      });
      if (request.method === 'HEAD') {
        response.end();
        return;
      }
      clients.add(response);
      send(response);
      request.on('close', () => clients.delete(response));
      return;
    }
    if (
      url.pathname === '/__pugneum/client.js' ||
      url.pathname === '/__pugneum/status'
    ) {
      response.setHeader(
        'Content-Type',
        url.pathname.endsWith('.js')
          ? 'text/javascript; charset=utf-8'
          : 'application/json',
      );
      response.end(
        request.method === 'HEAD'
          ? undefined
          : url.pathname.endsWith('.js')
          ? CLIENT
          : JSON.stringify(state),
      );
      return;
    }
    let location;
    try {
      location = mount.locate(url);
      if (location === null) {
        response.writeHead(404);
        response.end();
        return;
      }
      function redirect(target) {
        response.writeHead(308, {
          Location:
            (target.pathname.startsWith('//') ? origin : '') +
            target.href.slice(target.origin.length),
        });
        response.end();
      }
      if (!location.path && url.pathname !== mount.pathname) {
        redirect(location.documentUrl());
        return;
      }
      const segments = location.path.split(path.sep);
      if (segments.some((part) => part.startsWith('.'))) {
        response.writeHead(403);
        response.end();
        return;
      }
      let filename;
      let bytes;
      let metadata;
      function loadFile() {
        if (request.method === 'HEAD' && !/\.html?$/i.test(filename)) {
          metadata = files.statFile(filename, {maxBytes: 64 * 1024 * 1024});
          return;
        }
        return files.readFile(filename, {maxBytes: 64 * 1024 * 1024});
      }
      if (files) {
        let missing;
        for (const candidate of createSiteMapping.fileCandidates(
          location.path,
          extensionless,
        )) {
          filename = candidate.path;
          try {
            const documentUrl = location.documentUrl(candidate.directory);
            if (documentUrl.pathname !== url.pathname) {
              files.statFile(filename, {maxBytes: 64 * 1024 * 1024});
              redirect(documentUrl);
              return;
            }
            bytes = loadFile();
            missing = undefined;
            break;
          } catch (error) {
            if (
              ![
                'ENOENT',
                'ENOTDIR',
                'EISDIR',
                'PUGNEUM:FILESYSTEM_NOT_REGULAR_FILE',
                'PUGNEUM:FILESYSTEM_NOT_DIRECTORY',
              ].includes(error.code)
            )
              throw error;
            missing = error;
          }
        }
        if (missing)
          throw Object.assign(new Error('File not found', {cause: missing}), {
            code: 'ENOENT',
          });
      } else if (!state.ok && isPageRequest(location, request.headers)) {
        filename = 'index.html';
        bytes = Buffer.from(
          '<!DOCTYPE html><html lang="en"><head><title>Pugneum preview</title></head><body><p>Waiting for a successful build.</p></body></html>',
        );
      } else {
        response.writeHead(404);
        response.end();
        return;
      }
      const type =
        TYPES[path.extname(filename).toLowerCase()] ||
        'application/octet-stream';
      if (type.startsWith('text/html')) {
        const html = bytes.toString('utf8');
        bytes = Buffer.from(injectClient(html, script));
      }
      response.writeHead(200, {
        'Content-Type': type,
        'Content-Length': metadata ? metadata.size : bytes.length,
      });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (
        !state.ok &&
        ['ENOENT', 'ENOTDIR'].includes(error.code) &&
        isPageRequest(location, request.headers)
      ) {
        response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        response.end(
          request.method === 'HEAD'
            ? undefined
            : '<!DOCTYPE html><html lang="en"><head><title>Pugneum preview</title></head><body><p>Waiting for a successful build.</p>' +
                script +
                '</body></html>',
        );
        return;
      }
      response.writeHead(
        error instanceof URIError
          ? 400
          : error.code === 'PUGNEUM:FILESYSTEM_LIMIT_EXCEEDED'
          ? 413
          : ['ENOENT', 'ENOTDIR'].includes(error.code)
          ? 404
          : 403,
      );
      response.end();
    }
  });
  let listening = false;
  const ready = new Promise((resolve, reject) => {
    server.on('error', (error) => {
      if (listening) onError(error);
      else reject(error);
    });
    server.listen(port, '127.0.0.1', () => {
      listening = true;
      advertisedOrigin = `http://127.0.0.1:${server.address().port}`;
      resolve(advertisedOrigin);
    });
  });
  return {
    ready,
    get url() {
      return (
        advertisedOrigin &&
        advertisedOrigin + (mount.pathname === '/' ? '' : mount.pathname)
      );
    },
    update(result) {
      // Until a build publishes, a previous directory is only provisional. A
      // later failure can discover a dependency that disqualifies that root.
      if (result.published || !hasPublication) {
        const pathname = result.siteUrl
          ? createSiteMapping(result.siteUrl).pathname
          : '/';
        mount = createSiteMapping('http://127.0.0.1' + pathname);
        extensionless = result.extensionless === true;
        files =
          result.outputDirectory &&
          (result.published || fs.existsSync(result.outputDirectory))
            ? rootedFilesystem(result.outputDirectory)
            : undefined;
        hasPublication = result.published === true;
      }
      state = {
        revision: state.revision + (result.published ? 1 : 0),
        ok: result.ok,
        diagnostics: result.diagnostics.slice(0, 100),
        mountPath: mount.pathname,
      };
      for (const client of clients) send(client);
    },
    close() {
      for (const client of clients) client.end();
      clients.clear();
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
};
