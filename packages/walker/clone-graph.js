'use strict';

const {types} = require('node:util');
const {
  bindReader,
  copySourceIdentities,
} = require('pugneum-error/source-registry');
const nativeErrorStack = require('./native-error-stack');
const sourceRegistry = Symbol.for('pugneum.sourceRegistry');
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  Symbol.toStringTag,
).get;
const viewGetters = (prototype) =>
  Object.fromEntries(
    ['buffer', 'byteOffset', 'byteLength'].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(prototype, key).get,
    ]),
  );
const typedGetters = viewGetters(typedArrayPrototype);
const dataGetters = viewGetters(DataView.prototype);
const getter = (prototype, name, value) =>
  Object.getOwnPropertyDescriptor(prototype, name).get.call(value);

// A copied record can outlive the data edge that made its prototype part
// of the graph. Track only the installed edge on that copy. Replacing it
// must neither claim the new prototype nor keep the old one alive.
// Separate installations can copy the same AST in this realm.
const prototypesKey = Symbol.for('pugneum.walker.installedPrototypes');
if (!Object.hasOwn(globalThis, prototypesKey))
  Object.defineProperty(globalThis, prototypesKey, {value: new WeakMap()});
const installedPrototypes = globalThis[prototypesKey];

function ownsPrototype(value, prototype) {
  return prototype && installedPrototypes.get(value)?.deref() === prototype;
}

// Publication can replace a private prototype on an existing record.
// Keep the installed edge and its ownership in the same transaction.
function installPrototype(record, prototype, rollback) {
  if (rollback && !rollback.has(record)) {
    const previous = Object.getPrototypeOf(record);
    const installed = installedPrototypes.get(record);
    rollback.set(record, () => {
      Object.setPrototypeOf(record, previous);
      if (installed) installedPrototypes.set(record, installed);
      else installedPrototypes.delete(record);
    });
  }
  Object.setPrototypeOf(record, prototype);
  installedPrototypes.set(record, new WeakRef(prototype));
}

function prototypeTracker(has, include) {
  const seenPrototypes = new Set();
  const derivedPrototypes = new Map();
  return function trackPrototypes(value) {
    // A prototype can also be a member elsewhere in this graph, discovered
    // before or after this record. Own any intervening decorator prototypes.
    let prototype = Object.getPrototypeOf(value);
    if (ownsPrototype(value, prototype) && !has(prototype, value))
      include(prototype);
    while (prototype && !seenPrototypes.has(prototype)) {
      seenPrototypes.add(prototype);
      const parent = Object.getPrototypeOf(prototype);
      if (!parent) break;
      if (!derivedPrototypes.has(parent)) derivedPrototypes.set(parent, []);
      derivedPrototypes.get(parent).push(prototype);
      if (has(parent, prototype)) include(prototype);
      prototype = parent;
    }
    for (const derived of derivedPrototypes.get(value) || []) include(derived);
  };
}

