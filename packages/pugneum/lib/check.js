'use strict';

const path = require('node:path');
const {Parser, DomHandler} = require('htmlparser2');
const makeError = require('pugneum-error');
const readInput = require('./read-input');
const {destinationKey} = require('./inventory');

class BoundedDomHandler extends DomHandler {
  constructor(compilation, filename) {
    super(undefined, {withStartIndices: true});
    this.compilation = compilation;
    this.filename = filename;
  }

  addNode(node) {
    this.compilation.charge(
      'astNodes',
      1,
      {filename: this.filename},
      'parsing rendered HTML nodes',
    );
    super.addNode(node);
  }
}

function srcsetUrls(value) {
  const urls = [];
  let i = 0;
  while (i < value.length) {
    while (/[\t\n\f\r ,]/.test(value[i] || '') && i < value.length) i++;
    const start = i;
    while (i < value.length && !/[\t\n\f\r ]/.test(value[i])) i++;
    let url = value.slice(start, i);
    if (!url) break;
    if (url.endsWith(',')) {
      urls.push(url.replace(/,+$/, ''));
      continue;
    }
    urls.push(url);
    let depth = 0;
    while (i < value.length) {
      const char = value[i++];
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (char === ',' && depth <= 0) break;
    }
  }
  return urls;
}

function hasFragment(document, fragment) {
  if (document.ids.has(fragment) || document.anchors.has(fragment)) return true;
  // HTML checks the literal fragment first, then percent-decodes with UTF-8
  // replacement semantics. Malformed percent escapes remain literal text.
  const decoded = fragment.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) =>
    Buffer.from(bytes.replace(/%/g, ''), 'hex').toString('utf8'),
  );
  return (
    document.ids.has(decoded) ||
    document.anchors.has(decoded) ||
    decoded.toLowerCase() === 'top'
  );
}

function elementNamespace(node, namespaces) {
  const parent = node.parent;
  let namespace = namespaces.get(parent) || 'html';
  if (
    namespace === 'svg' &&
    ['foreignobject', 'desc', 'title'].includes(parent.name)
  )
    namespace = 'html';
  if (namespace === 'math') {
    const textIntegration =
      ['mi', 'mo', 'mn', 'ms', 'mtext'].includes(parent.name) &&
      !['mglyph', 'malignmark'].includes(node.name);
    const annotationIntegration =
      parent.name === 'annotation-xml' &&
      (node.name === 'svg' ||
        ['text/html', 'application/xhtml+xml'].includes(
          (parent.attribs.encoding || '').toLowerCase(),
        ));
    if (textIntegration || annotationIntegration) namespace = 'html';
  }
  return namespace === 'html' && ['svg', 'math'].includes(node.name)
    ? node.name
    : namespace;
}

