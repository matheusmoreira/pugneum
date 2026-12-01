'use strict';

// Fields needed by phases that take ownership of filter invocations. A
// destination can already be an application accessor; only inputs are read.
const location = ['filename', 'line', 'column'];
const remove = ['block', 'attrs', 'attributeBlocks', 'name'];
const text = {write: ['type', 'val'], remove};
const syntax = {write: ['type', 'nodes'], remove: [...remove, 'val']};
const raw = {write: ['type', 'val'], remove: ['file', 'filters']};

function fields(input, outputs) {
  const destinations = new Set();
  for (const {write, remove} of Object.values(outputs)) {
    for (const key of [...write, ...remove])
      if (!input.includes(key)) destinations.add(key);
  }
  return {input, outputs, destinations};
}

exports.location = location;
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
