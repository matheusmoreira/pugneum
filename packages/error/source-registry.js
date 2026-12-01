'use strict';

const originsKey = Symbol.for('pugneum.generatedSourceOrigins');

function lookup(registry, filename) {
  if (
    typeof filename !== 'string' ||
    filename === '' ||
    registry == null ||
    !Object.hasOwn(registry, filename)
  )
    return undefined;
  const source = registry[filename];
  return typeof source === 'string' ? source : undefined;
}

// Filename lookup includes every own string key. Keep accessors lazy and bound
// to their original registry while giving the owned map writable data entries.
function copyEntries(target, registry) {
  if (registry == null) return target;
  for (const key of Object.getOwnPropertyNames(registry)) {
    const descriptor = Object.getOwnPropertyDescriptor(registry, key);
    const entry = {configurable: true, enumerable: descriptor.enumerable};
    if (Object.hasOwn(descriptor, 'value')) {
      entry.value = descriptor.value;
      entry.writable = true;
    } else {
      entry.get = descriptor.get && (() => descriptor.get.call(registry));
    }
    Object.defineProperty(target, key, entry);
  }
  return target;
}

function merge(...registries) {
  const sources = Object.create(null);
  const origins = Object.create(null);
  for (const registry of registries) {
    copyEntries(sources, registry);
    copyEntries(origins, registry && registry[originsKey]);
  }
  Object.defineProperty(sources, originsKey, {
    configurable: true,
    value: origins,
  });
  return sources;
}

module.exports = {copyEntries, lookup, merge};