module.exports = function checkSite({
  files,
  stagingFiles,
  outputFiles,
  outputDirectory,
  priorFiles,
  compilation,
  siteUrl,
  checks,
}) {
  if (checks === false) return [];
  const enabled = {
    links: true,
    references: true,
    images: true,
    duplicates: true,
    ...checks,
  };
  const current = new Map(files.map((name) => [destinationKey(name), name]));
  const existence = new Map([...current.keys()].map((name) => [name, true]));
  const stale = new Set(
    priorFiles
      .filter((name) => !current.has(destinationKey(name)))
      .map(destinationKey),
  );
  const documents = new Map();
  const diagnostics = [];
  const base = new URL(siteUrl || 'https://pugneum.invalid/');

  function reader(name) {
    const key = destinationKey(name);
    if (current.has(key)) return {files: stagingFiles, name: current.get(key)};
    if (!stale.has(key) && outputFiles) return {files: outputFiles, name};
    return null;
  }

  function exists(name) {
    const key = destinationKey(name);
    if (existence.has(key)) return existence.get(key);
    const found = probe(name);
    existence.set(key, found);
    return found;
  }

  function probe(name) {
    const input = reader(name);
    if (!input) return false;
    try {
      input.files.readFile(input.name, {maxBytes: 0});
      return true;
    } catch (error) {
      if (
        error.code === 'PUGNEUM:FILESYSTEM_LIMIT_EXCEEDED' ||
        error.maxBytes === 0
      )
        return true;
      if (
        [
          'ENOENT',
          'ENOTDIR',
          'PUGNEUM:FILESYSTEM_NOT_REGULAR_FILE',
          'PUGNEUM:FILESYSTEM_NOT_DIRECTORY',
          'PUGNEUM:FILESYSTEM_PATH_ESCAPE',
        ].includes(error.code)
      )
        return false;
      throw error;
    }
  }

  function documentUrl(name) {
    return new URL(
      name.split(path.sep).map(encodeURIComponent).join('/'),
      base,
    );
  }

  function loadDocument(name) {
    const key = destinationKey(name);
    if (documents.has(key)) return documents.get(key);
    const input = reader(name);
    if (!input) return null;
    const filename = path.join(outputDirectory, name);
    const bytes = readInput(
      input.files,
      input.name,
      compilation,
      filename,
      'checking rendered HTML',
    );
    compilation.charge(
      'sourceBytes',
      bytes.length,
      {filename},
      'checking rendered HTML',
    );
    const html = bytes.toString('utf8');
    const handler = new BoundedDomHandler(compilation, filename);
    new Parser(handler).end(html);
    const dom = handler.root;
    const elements = [];
    const namespaces = new WeakMap();
    const pending = dom.children.slice().reverse();
    const ids = new Map(),
      anchors = new Set();
    while (pending.length) {
      const node = pending.pop();
      if (node.attribs) {
        namespaces.set(node, elementNamespace(node, namespaces));
        elements.push(node);
        if (node.attribs.id !== undefined && !ids.has(node.attribs.id))
          ids.set(node.attribs.id, node);
        if (
          namespaces.get(node) === 'html' &&
          node.name === 'a' &&
          node.attribs.name
        )
          anchors.add(node.attribs.name);
      }
      if (
        !(namespaces.get(node) === 'html' && node.name === 'template') &&
        node.children
      )
        for (let i = node.children.length - 1; i >= 0; i--)
          pending.push(node.children[i]);
    }
    const url = documentUrl(name);
    const baseElement = elements.find(
      (node) =>
        namespaces.get(node) === 'html' &&
        node.name === 'base' &&
        node.attribs.href !== undefined,
    );
    let effectiveBase = url;
    if (baseElement) {
      try {
        effectiveBase = new URL(baseElement.attribs.href, url);
      } catch (_) {}
    }
    const lines = [0];
    for (let i = 0; i < html.length; i++)
      if (html[i] === '\n') lines.push(i + 1);
    const document = {
      name,
      html,
      elements,
      namespaces,
      ids,
      anchors,
      effectiveBase,
      lines,
    };
    documents.set(key, document);
    return document;
  }

  function report(document, node, code, message, severity = 'error') {
    const start = node.startIndex || 0;
    let low = 0,
      high = document.lines.length;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (document.lines[mid] <= start) low = mid;
      else high = mid;
    }
    const location = {
      filename: path.join(outputDirectory, document.name),
      line: low + 1,
      column: start - document.lines[low] + 1,
    };
    compilation.charge(
      'diagnostics',
      1,
      location,
      'checking document relationships',
    );
    const record = (severity === 'warning' ? makeError.warning : makeError)(
      code,
      message,
      location,
    ).toJSON();
    diagnostics.push(record);
  }

  function localTarget(value, document) {
    const url = new URL(value, document.effectiveBase);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin !== base.origin ||
      url.username ||
      url.password
    )
      return null;
    if (!url.pathname.startsWith(base.pathname)) return null;
    const raw = url.pathname.slice(base.pathname.length);
    const segments = raw.split('/').map((segment) => {
      const decoded = decodeURIComponent(segment);
      if (
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0') ||
        decoded === '..' ||
        decoded === '.'
      )
        throw new Error('Invalid local URL path');
      return decoded;
    });
    if (!segments.at(-1)) segments.push('index.html');
    let name = path.join(...segments);
    let found = exists(name);
    if (!found && exists(path.join(name, 'index.html'))) {
      name = path.join(name, 'index.html');
      found = true;
    }
    return {
      name,
      found,
      fragment: url.hash.slice(1).split(':~:')[0],
    };
  }

  for (const name of files
    .filter((filename) => /\.html?$/i.test(filename))
    .sort()) {
    const document = loadDocument(name);
    const seen = new Set();
    for (const node of document.elements) {
      const attrs = node.attribs;
      const namespace = document.namespaces.get(node);
      if (enabled.duplicates && attrs.id !== undefined) {
        if (seen.has(attrs.id))
          report(
            document,
            node,
            'DUPLICATE_ID',
            `Duplicate id '${attrs.id}' (ids must be unique)`,
            'warning',
          );
        seen.add(attrs.id);
      }
      if (
        enabled.images &&
        namespace === 'html' &&
        node.name === 'img' &&
        attrs.alt === undefined
      )
        report(
          document,
          node,
          'IMG_WITHOUT_ALT',
          'img has no alt attribute (use alt="" for purely decorative images)',
          'warning',
        );
      if (enabled.references) {
        for (const attribute of ['aria-labelledby', 'aria-describedby']) {
          if (attrs[attribute] !== undefined)
            for (const id of attrs[attribute]
              .split(/[\t\n\f\r ]+/)
              .filter(Boolean)) {
              if (!document.ids.has(id))
                report(
                  document,
                  node,
                  'MISSING_ID_TARGET',
                  `${attribute} refers to missing id '${id}'`,
                );
            }
        }
        if (
          namespace === 'html' &&
          node.name === 'label' &&
          attrs.for !== undefined
        ) {
          const target = document.ids.get(attrs.for);
          const labelable =
            target &&
            ([
              'button',
              'meter',
              'output',
              'progress',
              'select',
              'textarea',
            ].includes(target.name) ||
              (target.name === 'input' &&
                (target.attribs.type || '').toLowerCase() !== 'hidden') ||
              target.name.includes('-'));
          if (!labelable)
            report(
              document,
              node,
              'INVALID_LABEL_TARGET',
              `label for='${attrs.for}' has no matching labelable control`,
            );
        }
      }
      if (!enabled.links || node.name === 'base') continue;
      const urls = [];
      if (
        namespace === 'svg' &&
        ['a', 'use', 'image', 'feimage', 'script'].includes(node.name)
      ) {
        const href =
          attrs.href === undefined ? attrs['xlink:href'] : attrs.href;
        if (href !== undefined) urls.push(href);
      }
      if (
        namespace === 'html' &&
        ['a', 'area', 'link'].includes(node.name) &&
        attrs.href !== undefined
      )
        urls.push(attrs.href);
      if (
        namespace === 'html' &&
        [
          'img',
          'script',
          'iframe',
          'audio',
          'video',
          'source',
          'track',
          'input',
          'embed',
        ].includes(node.name) &&
        attrs.src !== undefined
      )
        urls.push(attrs.src);
      if (
        namespace === 'html' &&
        node.name === 'video' &&
        attrs.poster !== undefined
      )
        urls.push(attrs.poster);
      if (
        namespace === 'html' &&
        ['img', 'source'].includes(node.name) &&
        attrs.srcset !== undefined
      )
        urls.push(...srcsetUrls(attrs.srcset));
      for (const url of urls) {
        let target;
        try {
          target = localTarget(url, document);
        } catch (_) {
          report(
            document,
            node,
            'INVALID_LOCAL_URL',
            `Cannot resolve local URL '${url}'`,
          );
          continue;
        }
        if (!target) continue;
        if (!target.found) {
          report(
            document,
            node,
            'BROKEN_LINK',
            `Local URL '${url}' has no output file '${target.name}'`,
          );
          continue;
        }
        if (target.fragment && /\.html?$/i.test(target.name)) {
          const linked = loadDocument(target.name);
          if (!hasFragment(linked, target.fragment))
            report(
              document,
              node,
              'BROKEN_FRAGMENT',
              `Local URL '${url}' has no target '${target.fragment}'`,
            );
        }
      }
    }
  }
  return diagnostics;
};