// Internal graph copier shared with the loader. Allocate native shells before
// copying any properties, so metadata cycles and view/backing-store aliases
// are preserved without evaluating accessors. The optional property selector
// lets a reload omit dependency attachments that it will reconstruct.
module.exports = function cloneGraph(root, options = {}) {
  const copies = options.copies || new Map();
  const pending = [];
  const omissions = new Map();
  const trackPrototypes = prototypeTracker(
    (value, receiver) =>
      copies.has(value) ||
      options.sharedCopies?.has(value) ||
      options.edgeCopies?.get(receiver)?.has(value),
    allocate,
  );

  // Ordinary properties, native collections and prototype installation
  // can all attach the same owned value a second time.
  function existingCopy(value) {
    const copy = copies.get(value);
    if (copy) options.reused?.(value, copy);
    return copy;
  }

  function allocate(value, parent) {
    if (value === null || typeof value !== 'object') return value;
    // A shared template can select a different provider for this instance.
    // Copy the selected value through the ordinary graph, preserving aliases.
    const selected = options.substitutions?.get(value);
    if (selected) {
      const copy = allocate(selected, parent);
      copies.set(value, copy);
      return copy;
    }
    // A substitution scoped to one incoming edge need not redirect
    // references to the same value elsewhere in the copied graph.
    const replacement = options.edgeCopies?.get(parent)?.get(value);
    if (replacement) return replacement;
    if (options.sharedCopies?.has(value))
      return options.sharedCopies.get(value);
    if (copies.has(value)) return existingCopy(value);
    options.compilationContext?.charge(
      'materializedNodes',
      1,
      options.location,
      options.detail || 'cloning graph records',
    );
    let copy;
    let kind = 'record';
    if (Array.isArray(value)) copy = [];
    else if (types.isDate(value))
      copy = new Date(Date.prototype.getTime.call(value));
    else if (types.isRegExp(value)) {
      const flags = [
        ['hasIndices', 'd'],
        ['global', 'g'],
        ['ignoreCase', 'i'],
        ['multiline', 'm'],
        ['dotAll', 's'],
        ['unicode', 'u'],
        ['unicodeSets', 'v'],
        ['sticky', 'y'],
      ]
        .filter(([name]) => getter(RegExp.prototype, name, value))
        .map(([, flag]) => flag)
        .join('');
      copy = new RegExp(getter(RegExp.prototype, 'source', value), flags);
    } else if (types.isMap(value)) {
      copy = new Map();
      kind = 'map';
    } else if (types.isSet(value)) {
      copy = new Set();
      kind = 'set';
    } else if (types.isAnyArrayBuffer(value)) {
      const shared = types.isSharedArrayBuffer(value);
      const Constructor = shared ? SharedArrayBuffer : ArrayBuffer;
      if (
        getter(Constructor.prototype, shared ? 'growable' : 'resizable', value)
      )
        unsupported();
      const bytes = getter(Constructor.prototype, 'byteLength', value);
      options.compilationContext?.charge(
        'generatedBytes',
        bytes,
        options.location,
        options.detail || 'cloning binary graph data',
      );
      copy = new Constructor(bytes);
      new Uint8Array(copy).set(new Uint8Array(value));
    } else if (ArrayBuffer.isView(value)) {
      const dataView = types.isDataView(value);
      const getters = dataView ? dataGetters : typedGetters;
      const buffer = allocate(getters.buffer.call(value));
      const offset = getters.byteOffset.call(value);
      const bytes = getters.byteLength.call(value);
      if (dataView) copy = new DataView(buffer, offset, bytes);
      else if (Buffer.isBuffer(value))
        copy = Buffer.from(buffer, offset, bytes);
      else {
        const Constructor = globalThis[typedArrayName.call(value)];
        copy = new Constructor(
          buffer,
          offset,
          bytes / Constructor.BYTES_PER_ELEMENT,
        );
      }
    } else if (types.isBoxedPrimitive(value)) {
      const prototype = types.isNumberObject(value)
        ? Number.prototype
        : types.isStringObject(value)
        ? String.prototype
        : types.isBooleanObject(value)
        ? Boolean.prototype
        : types.isBigIntObject(value)
        ? BigInt.prototype
        : Symbol.prototype;
      copy = Object(prototype.valueOf.call(value));
    } else if (types.isNativeError(value)) {
      copy = new Error();
      delete copy.stack;
      kind = 'error';
    } else {
      const prototype = Object.getPrototypeOf(value);
      const tag = propertyDescriptor(value, Symbol.toStringTag)?.value;
      if (
        types.isWeakMap(value) ||
        types.isWeakSet(value) ||
        types.isPromise(value) ||
        isCallSite(value, prototype) ||
        (tag !== undefined &&
          tag !== 'Object' &&
          prototype !== Object.prototype &&
          prototype !== null &&
          !types.isNativeError(value))
      ) {
        unsupported();
      }
      copy = Object.create(prototype);
    }
    Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
    copies.set(value, copy);
    options.copied?.(value, copy);
    pending.push({value, copy, kind});
    return copy;
  }

  function copyRecord({value, copy, kind}) {
    if (kind === 'map') {
      for (const [key, entry] of Map.prototype.entries.call(value))
        Map.prototype.set.call(
          copy,
          allocate(key, value),
          allocate(entry, value),
        );
    } else if (kind === 'set') {
      for (const entry of Set.prototype.values.call(value))
        Set.prototype.add.call(copy, allocate(entry, value));
    }
    const ownDescriptors = selectedProperties(
      value,
      options.materialize?.(value),
      options.select,
    );
    // Preserve the accepted binding before allocation redirects its aliases.
    const binding = ownDescriptors.get(sourceRegistry)?.value;
    let stackDescriptor;
    let lengthDescriptor;
    for (const [key, descriptor] of ownDescriptors) {
      if (descriptor === absent) {
        if (!omissions.has(copy)) omissions.set(copy, new Set());
        omissions.get(copy).add(key);
        continue;
      }
      if (options.property && !options.property(value, key, descriptor)) {
        ownDescriptors.delete(key);
        continue;
      }
      if (Array.isArray(value) && key === 'length') {
        lengthDescriptor = descriptor;
        continue;
      }
      // Source entries can be backed by state keyed to the providing registry.
      // Keep lookup lazy while ordinary metadata retains its accessor receiver.
      if (
        typeof key === 'string' &&
        descriptor.get &&
        options.sourceRegistries?.has(value)
      )
        descriptor.get = bindReader(descriptor.get, value);
      if (
        Object.hasOwn(descriptor, 'value') &&
        !options.reference?.(value, key, descriptor.value)
      )
        descriptor.value = allocate(descriptor.value, value);
      if (key === 'stack') {
        // Reserve its original key order. captureStackTrace temporarily
        // installs its own accessor here even when the source renamed it.
        stackDescriptor = descriptor;
        Object.defineProperty(copy, key, {configurable: true});
      } else Object.defineProperty(copy, key, descriptor);
    }
    if (lengthDescriptor)
      Object.defineProperty(copy, 'length', lengthDescriptor);
    const layer = options.stackLayers?.get(value);
    const stack =
      layer?.descriptor ||
      visibleStack(
        value,
        inherited,
        options.materialize,
        options.select,
        ownDescriptors,
      );
    if (stack) {
      if (kind !== 'error') {
        nativeErrorStack.capture(copy, value);
        if (!stackDescriptor) delete copy.stack;
      }
      const frames = layer ? layer.value : stack.get.call(value);
      stack.set.call(copy, allocate(frames, value));
    }
    if (stackDescriptor) Object.defineProperty(copy, 'stack', stackDescriptor);
    // An identity can depend on the actual map installed on the owned copy.
    copySourceIdentities(
      copy,
      value,
      options.sourceRegistries?.has(value),
      binding,
    );

    trackPrototypes(value);
  }

  const result = allocate(root);
  // Resolve aliases to shells in this graph before copying any edges.
  options.prepareAliases?.(allocate);
  let index = 0;
  let aliases;
  const inherited = new WeakMap();
  do {
    for (; index < pending.length; index++) copyRecord(pending[index]);
    // Allocating a decorator's visible data can introduce more owned records.
    // Finish copying them before installing prototypes and sealing outputs.
    aliases = inheritedAliases(pending, copies, options, inherited, omissions);
    for (const entries of aliases.values())
      for (const {descriptor, replacement} of entries.values())
        if (!replacement) allocate(descriptor.value);
  } while (index < pending.length);
  const decorators = new Map();
  for (const [prototype, entries] of aliases) {
    const decorator = Object.create(prototype);
    for (const [key, {descriptor, replacement}] of entries)
      Object.defineProperty(decorator, key, {
        ...descriptor,
        value: replacement ?? allocate(descriptor.value),
      });
    decorators.set(prototype, decorator);
  }
  for (const {value, copy} of pending) {
    const prototype = Object.getPrototypeOf(value);
    const owned =
      options.edgeCopies?.get(value)?.get(prototype) ??
      options.sharedCopies?.get(prototype) ??
      existingCopy(prototype);
    const next = owned || decorators.get(prototype);
    // An explicit shared copy can keep this very prototype in place.
    if ((next && next !== prototype) || ownsPrototype(value, prototype))
      installPrototype(copy, next || prototype);
  }
  // A copied prototype can restore a field that was gone when a derived
  // record was validated. Wait for the whole chain, including substitutions
  // and intermediate records, before deciding whether a shadow is needed.
  for (const {value, copy} of pending) {
    const locked = !Object.isExtensible(value) && !options.extensible?.(value);
    const keys = omissions.get(copy);
    if (keys) {
      const prototype = Object.getPrototypeOf(copy);
      for (const key of keys) {
        if (!prototype || !(key in prototype)) continue;
        const inherited = propertyDescriptor(prototype, key, omissions);
        if (!inherited?.get && inherited?.value === undefined) continue;
        Object.defineProperty(copy, key, {
          value: undefined,
          enumerable: inherited.enumerable,
          configurable: !locked || !Object.isSealed(value),
          writable: !locked || !Object.isFrozen(value),
        });
      }
    }
    if (locked) Object.preventExtensions(copy);
  }
  return result;
};
module.exports.installPrototype = installPrototype;

