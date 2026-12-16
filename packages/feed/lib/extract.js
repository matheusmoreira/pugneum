const fs = require('fs');
const htmlparser2 = require('htmlparser2');
const DomUtils = htmlparser2.DomUtils;
const {parseAuthoredDate} = require('pugneum-filesystem/feed-config');
const {
  resolveDocumentBase,
  rewriteRelativeUrls,
  trimAsciiWhitespace,
} = require('./urls');

// htmlparser2 retains template children in its tree. Extraction sees only the
// live document, while serialization of a selected article keeps all markup.
// Foreign elements named template are ordinary elements; HTML integration
// points return their children to HTML namespace rules.
function* documentNodes(root, inheritedNamespace = 'html') {
  const pending = [{node: root, namespace: inheritedNamespace}];
  while (pending.length) {
    let {node, namespace} = pending.pop();
    if (node.name) {
      const parent = node.parent;
      if (
        namespace === 'svg' &&
        ['foreignobject', 'desc', 'title'].includes(parent && parent.name)
      )
        namespace = 'html';
      if (namespace === 'math' && parent) {
        const textIntegration =
          ['mi', 'mo', 'mn', 'ms', 'mtext'].includes(parent.name) &&
          !['mglyph', 'malignmark'].includes(node.name);
        const annotationIntegration =
          parent.name === 'annotation-xml' &&
          (node.name === 'svg' ||
            ['text/html', 'application/xhtml+xml'].includes(
              asciiLowerCase(parent.attribs.encoding || ''),
            ));
        if (textIntegration || annotationIntegration) namespace = 'html';
      }
      if (namespace === 'html' && ['svg', 'math'].includes(node.name))
        namespace = node.name;
    }
    yield {node, namespace};
    if (namespace === 'html' && node.name === 'template') continue;
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--)
        pending.push({node: node.children[i], namespace});
    }
  }
}

function findHtmlElement(dom, name, predicate = () => true) {
  for (const {node, namespace} of documentNodes(dom))
    if (namespace === 'html' && node.name === name && predicate(node))
      return node;
}

function readDocument(filename, readFile) {
  const html = (readFile || fs.readFileSync)(filename, 'utf8');
  return htmlparser2.parseDocument(html.replace(/^\uFEFF/, ''));
}

exports.indexPage = function indexPage(indexPath, readFile) {
  const dom = readDocument(indexPath, readFile);
  const metaMap = extractMetaMap(dom);

  const url = extractBaseHref(dom);
  const title = extractTitle(dom);
  const description = metaValue(metaMap, 'description');
  const author = metaValue(metaMap, 'author');
  const language = extractLanguage(dom);
  const entries = extractEntries(dom);

  return {url, title, description, author, language, entries};
};

exports.articlePage = function articlePage(
  filePath,
  tagName,
  readFile,
  articleUrl,
) {
  const dom = readDocument(filePath, readFile);
  const metaMap = extractMetaMap(dom);

  const title = extractTitle(dom);
  const description = metaValue(metaMap, 'description');
  const author = metaValue(metaMap, 'author');
  const keywords = extractKeywords(metaMap);
  const contentBase = articleUrl
    ? resolveDocumentBase(extractBaseHref(dom), articleUrl)
    : null;
  const content = extractContent(dom, tagName, contentBase);

  return {title, description, author, keywords, content};
};

// The first base element carrying href establishes the document base; a prior
// target-only base does not suppress it.
function extractBaseHref(dom) {
  const base = findHtmlElement(
    dom,
    'base',
    (element) => element.attribs.href !== undefined,
  );
  return base ? trimAsciiWhitespace(base.attribs.href) : null;
}

// htmlparser2 does not synthesize omitted head tags. Recognize the document's
// leading head content without accepting titles in body or foreign markup.
function extractTitle(dom) {
  const container = findHtmlElement(dom, 'html') || dom;
  for (const node of container.children) {
    if (node.type === 'text') {
      if (/^[\t\n\r\f ]*$/.test(node.data)) continue;
      break;
    }
    if (!node.name || node.type === 'directive') continue;
    if (node.name === 'head') {
      const title = node.children.find((child) => child.name === 'title');
      return title ? DomUtils.textContent(title) : null;
    }
    if (node.name === 'title') return DomUtils.textContent(node);
    if (
      ![
        'base',
        'basefont',
        'bgsound',
        'link',
        'meta',
        'noframes',
        'noscript',
        'script',
        'style',
        'template',
      ].includes(node.name)
    )
      break;
  }
  return null;
}

