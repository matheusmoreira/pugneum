const makeError = require('pugneum-error');
const context = makeError.location;

function error(code, message, node, sourceSet) {
  throw makeError(code, message, context(node, sourceSet));
}

function warn(code, message, node, sourceSet, warnings) {
  warnings.push(makeError.warning(code, message, context(node, sourceSet)));
}

module.exports = {context, error, warn};