function isNumericIndex(key) {
  return (
    typeof key === 'string' && (key === '-0' || String(Number(key)) === key)
  );
}

function selectedProperties(value, materialized, select) {
  // A phase can supply already-read values for the fields it owns, including
  // inherited fields. Other properties keep their original descriptors.
  const indexed = types.isTypedArray(value);
  const keys = Reflect.ownKeys(value);
  const ownDescriptors = new Map();
  const omissions = omittedFields.get(materialized);
  if (materialized) {
    for (const key of materialized.keys())
      if (!Object.hasOwn(value, key)) keys.push(key);
    if (omissions)
      for (const [key, observed] of omissions)
        if (observed === absent && !materialized.has(key)) keys.push(key);
  }
  const length = Array.isArray(value) ? materialized?.get('length') : undefined;
  for (const key of keys) {
    // Selection also runs on prototypes and during alias discovery. Keep
    // descriptor edits and other copy-time work in the property hook.
    // An omitted own slot can still have a captured inherited value. Its
    // enumerability comes from the surviving provider as well.
    const selected = !select || select(value, key);
    if (!selected && !materialized?.has(key)) continue;
    if (length !== undefined && typeof key === 'string') {
      const index = Number(key);
      if (
        index >= length &&
        index < 0xffffffff &&
        Number.isInteger(index) &&
        String(index) === key
      )
        continue;
    }
    // Indexed elements were copied in bulk through the backing store. Own
    // named and symbol metadata still uses the same graph and descriptors.
    if (indexed && isNumericIndex(key)) continue;
    // An effective absence hides inherited references during discovery.
    // An own absence leaves all inherited metadata visible.
    const omission = omissions?.get(key);
    if (
      (omission === absent || omission === absentOwn) &&
      materialized.get(key) === undefined
    ) {
      if (omission === absent) ownDescriptors.set(key, absent);
      continue;
    }
    let descriptor = selected && Object.getOwnPropertyDescriptor(value, key);
    if (Array.isArray(value) && key === 'length') {
      if (length !== undefined) descriptor.value = length;
    } else if (materialized?.has(key)) {
      const prototype = Object.getPrototypeOf(value);
      descriptor = {
        value: materialized.get(key),
        writable: true,
        configurable: true,
        enumerable:
          (descriptor || propertyDescriptor(prototype, key, undefined, select))
            ?.enumerable ?? true,
      };
    }
    ownDescriptors.set(key, descriptor);
  }
  return ownDescriptors;
}

