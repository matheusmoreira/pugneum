'use strict';

const path = require('node:path');
const {
  parse,
  defaultTreeAdapter,
  html: {NS},
} = require('parse5');
const makeError = require('pugneum-error');
const createSiteMapping = require('pugneum-filesystem/site-mapping');
const {storedRelativeFile} = require('pugneum-filesystem/path-identity');
const readInput = require('./read-input');

const svgHrefElements = new Set([
  'a',
  'animate',
  'animateMotion',
  'animateTransform',
  'feImage',
  'image',
  'linearGradient',
  'mpath',
  'pattern',
  'radialGradient',
  'script',
  'set',
  'textPath',
  'use',
]);

function parseDocument(html, compilation, filename) {
  // Charge each source node as it is created, including stored template
  // children. Implied wrappers have no source location.
  return parse(html, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      setNodeSourceCodeLocation(node, location) {
        if (location)
          compilation.charge(
            'astNodes',
            1,
            {filename},
            'parsing rendered HTML nodes',
          );
        defaultTreeAdapter.setNodeSourceCodeLocation(node, location);
      },
    },
  });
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

function hasFragment(document, fragment, idOnly) {
  if (document.ids.has(fragment) || (!idOnly && document.anchors.has(fragment)))
    return true;
  // HTML checks the literal fragment first, then percent-decodes with UTF-8
  // replacement semantics. Malformed percent escapes remain literal text.
  const decoded = fragment.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) =>
    Buffer.from(bytes.replace(/%/g, ''), 'hex').toString('utf8'),
  );
  return (
    document.ids.has(decoded) ||
    (!idOnly &&
      (document.anchors.has(decoded) || decoded.toLowerCase() === 'top'))
  );
}

module.exports = function checkSite({
  files,
  stagingFiles,
  outputDirectory,
  compilation,
  siteUrl,
  extensionless = false,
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
  const current = new Set(files);
  const directories = new Map();
  const aliases = new Map();
  let inventoryBySpelling;
  const documents = new Map();
  const diagnostics = [];
  const site = createSiteMapping(siteUrl || 'https://pugneum.invalid/');

  function listedName(name) {
    if (current.has(name)) return name;
    if (!stagingFiles.root) return;
    if (!aliases.has(name)) {
      const stored = storedRelativeFile(stagingFiles.root, name, directories);
      // A shared parent may have kept the spelling of an earlier asset.
      // Index by directory entry, never by inode (unlisted hard links).
      if (
        stored !== undefined &&
        !current.has(stored) &&
        !inventoryBySpelling
      ) {
        inventoryBySpelling = new Map();
        for (const file of files) {
          const spelling = storedRelativeFile(
            stagingFiles.root,
            file,
            directories,
          );
          if (spelling !== undefined) inventoryBySpelling.set(spelling, file);
        }
      }
      aliases.set(
        name,
        current.has(stored) ? stored : inventoryBySpelling?.get(stored),
      );
    }
    return aliases.get(name);
  }

  function documentUrl(name) {
    return site.url(name);
  }

  function loadDocument(name) {
    if (documents.has(name)) return documents.get(name);
    const filename = path.join(outputDirectory, name);
    const bytes = readInput(
      stagingFiles,
      name,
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
    // Ignore the UTF-8 signature without shifting first-line columns.
    const html = bytes.toString('utf8').replace(/^\uFEFF/, ' ');
    const dom = parseDocument(html, compilation, filename);
    const elements = [];
    const ids = new Map();
    const anchors = new Set();
    // HTML template contents live in a separate fragment, outside childNodes.
    const pending = [dom];
    while (pending.length) {
      const node = pending.pop();
      if (node.childNodes)
        for (let i = node.childNodes.length - 1; i >= 0; i--)
          pending.push(node.childNodes[i]);
      if (!node.tagName) continue;
      const attribs = Object.create(null);
      for (const {prefix, name, value} of node.attrs)
        attribs[prefix ? prefix + ':' + name : name] = value;
      const element = {
        name: node.tagName,
        namespace: node.namespaceURI,
        attribs,
        location: node.sourceCodeLocation,
      };
      elements.push(element);
      if (attribs.id !== undefined && !ids.has(attribs.id))
        ids.set(attribs.id, element);
      if (element.namespace === NS.HTML && element.name === 'a' && attribs.name)
        anchors.add(attribs.name);
    }
    const url = documentUrl(name);
    const baseElement = elements.find(
      (node) =>
        node.namespace === NS.HTML &&
        node.name === 'base' &&
        node.attribs.href !== undefined,
    );
    const effectiveBase = createSiteMapping.resolveDocumentBase(
      baseElement?.attribs.href,
      url,
    ).url;
    const document = {name, elements, ids, anchors, effectiveBase};
    documents.set(name, document);
    return document;
  }

  function report(document, node, code, message, severity = 'error') {
    const location = {
      filename: path.join(outputDirectory, document.name),
      line: node.location?.startLine ?? 1,
      column: node.location?.startCol ?? 1,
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
    const name = site.path(url);
    if (name === null) return null;
    const candidates = createSiteMapping.fileCandidates(name, extensionless);
    let selected;
    for (const candidate of candidates) {
      selected = listedName(candidate.path);
      if (selected !== undefined) break;
    }
    return {
      name: selected ?? candidates[0].path,
      found: selected !== undefined,
      fragment: url.hash.slice(1).split(':~:')[0],
    };
  }

  for (const name of files
    .filter((filename) => /\.html?$/i.test(filename))
    .sort()) {
    const document = loadDocument(name);
    for (const node of document.elements) {
      const attrs = node.attribs;
      const namespace = node.namespace;
      if (
        enabled.duplicates &&
        attrs.id !== undefined &&
        document.ids.get(attrs.id) !== node
      )
        report(
          document,
          node,
          'DUPLICATE_ID',
          `Duplicate id '${attrs.id}' (ids must be unique)`,
          'warning',
        );
      if (
        enabled.images &&
        namespace === NS.HTML &&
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
          namespace === NS.HTML &&
          node.name === 'label' &&
          attrs.for !== undefined
        ) {
          const target = document.ids.get(attrs.for);
          const labelable =
            target &&
            target.namespace === NS.HTML &&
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
      if (namespace === NS.SVG && svgHrefElements.has(node.name)) {
        const href =
          attrs.href === undefined ? attrs['xlink:href'] : attrs.href;
        if (href !== undefined) urls.push(href);
      }
      if (
        namespace === NS.HTML &&
        ['a', 'area', 'link'].includes(node.name) &&
        attrs.href !== undefined
      )
        urls.push(attrs.href);
      if (
        namespace === NS.HTML &&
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
        namespace === NS.HTML &&
        node.name === 'video' &&
        attrs.poster !== undefined
      )
        urls.push(attrs.poster);
      if (
        namespace === NS.HTML &&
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
          const idOnly = namespace === NS.SVG && node.name !== 'a';
          if (!hasFragment(linked, target.fragment, idOnly))
            report(
              document,
              node,
              'BROKEN_FRAGMENT',
              `Local URL '${url}' has no target '${target.fragment}'`,
            );
        }
      }
    }
    // Later pages can still link to IDs and named anchors.
    document.elements.length = 0;
  }
  return diagnostics;
};
