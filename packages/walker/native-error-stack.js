'use strict';

const {types} = require('node:util');
const stack = Object.getOwnPropertyDescriptor(new Error(), 'stack');
const realmGetters = new WeakMap();
if (stack?.get) realmGetters.set(Function.prototype, stack.get);

// V8 provides one native stack getter per realm. An Error can have any
// prototype and any own stack descriptor. Identify the getter itself without
// calling it, so a custom accessor does not even cause stack formatting.
module.exports = nativeErrorStack;
function nativeErrorStack(getter) {
  if (!stack?.get || typeof getter !== 'function') return;
  if (getter === stack.get) return stack;
  if (types.isProxy(getter)) return;
  const prototype = Object.getPrototypeOf(getter);
  if (!prototype || types.isProxy(prototype)) return;
  const known = realmGetters.get(prototype);
  if (known) return getter === known ? stack : undefined;
  // These intrinsics throw a TypeError from their own realm on a non-callable
  // receiver. An overridden method can be skipped. Bound functions, proxies
  // and application implementations cannot reproduce V8's named native
  // source through Function.prototype.toString.
  for (const name of ['bind', 'call', 'apply', 'toString']) {
    const method = Object.getOwnPropertyDescriptor(prototype, name)?.value;
    if (
      typeof method !== 'function' ||
      Function.prototype.toString.call(method) !==
        `function ${name}() { [native code] }`
    )
      continue;
    try {
      Reflect.apply(method, null, []);
    } catch (error) {
      const nativeGetter = Object.getOwnPropertyDescriptor(error, 'stack')?.get;
      if (nativeGetter) {
        realmGetters.set(prototype, nativeGetter);
        return getter === nativeGetter ? stack : undefined;
      }
    }
  }
}

// Native stack accessors read private state from their receiver even when the
// descriptor lives on a prototype or under another key. The copier supplies
// the same visible descriptors it uses to discover ordinary object aliases.
nativeErrorStack.find = function (...properties) {
  if (!stack?.get) return;
  for (const descriptors of properties)
    for (const [, descriptor] of descriptors) {
      const native = descriptor?.get && nativeErrorStack(descriptor.get);
      if (native) return native;
    }
};