// A prototype can itself be an accepted record or list. Use the same fields
// and bounds as its copy. Every selected key shadows more distant properties,
// even if only data aliases and native stack getters need to be followed.
function* inheritedProperties(value, cache, own, materialize, select) {
  const prototype = Object.getPrototypeOf(value);
  if (!prototype) return;
  let entries = cache.get(prototype);
  if (!entries) {
    entries = new Map();
    const keys = new Set();
    let indexed = false;
    for (let owner = prototype; owner; owner = Object.getPrototypeOf(owner)) {
      const properties = selectedProperties(
        owner,
        materialize?.(owner),
        select,
      );
      for (const [key, descriptor] of properties) {
        if (keys.has(key) || (indexed && isNumericIndex(key))) continue;
        keys.add(key);
        if (
          descriptor.get ||
          (descriptor.value !== null && typeof descriptor.value === 'object')
        )
          entries.set(key, descriptor);
      }
      // Numeric lookup stops at the first typed array, even past its end.
      indexed ||= types.isTypedArray(owner);
    }
    cache.set(prototype, entries);
  }
  // Receivers sharing a prototype can differ in both brand and own fields.
  const indexed = types.isTypedArray(value);
  for (const entry of entries) {
    const [key] = entry;
    if (own ? own.has(key) : Object.hasOwn(value, key)) continue;
    if (indexed && isNumericIndex(key)) continue;
    yield entry;
  }
}

