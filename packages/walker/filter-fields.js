'use strict';

// Fields needed by phases that take ownership of filter invocations. A
// destination can already be an application accessor; only inputs are read.
const location = ['filename', 'line', 'column'];
// A finalized Text or Block can become an invocation between stages.
// Its display value and input provenance belong to the previous result.
const outputAnnotations = [
  Symbol.for('pugneum.literalText'),
  Symbol.for('pugneum.scalarBody'),
  Symbol.for('pugneum.filterInputFilename'),
  Symbol.for('pugneum.generatedOutput'),
];
const remove = ['block', 'attrs', 'attributeBlocks', 'name'];
// A line flag belongs to the Text or Block that supplied it. An invocation
// can reuse that record, but its new result starts without a line role.
const text = {
  write: ['type', 'val'],
  remove,
  lineFlag: 'isFootnoteSeparator',
};
const syntax = {
  write: ['type', 'nodes'],
  remove: [...remove, 'val'],
  lineFlag: 'isFootnoteBody',
};
const raw = {...text, remove: ['file', 'filters']};

function fields(input, outputs) {
  // A nested invocation can inherit a publisher from a former Block role.
  // The filterer decides whether this is the current document's root map.
  const destinations = new Set([
    ...outputAnnotations,
    Symbol.for('pugneum.sourceRegistry'),
  ]);
  for (const {write, remove, lineFlag} of Object.values(outputs)) {
    for (const key of [...write, ...remove, lineFlag])
      if (!input.includes(key)) destinations.add(key);
  }
  return {input, outputs, destinations};
}

exports.location = location;
exports.outputAnnotations = outputAnnotations;
exports.Filter = fields(['type', 'name', 'attrs', 'block', ...location], {
  text,
  html: text,
  syntax,
  pugneum: {...syntax, write: [...syntax.write, ...location]},
});
exports.RawInclude = fields(['type', 'file', 'filters'], {
  text: raw,
  html: raw,
});
