'use strict';

const registryKey = Symbol.for('pugneum.sourceRegistry');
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
function copyEntries(
  target,
  registry,
  names,
  fallback = false,
  remapValues = false,
) {
  if (registry == null) return target;
  for (const key of Object.getOwnPropertyNames(registry)) {
    const name = names?.get(key) ?? key;
    if (fallback && Object.hasOwn(target, name)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(registry, key);
    const map = (value) => (remapValues ? names?.get(value) ?? value : value);
    const entry = {configurable: true, enumerable: descriptor.enumerable};
    if (Object.hasOwn(descriptor, 'value')) {
      entry.value = map(descriptor.value);
      entry.writable = true;
    } else {
      entry.get = descriptor.get && (() => map(descriptor.get.call(registry)));
    }
    Object.defineProperty(target, name, entry);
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

// A composed stage owns one registry. A Block carrying a registry starts a
// physical source boundary for every accepted node and ancillary record below it.
function trackCarriers(read = (record) => record[registryKey], fallback) {
  const roots = new WeakMap();
  const owners = new Map();
  const registries = new Set();
  return {
    registries,
    owners,
    add(record, role, parent) {
      // Mixin parameter descriptors have no source-location schema.
      if (role === 'MixinParameter') return;
      let own;
      if (role === 'Block') {
        if (!roots.has(record))
          roots.set(record, registryKey in record ? read(record) : undefined);
        own = roots.get(record);
        if (own) registries.add(own);
      }
      const effective = own || owners.get(parent) || fallback;
      owners.set(record, effective);
    },
    // Preflight can reject a child before recording its role. Use the
    // occurrence actually being validated, including its physical ancestors.
    atFailure(frame) {
      for (; frame; frame = frame.parent) {
        const own = roots.get(frame.node);
        if (own) return own;
      }
    },
  };
}

// A filename observed outside its generating registry is authored, even when
// the caller supplies its text through the scalar entry source.
function reserveFilename(authored, filename, registry) {
  const origins = registry && registry[originsKey];
  if (filename && (!origins || !Object.hasOwn(origins, filename)))
    authored.add(filename);
}

// Only data entries can prove equal without invoking a source provider.
function sameDataEntry(left, right, key) {
  const a = Object.getOwnPropertyDescriptor(left, key);
  const b = Object.getOwnPropertyDescriptor(right, key);
  return (
    a &&
    b &&
    Object.hasOwn(a, 'value') &&
    Object.hasOwn(b, 'value') &&
    a.value === b.value
  );
}

function compose(registries, overlay, authoredNames) {
  const sources = merge();
  const registryCopies = new Map([
    [sources, sources],
    [sources[originsKey], sources[originsKey]],
  ]);
  const carrierNames = new Map();
  const generated = new Map();
  const overlayOrigins = overlay && overlay[originsKey];
  const authored = new Set(authoredNames);
  const reserved = new Set(authored);
  for (const registry of registries) {
    const origins = registry[originsKey];
    for (const key of Object.getOwnPropertyNames(registry)) {
      reserved.add(key);
      if (!origins || !Object.hasOwn(origins, key)) authored.add(key);
    }
  }
  for (const registry of registries) {
    const origins = registry[originsKey];
    const names = new Map();
    for (const key of Object.getOwnPropertyNames(origins || {})) {
      if (!Object.hasOwn(registry, key)) continue;
      let group = generated.get(key);
      if (!group) generated.set(key, (group = {first: undefined, next: 2}));
      const first = group.first;
      let name;
      if (
        first &&
        sameDataEntry(first.registry, registry, key) &&
        sameDataEntry(first.origins, origins, key)
      )
        name = first.name;
      else if (
        !authored.has(key) &&
        (!first ||
          (overlay &&
            Object.hasOwn(overlay, key) &&
            (!registries.has(overlay) ||
              !overlayOrigins ||
              !Object.hasOwn(overlayOrigins, key))))
      )
        name = key;
      else {
        do {
          name = key + ' [fragment ' + group.next++ + ']';
        } while (reserved.has(name));
        reserved.add(name);
      }
      if (!first) group.first = {registry, origins, name};
      if (name !== key) names.set(key, name);
    }
    if (names.size) carrierNames.set(registry, names);
    copyEntries(sources, registry, names, true);
    copyEntries(sources[originsKey], origins, names, true, true);
    registryCopies.set(registry, sources);
    if (origins) registryCopies.set(origins, sources[originsKey]);
  }
  if (overlay) {
    const names = carrierNames.get(overlay);
    copyEntries(sources, overlay, names);
    copyEntries(sources[originsKey], overlay[originsKey], names, false, true);
    registryCopies.set(overlay, sources);
    if (overlay[originsKey])
      registryCopies.set(overlay[originsKey], sources[originsKey]);
  }
  return {sources, registryCopies, carrierNames};
}

module.exports = {
  compose,
  copyEntries,
  lookup,
  merge,
  reserveFilename,
  trackCarriers,
};
