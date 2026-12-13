'use strict';

// Fields needed by phases that take ownership of filter invocations. A
// destination can already be an application accessor; only inputs are read.
const location = ['filename', 'line', 'column'];
// A previously finalized Text can become an invocation between stages.
// Its display value and body origin both belong to the previous result.
const scalarAnnotations = [
  Symbol.for('pugneum.literalText'),
  Symbol.for('pugneum.scalarBody'),
];
const remove = ['block', 'attrs', 'attributeBlocks', 'name'];
const text = {write: ['type', 'val'], remove};
const syntax = {write: ['type', 'nodes'], remove: [...remove, 'val']};
const raw = {write: ['type', 'val'], remove: ['file', 'filters']};

function fields(input, outputs) {
  const destinations = new Set(scalarAnnotations);
  for (const {write, remove} of Object.values(outputs)) {
    for (const key of [...write, ...remove])
      if (!input.includes(key)) destinations.add(key);
  }
  return {input, outputs, destinations};
}

exports.location = location;
exports.scalarAnnotations = scalarAnnotations;
exports.Filter = fields(['type', 'name', 'attrs', 'block', ...location], {
  text,
  html: text,
  syntax,
  pugneum: {write: [...syntax.write, ...location], remove: syntax.remove},
});
exports.RawInclude = fields(['type', 'file', 'filters'], {
  text: raw,
  html: raw,
});
