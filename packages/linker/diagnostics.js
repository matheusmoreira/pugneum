const makeError = require('pugneum-error');
const context = makeError.location;

function error(code, message, node, sourceSet) {
  throw makeError(code, message, context(node, sourceSet));
}

function warn(code, message, node, options, fallbackOnly = false) {
  const warning = makeError.warning(code, message, context(node, options));
  // The output checker parses noscript as text. Keep these author warnings
  // when the build substitutes diagnostics from the parsed output.
  if (fallbackOnly)
    Object.defineProperty(warning, 'fallbackOnly', {value: true});
  makeError.recordWarning(options, warning);
}

module.exports = {context, error, warn};
