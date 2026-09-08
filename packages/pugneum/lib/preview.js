'use strict';

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const rootedFilesystem = require('pugneum-filesystem');

const CLIENT = `(() => {
  let revision;
  let panel;
  new EventSource('/__pugneum/events').onmessage = event => {
    const state = JSON.parse(event.data);
    if (revision !== undefined && state.ok && state.revision !== revision) { location.reload(); return; }
    revision = state.revision;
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
const SCRIPT = '<script src="/__pugneum/client.js" defer></script>';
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

module.exports = function preview(port = 3000) {
  const clients = new Set();
  let root;
  let state = {revision: 0, ok: false, diagnostics: []};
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
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, {Allow: 'GET, HEAD'});
      response.end();
      return;
    }
    let url;
    try {
      url = new URL(request.url, 'http://127.0.0.1');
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
    try {
      const segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
      if (
        segments.some((part) => part.startsWith('.') || /[\\/\0:]/.test(part))
      ) {
        response.writeHead(403);
        response.end();
        return;
      }
      if (!segments.at(-1)) segments.push('index.html');
      let filename = path.join(...segments);
      let bytes;
      if (root) {
        const files = rootedFilesystem(root);
        try {
          bytes = files.readFile(filename, {maxBytes: 64 * 1024 * 1024});
        } catch (error) {
          if (
            ![
              'ENOENT',
              'EISDIR',
              'PUGNEUM:FILESYSTEM_NOT_REGULAR_FILE',
            ].includes(error.code)
          )
            throw error;
          filename = path.join(filename, 'index.html');
          bytes = files.readFile(filename, {maxBytes: 64 * 1024 * 1024});
          if (!url.pathname.endsWith('/')) {
            response.writeHead(308, {
              Location: url.pathname + '/' + url.search,
            });
            response.end();
            return;
          }
        }
      } else if (!state.ok) {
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
        bytes = Buffer.from(
          /<\/body\s*>/i.test(html)
            ? html.replace(/<\/body\s*>/i, SCRIPT + '$&')
            : html + SCRIPT,
        );
      }
      response.writeHead(200, {
        'Content-Type': type,
        'Content-Length': bytes.length,
      });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (
        !state.ok &&
        ['ENOENT', 'ENOTDIR'].includes(error.code) &&
        (!path.extname(url.pathname) || /\.html?$/i.test(url.pathname))
      ) {
        response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        response.end(
          request.method === 'HEAD'
            ? undefined
            : '<!DOCTYPE html><html lang="en"><head><title>Pugneum preview</title></head><body><p>Waiting for a successful build.</p>' +
                SCRIPT +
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
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
  return {
    ready,
    update(result) {
      if (
        result.outputDirectory &&
        (result.published || (!root && fs.existsSync(result.outputDirectory)))
      )
        root = result.outputDirectory;
      state = {
        revision: state.revision + (result.published ? 1 : 0),
        ok: result.ok,
        diagnostics: result.diagnostics.slice(0, 100),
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