// Collect every <meta name=...> content once per page into an ASCII-folded
// name->content map, so description/author/keywords are read from a single
// document walk instead of one full scan each. A null-prototype map keeps a
// <meta name="__proto__"> from colliding with inherited object keys.
function extractMetaMap(dom) {
  const map = Object.create(null);
  for (const {node, namespace} of documentNodes(dom)) {
    if (namespace !== 'html' || node.name !== 'meta') continue;
    const rawName = node.attribs.name;
    const name = rawName && asciiLowerCase(rawName);
    if (name && map[name] === undefined) {
      map[name] = node.attribs.content || null;
    }
  }
  return map;
}

function metaValue(metaMap, name) {
  return metaMap[name] !== undefined ? metaMap[name] : null;
}

function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, (character) =>
    String.fromCharCode(character.charCodeAt(0) + 32),
  );
}

function extractLanguage(dom) {
  const html = findHtmlElement(dom, 'html');
  return (html && html.attribs.lang) || null;
}

function extractEntries(dom) {
  const entries = [];
  const elements = [];
  const namespaces = new WeakMap();
  for (const {node, namespace} of documentNodes(dom)) {
    if (node.attribs && node.attribs['data-published-at']) {
      elements.push(node);
      namespaces.set(node, namespace);
    }
  }

  // Skip elements that are descendants of other matched elements. An element is
  // top-level iff none of its ancestors is itself a match, so walk each match's
  // parent chain once against a Set of matches — O(N*depth) instead of the O(N^2)
  // pairwise filter+some this replaces.
  const matched = new Set(elements);
  const topLevel = elements.filter((el) => {
    let current = el.parent;
    while (current) {
      if (matched.has(current)) return false;
      current = current.parent;
    }
    return true;
  });

  for (let i = 0; i < topLevel.length; i++) {
    const published = topLevel[i].attribs['data-published-at'];
    // Use the first anchor that actually has an href, not links[0]: a leading
    // <a id>/<a name> or icon anchor must not drop the whole entry.
    let link;
    let linkNamespace;
    for (const {node, namespace} of documentNodes(
      topLevel[i],
      namespaces.get(topLevel[i]),
    )) {
      if (node.name === 'a' && node.attribs.href) {
        link = node;
        linkNamespace = namespace;
        break;
      }
    }
    if (link) {
      let title = '';
      for (const {node} of documentNodes(link, linkNamespace))
        if (node.type === 'text') title += node.data;
      const publishedDate = parseAuthoredDate(published);
      entries.push({
        href: link.attribs.href,
        title,
        published: published || '',
        publishedEpoch: publishedDate ? publishedDate.getTime() : null,
      });
    }
  }

  // Compare parsed instants, not their differently-offset source spellings.
  // Invalid values sort after valid entries, while equal instants and invalid
  // peers return 0 so the runtime's stable sort preserves document order.
  entries.sort(comparePublishedDesc);
  return entries;
}

function comparePublishedDesc(a, b) {
  const aValid = Number.isFinite(a.publishedEpoch);
  const bValid = Number.isFinite(b.publishedEpoch);
  if (aValid && bValid) return b.publishedEpoch - a.publishedEpoch;
  if (aValid) return -1;
  if (bValid) return 1;
  return 0;
}

function extractKeywords(metaMap) {
  const raw = metaValue(metaMap, 'keywords');
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k !== '');
}

function extractContent(dom, tagName, contentBase) {
  for (const {node} of documentNodes(dom)) {
    if (node.name !== tagName) continue;
    if (contentBase) rewriteRelativeUrls(node, contentBase);
    return DomUtils.getInnerHTML(node);
  }
  return '';
}
