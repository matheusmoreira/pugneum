'use strict';

const {types} = require('node:util');
const stack = Object.getOwnPropertyDescriptor(new Error(), 'stack');
const realmGetters = new WeakMap();
if (stack?.get) realmGetters.set(Function.prototype, stack.get);

// A later pass, possibly in another installation, may need to update an
// immutable receiver. The private state outlives any accessor or prototype.
const capturedKey = Symbol.for('pugneum.walker.capturedStacks');
if (!Object.hasOwn(globalThis, capturedKey))
  Object.defineProperty(globalThis, capturedKey, {value: new WeakMap()});
const captured = globalThis[capturedKey];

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

// Accessors can live on a prototype or under another key. The copier supplies
// the same visible descriptors it uses to discover ordinary object aliases.
nativeErrorStack.find = function (...properties) {
  if (!stack?.get) return;
  for (const descriptors of properties)
    for (const [, descriptor] of descriptors) {
      const native = descriptor?.get && nativeErrorStack(descriptor.get);
      if (native) return native;
    }
};

// Publication follows the descriptors visible on each receiver. A private
// layer can keep the storage for a renamed or inherited accessor, even when
// the layer exposes no getter of its own. Only a live receiver can introduce
// that edge. Keep the observed value for the layer's copy in either order.
nativeErrorStack.references = function (follow) {
  const layers = new WeakMap();
  function visit(record, descriptor) {
    if (captured.get(record) === 'layer') return;
    const value = descriptor.get.call(record);
    follow(record, value, undefined, descriptor);
    if (!value || typeof value !== 'object') return;
    for (let node = record; node; node = Object.getPrototypeOf(node)) {
      const state = captured.get(node);
      if (state === 'layer') {
        if (!layers.has(node) && !ownsStack(record, value)) {
          layers.set(node, {descriptor, value});
          follow(node, value);
        }
        return;
      }
      if (state || types.isNativeError(node)) return;
    }
  }
  return {layers, visit};
};

nativeErrorStack.capture = function (copy, source) {
  Error.captureStackTrace(copy);
  captured.set(copy, captured.get(source) ?? 'receiver');
};

// V8 writes the nearest captured state, even with an own accessor. For an
// object-valued stack, temporarily isolating the receiver distinguishes a
// local capture from a prototype that holds the very same object.
function ownsStack(record, value) {
  if (captured.has(record) || types.isNativeError(record)) return true;
  const prototype = Object.getPrototypeOf(record);
  if (prototype) {
    // An immutable receiver cannot be isolated. Probing the prototype could
    // format an unrelated stack or invoke an application formatter.
    if (!Object.isExtensible(record)) return false;
    Object.setPrototypeOf(record, null);
    try {
      if (stack.get.call(record) !== value) return false;
    } finally {
      Object.setPrototypeOf(record, prototype);
    }
  }
  captured.set(record, 'receiver');
  return true;
}

// Creating private state directly on an uncaptured receiver is irreversible.
// A private layer can be installed and rolled back like any other decorator.
function stackLayer(record, value) {
  const layer = Object.create(Object.getPrototypeOf(record));
  Error.captureStackTrace(layer);
  captured.set(layer, 'layer');
  delete layer.stack;
  stack.set.call(layer, value);
  return layer;
}

// A retained receiver can inherit storage from another retained receiver.
// Update ancestors first so one installation serves every dependent record,
// regardless of traversal order. Visit shared prototype chains only once.
nativeErrorStack.publish = function (changes, {save, install}) {
  if (!changes.size) return;
  const seen = new Set();
  for (const receiver of changes.keys()) {
    const chain = [];
    for (
      let node = receiver;
      node && !seen.has(node);
      node = Object.getPrototypeOf(node)
    ) {
      seen.add(node);
      if (changes.has(node)) chain.push(node);
    }
    while (chain.length) {
      const record = chain.pop();
      const {value, replacement} = changes.get(record);
      // A projected prototype may already supply the new value.
      if (stack.get.call(record) === replacement) continue;
      if (ownsStack(record, value)) {
        save(record, () => stack.set.call(record, value));
        stack.set.call(record, replacement);
      } else install(record, stackLayer(record, replacement));
    }
  }
};
