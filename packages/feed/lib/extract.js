const fs = require('fs');
const parse5 = require('parse5');
const {parseAuthoredDate} = require('pugneum-filesystem/feed-config');
const {
  resolveDocumentBase,
  rewriteRelativeUrls,
  trimAsciiWhitespace,
} = require('./urls');

// HTML template contents live in a separate fragment. Follow childNodes
// for document metadata and entries, leaving stored content to the serializer.
function* documentNodes(root, skipChildren) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    yield node;
    if (!node.childNodes || skipChildren?.(node)) continue;
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      pending.push(node.childNodes[i]);
  }
}

function attribute(node, name) {
  return node.attrs?.find((attr) => !attr.prefix && attr.name === name)?.value;
}

function textContent(root) {
  let text = '';
  for (const node of documentNodes(root))
    if (node.nodeName === '#text') text += node.value;
  return text;
}

function readDocument(filename, readFile) {
  const html = (readFile || fs.readFileSync)(filename, 'utf8');
  return parse5.parse(html.replace(/^\uFEFF/, ''));
}

exports.indexPage = function indexPage(indexPath, readFile) {
  const dom = readDocument(indexPath, readFile);
  const {url, title, description, author, language} = metadata(dom);
  return {
    url,
    title,
    description,
    author,
    language,
    entries: extractEntries(dom),
  };
};

exports.articlePage = function articlePage(
  filePath,
  tagName,
  readFile,
  articleUrl,
) {
  const dom = readDocument(filePath, readFile);
  const {url, title, description, author, keywords} = metadata(dom);
  const contentBase = articleUrl ? resolveDocumentBase(url, articleUrl) : null;
  const content = extractContent(dom, tagName, contentBase);

  return {title, description, author, keywords, content};
};

function metadata(dom) {
  const meta = Object.create(null);
  let url = null;
  let title = null;
  let language = null;
  for (const node of documentNodes(dom)) {
    if (node.namespaceURI !== parse5.html.NS.HTML) continue;
    if (node.tagName === 'html') language = attribute(node, 'lang') || null;
    if (node.tagName === 'base' && url === null) {
      const href = attribute(node, 'href');
      if (href !== undefined) url = trimAsciiWhitespace(href);
    }
    if (
      node.tagName === 'title' &&
      node.parentNode.tagName === 'head' &&
      title === null
    )
      title = textContent(node);
    if (node.tagName === 'meta') {
      const raw = attribute(node, 'name');
      const name = raw && asciiLowerCase(raw);
      if (name && meta[name] === undefined)
        meta[name] = attribute(node, 'content') || null;
    }
  }
  return {
    url,
    title,
    language,
    description: meta.description ?? null,
    author: meta.author ?? null,
    keywords: extractKeywords(meta.keywords),
  };
}

function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, (character) =>
    String.fromCharCode(character.charCodeAt(0) + 32),
  );
}

function extractEntries(dom) {
  const entries = [];
  // Only the outermost dated element owns an entry. Its first link may
  // be the dated element itself.
  const publication = (node) => attribute(node, 'data-published-at');
  for (const entry of documentNodes(dom, publication)) {
    const published = publication(entry);
    if (!published) continue;
    for (const link of documentNodes(entry)) {
      if (link.tagName !== 'a') continue;
      const href = attribute(link, 'href');
      if (!href) continue;
      const publishedDate = parseAuthoredDate(published);
      entries.push({
        href,
        title: textContent(link),
        published,
        publishedEpoch: publishedDate ? publishedDate.getTime() : null,
      });
      break;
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

function extractKeywords(raw) {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k !== '');
}

function extractContent(dom, tagName, contentBase) {
  for (const node of documentNodes(dom)) {
    if (!node.tagName || asciiLowerCase(node.tagName) !== tagName) continue;
    if (contentBase) rewriteRelativeUrls(node, contentBase);
    return parse5.serialize(node, {
      treeAdapter: {
        ...parse5.defaultTreeAdapter,
        getTextNodeContent(text) {
          // HTML parsing consumes one LF immediately after these start tags.
          // The selector itself contributes only its children to the feed.
          const parent = text.parentNode;
          if (
            text.value.startsWith('\n') &&
            parent !== node &&
            parent.namespaceURI === parse5.html.NS.HTML &&
            (parent.tagName === 'pre' || parent.tagName === 'textarea') &&
            parent.childNodes[0] === text
          )
            return '\n' + text.value;
          return text.value;
        },
      },
    });
  }
  return '';
}