// Fixed receivers can keep their identity while their visible stack is
// redirected. Use the same shadowing rules as a fresh copy.
function visibleStack(
  value,
  inherited,
  materialize,
  select,
  own = selectedProperties(value, materialize?.(value), select),
) {
  return nativeErrorStack.find(
    own,
    inheritedProperties(value, inherited, own, materialize, select),
  );
}
module.exports.visibleStack = visibleStack;
module.exports.stackReferences = nativeErrorStack.references;
module.exports.publishStacks = nativeErrorStack.publish;

function* objectReferences(value, inherited, materialize, select, visitStack) {
  const own = selectedProperties(value, materialize?.(value), select);
  let stack = nativeErrorStack.find(own);
  for (const [, descriptor] of inheritedProperties(
    value,
    inherited,
    own,
    materialize,
    select,
  )) {
    if (descriptor.get) stack ??= nativeErrorStack(descriptor.get);
    else yield descriptor.value;
  }
  if (types.isMap(value))
    for (const [key, item] of Map.prototype.entries.call(value)) {
      yield key;
      yield item;
    }
  else if (types.isSet(value)) yield* Set.prototype.values.call(value);
  else if (ArrayBuffer.isView(value))
    yield (types.isDataView(value) ? dataGetters : typedGetters).buffer.call(
      value,
    );
  for (const descriptor of own.values())
    if (Object.hasOwn(descriptor, 'value')) yield descriptor.value;
  if (stack) {
    if (visitStack) visitStack(value, stack);
    else yield stack.get.call(value);
  }
}
module.exports.objectReferences = objectReferences;

