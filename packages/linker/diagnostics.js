const makeError = require('pugneum-error');
const context = makeError.location;

function error(code, message, node, sourceSet) {
  throw makeError(code, message, context(node, sourceSet));
}

function warn(code, message, node, options) {
  makeError.recordWarning(
    options,
    makeError.warning(code, message, context(node, options)),
  );
}

module.exports = {context, error, warn};
