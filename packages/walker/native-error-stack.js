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
// descriptor lives on a prototype or under another key. Follow normal property
// shadowing without invoking application accessors. A copier can supply its
// selected own descriptors, including fields materialized by the current phase.
nativeErrorStack.find = function (value, ownDescriptors) {
  if (!stack?.get) return;
  const seenKeys = new Set();
  const seenPrototypes = new Set();
  const indexed = types.isTypedArray(value);
  for (
    let current = value;
    current !== null;
    current = Object.getPrototypeOf(current)
  ) {
    if (seenPrototypes.has(current)) return;
    seenPrototypes.add(current);
    const selected = current === value && ownDescriptors;
    for (const key of selected ? selected.keys() : Reflect.ownKeys(current)) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      // Integer-indexed views never consult prototypes for numeric indices,
      // including an index outside their current byte range.
      if (
        indexed &&
        typeof key === 'string' &&
        (key === '-0' || String(Number(key)) === key)
      )
        continue;
      const descriptor = selected
        ? selected.get(key)
        : Object.getOwnPropertyDescriptor(current, key);
      const native = descriptor?.get && nativeErrorStack(descriptor.get);
      if (native) return native;
    }
  }
};