// Scope replacements to one structural subtree. Metadata reached from
// conflicting scopes retains its common copy.
// Propagate a conflict at most once per object, including through cycles.
function scopedAliases(
  scoped,
  records,
  parents,
  registries,
  fields,
  boundary,
  select,
) {
  const pending = [];
  for (const [record, role] of records) {
    if (!boundary(record, role))
      scoped.set(record, scoped.get(parents.get(record)));
    pending.push(record);
  }
  const inherited = new WeakMap();
  const materialize = (value) => materializedFields(value, fields);
  const owned = new Set(records.keys());
  const trackPrototypes = prototypeTracker(
    (value) => owned.has(value) || registries.has(value),
    include,
  );
  function include(value) {
    if (owned.has(value)) return;
    owned.add(value);
    if (scoped.has(value)) pending.push(value);
  }
  function follow(child, plan, data) {
    if (
      !child ||
      typeof child !== 'object' ||
      records.has(child) ||
      registries.has(child)
    )
      return;
    if (data) include(child);
    if (scoped.has(child)) {
      if (!scoped.get(child) || scoped.get(child) === plan) return;
      plan = undefined;
    }
    scoped.set(child, plan);
    pending.push(child);
  }
  while (pending.length) {
    const value = pending.pop();
    const plan = scoped.get(value);
    // Only a prototype that belongs to the copied graph contributes its
    // own data. Keep its scope until a data edge or an owned ancestor
    // establishes that identity, in either discovery order.
    if (owned.has(value)) {
      for (const child of objectReferences(
        value,
        inherited,
        materialize,
        select,
      ))
        follow(child, plan, true);
      trackPrototypes(value);
    }
    follow(Object.getPrototypeOf(value), plan, false);
  }
  return scoped;
}
module.exports.scopedAliases = scopedAliases;

function inheritedAliases(pending, copies, options, inherited, omissions) {
  const {sharedCopies: shared, edgeCopies} = options;
  const candidates = new Map();
  const work = new Set();
  const owned = new Set();
  for (const {value, copy} of pending) {
    const prototype = Object.getPrototypeOf(value);
    const plan = edgeCopies?.get(value);
    // A map replaced only on incoming edges need not have a global copy.
    if (plan) for (const original of plan.keys()) owned.add(original);
    if (copies.has(prototype) || shared?.has(prototype) || plan?.has(prototype))
      continue;
    for (const [key, descriptor] of inheritedProperties(
      copy,
      inherited,
      undefined,
      options.materialize,
      options.select,
    )) {
      if (descriptor.get || omissions.get(copy)?.has(key)) continue;
      if (!candidates.has(prototype)) candidates.set(prototype, new Map());
      const entries = candidates.get(prototype);
      // One decorator serves all receivers of this prototype, but each
      // key is shared only by the receivers that expose that property.
      const replacement = plan?.get(descriptor.value);
      const prior = entries.get(key);
      if (!prior) entries.set(key, {descriptor, replacement});
      else if (prior.replacement !== replacement) prior.replacement = undefined;
      work.add(descriptor.value);
    }
  }
  const parents = new Map();
  for (const value of work) {
    if (owned.has(value) || copies.has(value) || shared?.has(value)) {
      owned.add(value);
      continue;
    }
    for (
      let proto = Object.getPrototypeOf(value);
      proto;
      proto = Object.getPrototypeOf(proto)
    )
      if (owned.has(proto) || copies.has(proto) || shared?.has(proto)) {
        owned.add(value);
        break;
      }
    for (const child of objectReferences(
      value,
      inherited,
      options.materialize,
      options.select,
    )) {
      if (!child || typeof child !== 'object') continue;
      if (!parents.has(child)) parents.set(child, new Set());
      parents.get(child).add(value);
      work.add(child);
    }
  }
  for (const value of owned)
    for (const parent of parents.get(value) || []) owned.add(parent);
  for (const [prototype, entries] of candidates) {
    for (const [key, {descriptor}] of entries)
      if (!owned.has(descriptor.value)) entries.delete(key);
    if (!entries.size) candidates.delete(prototype);
  }
  return candidates;
}

const observedData = new WeakMap();
// In a descriptor map, an effectively absent field still stops lookup.
// This marker exposes neither a getter nor a value to reference discovery.
const absent = Object.freeze(Object.create(null));
const absentOwn = Symbol('absent own field');
const omittedFields = new WeakMap();

