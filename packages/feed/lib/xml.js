// XML 1.0 §2.2: Char ::= #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] |
//   [#x10000-#x10FFFF]. Everything else is illegal in XML text.
//
// Unicode matching treats a valid surrogate pair as one code point. Strip
// lone surrogates in the same pass as controls so a deletion cannot join
// two unpaired halves into a character the author never supplied.
const ILLEGAL_XML = /[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/gu;

function stripIllegalXml(str) {
  if (str == null) return '';
  return String(str).replace(ILLEGAL_XML, '');
}

exports.stripIllegalXml = stripIllegalXml;

exports.escapeXml = function escapeXml(str) {
  return stripIllegalXml(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
};

exports.escapeCdata = function escapeCdata(str) {
  return stripIllegalXml(str).replace(/]]>/g, ']]]]><![CDATA[>');
};
