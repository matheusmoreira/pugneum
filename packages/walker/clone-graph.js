'use strict';

const {types} = require('node:util');
const nativeErrorStack = require('./native-error-stack');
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

// Internal graph copier shared with the loader. Allocate native shells before
// copying any properties, so metadata cycles and view/backing-store aliases
// are preserved without evaluating accessors. The optional property selector
// lets a reload omit dependency attachments that it will reconstruct.
module.exports = function cloneGraph(root, options = {}) {
  const copies = options.copies || new Map();
  const pending = [];
  const seenPrototypes = new Set();
  const derivedPrototypes = new Map();

  function allocate(value) {
    if (value === null || typeof value !== 'object') return value;
    if (options.sharedCopies?.has(value))
      return options.sharedCopies.get(value);
    if (copies.has(value)) return copies.get(value);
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
      kind = dataView ? 'record' : 'indexed';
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

  const result = allocate(root);
  for (let index = 0; index < pending.length; index++) {
    const {value, copy, kind} = pending[index];
    if (kind === 'map') {
      for (const [key, entry] of Map.prototype.entries.call(value))
        Map.prototype.set.call(copy, allocate(key), allocate(entry));
    } else if (kind === 'set') {
      for (const entry of Set.prototype.values.call(value))
        Set.prototype.add.call(copy, allocate(entry));
    }
    // A phase can supply already-read values for the fields it owns, including
    // inherited fields. Other properties keep their original descriptors.
    const materialized = options.materialize?.(value);
    const keys = Reflect.ownKeys(value);
    const ownDescriptors = new Map();
    let stackDescriptor;
    let lengthDescriptor;
    if (materialized) {
      for (const key of materialized.keys())
        if (!Object.hasOwn(value, key)) keys.push(key);
    }
    const length = Array.isArray(value)
      ? materialized?.get('length')
      : undefined;
    for (const key of keys) {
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
      if (
        kind === 'indexed' &&
        typeof key === 'string' &&
        /^(0|[1-9]\d*)$/.test(key)
      )
        continue;
      let descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (Array.isArray(value) && key === 'length') {
        lengthDescriptor = descriptor;
        if (length !== undefined) lengthDescriptor.value = length;
        continue;
      }
      if (materialized?.has(key)) {
        const prototype = Object.getPrototypeOf(value);
        if (
          materialized.get(key) === undefined &&
          omittedFields.get(materialized)?.has(key) &&
          (!prototype || !(key in prototype))
        )
          continue;
        descriptor = {
          value: materialized.get(key),
          writable: true,
          configurable: true,
          enumerable:
            (
              descriptor ||
              propertyDescriptor(Object.getPrototypeOf(value), key)
            )?.enumerable ?? true,
        };
      }
      if (options.property && !options.property(value, key, descriptor))
        continue;
      // Source entries can be backed by state keyed to the providing registry.
      // Keep lookup lazy while ordinary metadata retains its accessor receiver.
      if (
        typeof key === 'string' &&
        descriptor.get &&
        options.sourceRegistries?.has(value)
      )
        descriptor.get = Function.prototype.bind.call(descriptor.get, value);
      if (
        Object.hasOwn(descriptor, 'value') &&
        !options.reference?.(value, key)
      )
        descriptor.value = allocate(descriptor.value);
      ownDescriptors.set(key, descriptor);
      if (key === 'stack') {
        // Reserve its original key order. captureStackTrace temporarily
        // installs its own accessor here even when the source renamed it.
        stackDescriptor = descriptor;
        Object.defineProperty(copy, key, {configurable: true});
      } else Object.defineProperty(copy, key, descriptor);
    }
    if (lengthDescriptor)
      Object.defineProperty(copy, 'length', lengthDescriptor);
    const stack = nativeErrorStack.find(value, ownDescriptors);
    if (stack) {
      if (kind !== 'error') {
        Error.captureStackTrace(copy);
        if (!stackDescriptor) delete copy.stack;
      }
      stack.set.call(copy, allocate(stack.get.call(value)));
    }
    if (stackDescriptor) Object.defineProperty(copy, 'stack', stackDescriptor);

    // A prototype can also be a member elsewhere in this graph, discovered
    // before or after this record. Own any intervening decorator prototypes.
    let prototype = Object.getPrototypeOf(value);
    while (prototype && !seenPrototypes.has(prototype)) {
      seenPrototypes.add(prototype);
      const parent = Object.getPrototypeOf(prototype);
      if (!parent) break;
      if (!derivedPrototypes.has(parent)) derivedPrototypes.set(parent, []);
      derivedPrototypes.get(parent).push(prototype);
      if (copies.has(parent) || options.sharedCopies?.has(parent))
        allocate(prototype);
      prototype = parent;
    }
    for (const derived of derivedPrototypes.get(value) || []) allocate(derived);
  }
  for (const {value, copy} of pending) {
    const prototype = Object.getPrototypeOf(value);
    const owned = options.sharedCopies?.get(prototype) ?? copies.get(prototype);
    if (owned && owned !== prototype) Object.setPrototypeOf(copy, owned);
    if (!Object.isExtensible(value) && !options.extensible?.(value))
      Object.preventExtensions(copy);
  }
  return result;
};

const observedData = new WeakMap();
const absent = Symbol('absent schema field');
const omittedFields = new WeakMap();

// Ownership preflight and its consumers must agree on a provider's first value.
module.exports.readField = function readField(record, key, fields) {
  if (!fields) return record[key];
  let captured = fields.get(record);
  if (captured?.has(key)) return captured.get(key);
  let records = observedData.get(fields);
  let data = records?.get(record);
  if (data?.has(key)) {
    const value = data.get(key);
    return value === absent ? undefined : value;
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor ? Object.hasOwn(descriptor, 'value') : !(key in record)) {
    if (!records) observedData.set(fields, (records = new Map()));
    if (!data) records.set(record, (data = new Map()));
    data.set(key, descriptor ? descriptor.value : absent);
    return descriptor?.value;
  }
  if (!captured) fields.set(record, (captured = new Map()));
  const value = record[key];
  captured.set(key, value);
  return value;
};

// A later provider can edit another record's ordinary data properties. Only
// changed fields need materialization, preserving frozen descriptors and the
// in-place filter path when providers left accepted data alone.
module.exports.retainObservedData = function retainObservedData(fields) {
  const records = observedData.get(fields);
  if (!records) return;
  for (const record of records.keys()) materializedFields(record, fields);
};

module.exports.materializedFields = materializedFields;
function materializedFields(record, fields) {
  let captured = fields.get(record);
  const data = observedData.get(fields)?.get(record);
  if (data)
    for (const [key, value] of data) {
      if (captured?.has(key)) continue;
      const current = Object.getOwnPropertyDescriptor(record, key);
      if (
        value === absent
          ? !(key in record)
          : current &&
            Object.hasOwn(current, 'value') &&
            Object.is(current.value, value)
      )
        continue;
      if (!captured) fields.set(record, (captured = new Map()));
      if (value === absent) {
        if (!omittedFields.has(captured))
          omittedFields.set(captured, new Set());
        omittedFields.get(captured).add(key);
        captured.set(key, undefined);
      } else captured.set(key, value);
    }
  return captured;
}

function propertyDescriptor(value, key) {
  for (
    let prototype = value;
    prototype !== null;
    prototype = Object.getPrototypeOf(prototype)
  ) {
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