// Ownership preflight and its consumers must agree on a provider's first value.
module.exports.readField = function readField(record, key, fields, options) {
  if (!fields)
    return options?.own && !Object.hasOwn(record, key)
      ? undefined
      : record[key];
  let captured = fields.get(record);
  if (captured?.has(key)) return captured.get(key);
  let records = observedData.get(fields);
  let data = records?.get(record);
  if (data?.has(key)) {
    const value = data.get(key);
    return value === absent || value === absentOwn ? undefined : value;
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  let provider = record;
  if (!descriptor) {
    if (options?.own || !(key in record)) provider = null;
    else if (options?.select) {
      // Own fields belong to the submitted schema role. An inherited
      // field may still be masked by a pending deletion on its prototype.
      provider = Object.getPrototypeOf(record);
      while (
        provider &&
        (!options.select(provider, key) || !Object.hasOwn(provider, key))
      )
        provider = Object.getPrototypeOf(provider);
    }
  }
  if (!provider || (descriptor && Object.hasOwn(descriptor, 'value'))) {
    if (!records) observedData.set(fields, (records = new Map()));
    if (!data) records.set(record, (data = new Map()));
    data.set(
      key,
      descriptor ? descriptor.value : options?.own ? absentOwn : absent,
    );
    return descriptor?.value;
  }
  if (!captured) fields.set(record, (captured = new Map()));
  const value =
    provider === record ? record[key] : Reflect.get(provider, key, record);
  captured.set(key, value);
  return value;
};

// A later provider can edit another record's ordinary data properties. Only
// changed fields need materialization, preserving frozen descriptors and the
// in-place filter path when providers left accepted data alone.
module.exports.retainObservedData = function retainObservedData(fields) {
  const records = observedData.get(fields);
  if (!records) return;
  for (const record of records.keys())
    materializedFields(record, fields, false);
};

module.exports.materializedFields = materializedFields;
function materializedFields(record, fields, project = true) {
  let captured = fields.get(record);
  const data = observedData.get(fields)?.get(record);
  let omitted = false;
  if (data)
    for (const [key, value] of data) {
      const missing = value === absent || value === absentOwn;
      omitted ||= missing;
      if (captured?.has(key)) continue;
      const current = Object.getOwnPropertyDescriptor(record, key);
      if (
        missing
          ? !current && (value === absentOwn || !(key in record))
          : current &&
            Object.hasOwn(current, 'value') &&
            Object.is(current.value, value)
      )
        continue;
      if (!captured) fields.set(record, (captured = new Map()));
      captured.set(key, missing ? undefined : value);
    }
  // An unchanged omission only matters if this graph is copied. Keep it
  // outside the map that decides whether syntax can stay in place.
  if (omitted && (project || captured)) {
    captured ??= new Map();
    omittedFields.set(captured, data);
  }
  return captured;
}

function propertyDescriptor(value, key, omissions, select) {
  for (
    let prototype = value;
    prototype !== null;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    // A nearer accepted absence already guarantees an undefined lookup,
    // independent of the order in which copies are finalized.
    if (omissions?.get(prototype)?.has(key)) return;
    if (select && !select(prototype, key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (descriptor) return descriptor;
  }
}

// V8's CallSite has no toStringTag. A genuine frame's native method checks
// the receiver across realms. Read descriptors so user accessors stay lazy.
function isCallSite(value, prototype) {
  for (
    ;
    prototype && prototype !== Object.prototype;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    const method = Object.getOwnPropertyDescriptor(
      prototype,
      'isNative',
    )?.value;
    if (
      typeof method !== 'function' ||
      Function.prototype.toString.call(method) !==
        'function isNative() { [native code] }'
    )
      continue;
    try {
      Reflect.apply(method, value, []);
      return true;
    } catch {
      // An ordinary object can inherit a CallSite method.
      return false;
    }
  }
  return false;
}

function unsupported() {
  const error = new TypeError('Unsupported native value in clone graph');
  error.code = 'UNSUPPORTED_CLONE_VALUE';
  throw error;
}
