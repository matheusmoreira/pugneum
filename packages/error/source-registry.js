'use strict';

const registryKey = Symbol.for('pugneum.sourceRegistry');
const scalarBody = Symbol.for('pugneum.scalarBody');
const filterInput = Symbol.for('pugneum.filterInputFilename');
const generatedOutput = Symbol.for('pugneum.generatedOutput');
const originsKey = Symbol.for('pugneum.generatedSourceOrigins');
const allocationsKey = Symbol.for('pugneum.generatedSourceAllocations');
const physicalNamesKey = Symbol.for('pugneum.physicalSourceNames');
// An AST can cross several installations of the same packages. Share reader
// identity within the realm without inspecting any caller-supplied function.
const readersKey = Symbol.for('pugneum.sourceRegistry.copiedReaders');
if (!Object.hasOwn(globalThis, readersKey))
  Object.defineProperty(globalThis, readersKey, {value: new WeakMap()});
const copiedReaders = globalThis[readersKey];

// Independently installed loaders can publish into the same caller registry.
// Their attachment readers and rollback records must share writer authority.
const lazySourceRevisionsKey = Symbol.for('pugneum.loader.lazySourceRevisions');
if (!Object.hasOwn(globalThis, lazySourceRevisionsKey))
  Object.defineProperty(globalThis, lazySourceRevisionsKey, {
    value: new WeakMap(),
  });
const lazySourceRevisions = globalThis[lazySourceRevisionsKey];

// A nested loader, including one from another installation, can replace a
// descriptor in place. Check individual registries only after a publication.
const revisionsKey = Symbol.for('pugneum.sourceRegistry.revisions');
if (!Object.hasOwn(globalThis, revisionsKey))
  Object.defineProperty(globalThis, revisionsKey, {
    value: {current: 0, byRegistry: new WeakMap()},
  });
const revisions = globalThis[revisionsKey];
const publications = (revisions.physical ??= new WeakMap());
const scalarInputs = (revisions.scalarInputs ??= new WeakMap());
const implicitInputs = (revisions.implicitInputs ??= new WeakMap());
const scalarLocations = (revisions.scalarLocations ??= new WeakMap());
const generatedEntries = (revisions.generatedEntries ??= new WeakMap());
const generatedNames = (revisions.generatedNames ??= new WeakMap());
const generatedLocations = (revisions.generatedLocations ??= new WeakMap());
const physicalLocations = (revisions.physicalLocations ??= new WeakMap());
const terminalOrigins = (revisions.terminalOrigins ??= new WeakMap());
const registryCopiesByFamily = (revisions.syntaxCopies ??= new WeakMap());
const publishedAliases = new WeakMap();

// An ownership copy can outlive the filtering call that made it. A token
// relates the copies without retaining either graph or publishing a map.
// Index each publisher and reference under this stable identity from the
// start. Its first ownership copy can be created by a later callback.
function registryFamily(registry) {
  if (!registryCopiesByFamily.has(registry))
    registryCopiesByFamily.set(registry, {});
  return registryCopiesByFamily.get(registry);
}

function assignFamily(copy, family) {
  family.copied = true;
  registryCopiesByFamily.set(copy, family);
}

// A composition can retain registrations from several independent maps.
// Index it under each contributing family so that a later physical refresh
// can reveal a match. These are candidates only. A cross-family match
// requires at least one surviving registration and exact live equivalence.
function sourceFamilies(family) {
  return family.contributors || [family];
}

function familyIndex() {
  const index = new Map();
  return {
    add(family, member) {
      for (const group of sourceFamilies(family)) {
        if (!index.has(group)) index.set(group, new Set());
        index.get(group).add(member);
      }
    },
    delete(family, member) {
      for (const group of sourceFamilies(family)) {
        const members = index.get(group);
        if (members?.delete(member) && !members.size) index.delete(group);
      }
    },
    get(family) {
      if (!family?.contributors) return index.get(family);
      let members;
      for (const group of family.contributors)
        for (const member of index.get(group) || [])
          (members ??= new Set()).add(member);
      return members;
    },
  };
}

// An assembled fragment can introduce a real filename already used by
// generated output. A resolved terminal origin with that spelling must
// stay literal when the generated key moves. An edit revokes the match.
function rememberTerminal(origins, name, origin) {
  if (typeof origin !== 'string') {
    terminalOrigins.get(origins)?.delete(name);
    return;
  }
  let entries = terminalOrigins.get(origins);
  if (!entries) terminalOrigins.set(origins, (entries = new Map()));
  entries.set(name, origin);
}

function isTerminal(origins, name, value) {
  return (
    typeof value === 'string' &&
    terminalOrigins.get(origins)?.get(name) === value
  );
}

// A generated entry may lose its text after the first copy. Keep a token
// for the registration, independent of subsequent source and origin edits.
// Registries supplied without a registration share their initial keys only
// with verified graph copies. New registrations always get fresh tokens.
function generatedEntry(registry, key) {
  const token = generatedEntries.get(registry)?.get(key);
  if (token) return token;
  const initial = (registryFamily(registry).entries ??= new Map());
  if (!initial.has(key)) initial.set(key, Symbol());
  return initial.get(key);
}

function rememberEntry(registry, key, token) {
  let entries = generatedEntries.get(registry);
  if (!entries) generatedEntries.set(registry, (entries = new Map()));
  entries.set(key, token);
  generatedNames.delete(registry);
}

// A returning filter output needs the actual registration, even after
// allocation renamed it. A matching spelling alone cannot establish one.
function generatedToken(registry, filename, readOrigins) {
  const token = generatedEntries.get(registry)?.get(filename);
  if (token && isGeneratedFilename(registry, filename, readOrigins))
    return token;
}

// The first publisher still owns the map. A display entry can nevertheless
// serve multiple registrations whose source and origin coalesced.
function registrationsOf(record, primary) {
  return record?.registrations.has(primary)
    ? record.registrations.keys()
    : [primary];
}

function hasGeneratedToken(registry, filename, token, readOrigins) {
  const primary = generatedToken(registry, filename, readOrigins);
  if (!primary) return false;
  if (primary === token) return true;
  const tokens = allocationRecords(registry)?.get(filename)?.registrations;
  return !!tokens?.has(primary) && tokens.has(token);
}

function registrationNames(registry, token) {
  const entries = generatedEntries.get(registry);
  if (!entries) return [];
  let names = generatedNames.get(registry);
  if (!names) {
    generatedNames.set(registry, (names = new Map()));
    const records = allocationRecords(registry);
    for (const [name, primary] of entries) {
      for (const registration of registrationsOf(records?.get(name), primary)) {
        if (!names.has(registration)) names.set(registration, []);
        names.get(registration).push(name);
      }
    }
  }
  return names.get(token) || [];
}

function retainedAllocation(record, origin, identify) {
  return record &&
    Object.hasOwn(record, 'retained') &&
    identify(record, 'retained') === origin
    ? record
    : undefined;
}

// A private binding and its parent can each have a different allocation
// for the same output. Compare live descriptors, including the original
// origin when it was projected, without evaluating either provider.
function registrationOrigin(registry, name, identify, readOrigins) {
  const origin = identify(readOrigins(registry), name);
  const prior = retainedAllocation(
    allocationRecords(registry)?.get(name),
    origin,
    identify,
  );
  return prior ? identify(prior, 'original') : origin;
}

// A whole-map alias may identify the primary publisher of a shared name.
// A declaration under one contributor must agree with that occurrence.
function separateDeclaration(
  binding,
  carrier,
  parent,
  key,
  identify,
  readOrigins,
) {
  if (
    !binding ||
    (carrier && (carrier !== parent.registry || carrier === binding))
  )
    return false;
  // A sibling can occupy the name of a declaration that moved outside
  // its generating Block. Only an enclosing registration proves a match.
  const {registry, enclosing} = parent;
  if (!enclosing)
    return !carrier && isGeneratedFilename(registry, key, readOrigins);
  if (!hasGeneratedToken(registry, key, enclosing, readOrigins)) return true;
  const source = identify(registry, key);
  const origin = registrationOrigin(registry, key, identify, readOrigins);
  let matched = false;
  for (const name of registrationNames(binding, enclosing)) {
    if (
      identify(binding, name) !== source ||
      !isGeneratedFilename(binding, name, readOrigins) ||
      registrationOrigin(binding, name, identify, readOrigins) !== origin
    )
      continue;
    // Two live names for the same registration leave the owner ambiguous.
    if (name !== key) return true;
    matched = true;
  }
  return !matched;
}

// Retain the registration, never the registry, on records returned by
// the parser. These records can outlive a transparent generated Block or
// become the root of a new filter pass. Ownership copies preserve this
// identity without making the node a publisher.
function rememberGeneratedLocation(record, token, filename) {
  generatedLocations.set(record, {coordinate: token, filename});
}

// A coordinate can move to a differently allocated copy of the same
// document. Only follow a name assigned by the compiler. An explicit
// filename edit on this record still selects the caller's new source.
function projectLocation(record, filename, registry, remember) {
  const location = generatedLocations.get(record);
  if (!location) return;
  // Once different documents are combined, an old registration can
  // still be present elsewhere in the same map. Keep the source actually
  // selected for this occurrence, including an unregistered address.
  const selected = generatedToken(registry, filename, originsOf);
  const current = location.coordinate;
  const token =
    current &&
    selected &&
    !hasGeneratedToken(registry, filename, current, originsOf)
      ? selected
      : current;
  const assigned = selected ? filename : undefined;
  if (location.filename === assigned && token === current) return;
  remember?.(location);
  location.filename = assigned;
  location.coordinate = token;
}

function localFilename(path, filename) {
  return path?.from !== undefined && path.from === filename
    ? path.local
    : filename;
}

function localCoordinates(path, coordinates) {
  if (!path?.local) return coordinates;
  return {
    line: coordinates.line,
    column: coordinates.column,
    filename: localFilename(path, coordinates.filename),
  };
}

// Rewriting a Filter can replace the coordinate inherited at parse time.
function coordinateToken(record, role) {
  if (role === 'Block') {
    const output = Object.getOwnPropertyDescriptor(record, generatedOutput);
    if (output?.value) return output.value;
  }
  return generatedLocations.get(record)?.coordinate;
}

// A file is authoritative only at its original spelling. A later rewrite
// can give the same object a new generated coordinate.
function rememberPhysicalLocation(record, filename) {
  if (!physicalLocations.has(record)) physicalLocations.set(record, filename);
}

// Transfer the location of a lowered record without its publishing role.
function inheritGeneratedLocation(origin, node, role) {
  if (physicalLocations.has(origin))
    rememberPhysicalLocation(node, physicalLocations.get(origin));
  const token = coordinateToken(origin, role);
  if (token)
    rememberGeneratedLocation(
      node,
      token,
      Object.getOwnPropertyDescriptor(node, 'filename')?.value ??
        generatedLocations.get(origin)?.filename,
    );
}

// A compiler-selected map can belong to a Block or identify a declaration
// waiting for its own publisher. Replacing the map or rewriting the
// occurrence ends the association.
function bindGeneratedSource(block, registry, remember) {
  const token = Object.getOwnPropertyDescriptor(block, generatedOutput)?.value;
  let location = generatedLocations.get(block);
  if (!location) generatedLocations.set(block, (location = {}));
  remember?.(location);
  location.token = token;
  if (token)
    location.filename = Object.getOwnPropertyDescriptor(
      block,
      'filename',
    )?.value;
  location.binding = new WeakSet([registry]);
}

function isGeneratedBinding(block, registry) {
  const location = generatedLocations.get(block);
  return (
    location?.binding?.has(registry) &&
    location.token ===
      Object.getOwnPropertyDescriptor(block, generatedOutput)?.value
  );
}

function copySourceIdentities(copy, original, isRegistry, binding) {
  copyScalarInputs(copy, original);
  if (physicalLocations.has(original))
    rememberPhysicalLocation(copy, physicalLocations.get(original));
  const implicit = implicitInputs.get(original);
  if (implicit && !Object.getOwnPropertyDescriptor(copy, registryKey)?.value)
    implicitInputs.set(copy, new Set(implicit));
  const location = scalarLocations.get(original);
  if (location) scalarLocations.set(copy, {...location});
  const generated = generatedEntries.get(original);
  if (generated) generatedEntries.set(copy, new Map(generated));
  if (generatedLocations.has(original)) {
    const copied = {...generatedLocations.get(original)};
    if (copied.binding) {
      // Check the map accepted by preflight. A later getter can replace
      // it on the input, and ownership can substitute a different map on
      // the copy. Only the latter inherits the accepted restriction.
      const after = Object.getOwnPropertyDescriptor(copy, registryKey)?.value;
      if (after && isGeneratedBinding(original, binding))
        copied.binding = new WeakSet([after]);
      else delete copied.binding;
    }
    generatedLocations.set(copy, copied);
  }
  // The validator identifies actual registry copies even before any reader
  // has observed them. Later graph-only copies can preserve that ancestry.
  if (isRegistry || registryCopiesByFamily.get(original)?.copied)
    assignFamily(copy, registryFamily(original));
  const entries = terminalOrigins.get(original);
  if (entries) terminalOrigins.set(copy, new Map(entries));
}

function markChanged(registry) {
  revisions.byRegistry.set(registry, ++revisions.current);
  // Editing either side can invalidate a match or make a different copy
  // eligible. Track this on the shared token without retaining the copies.
  const family = registryCopiesByFamily.get(registry);
  if (family?.copied) {
    revisions.lastFamilyChange = revisions.current;
    for (const contributor of sourceFamilies(family))
      contributor.revision = revisions.current;
  }
}

// Both source composition and AST graph copies keep a reader bound to the
// original registry. A subsequent copy can reuse that same bound function.
function bindReader(getter, receiver, project) {
  const previous = copiedReaders.get(getter);
  if (previous && !project) return getter;
  const projection = project?.(previous?.projection);
  if (previous) ({getter, receiver} = previous);
  const bound = () => {
    const value = Reflect.apply(getter, receiver, []);
    return projection?.names.get(value) ?? value;
  };
  copiedReaders.set(bound, {getter, receiver, projection});
  return bound;
}

// Compose exact filename substitutions in their application order. The key
// identifies equivalent maps even when independent copies inserted keys in a
// different order. All readers with the same preceding map share the result.
function projectOrigins(names) {
  const projections = new Map();
  return (previous) => {
    if (!projections.has(previous)) {
      const composed = new Map(names);
      for (const [from, to] of previous?.names || []) {
        const value = names.get(to) ?? to;
        if (from === value) composed.delete(from);
        else composed.set(from, value);
      }
      const sorted = [...composed].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      projections.set(
        previous,
        composed.size
          ? {names: composed, key: JSON.stringify(sorted)}
          : undefined,
      );
    }
    return projections.get(previous);
  };
}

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

function originsOf(registry) {
  return registry && Object.hasOwn(registry, originsKey)
    ? registry[originsKey]
    : undefined;
}

function sourceOrigin(registry, filename) {
  if (hasPhysicalSource(registry, filename)) return filename;
  const origins = typeof filename === 'string' && originsOf(registry);
  return origins && Object.hasOwn(origins, filename)
    ? origins[filename]
    : filename;
}

function physicalNames(registry) {
  return (
    registry &&
    Object.getOwnPropertyDescriptor(registry, physicalNamesKey)?.value
  );
}

function hasPhysicalSource(registry, filename) {
  return physicalNames(registry)?.has(filename) || false;
}

function preparePhysicalSources(registry) {
  let names = physicalNames(registry);
  if (!names) {
    names = new Set();
    Object.defineProperty(registry, physicalNamesKey, {
      configurable: true,
      value: names,
    });
  }
  return names;
}

function retainPhysicalSources(target, registry) {
  const names = physicalNames(registry);
  if (!names?.size) return;
  const retained = preparePhysicalSources(target);
  for (const name of names) retained.add(name);
}

// Loading a physical file supersedes any former generated origin at that name.
// Record this without reading an origin-table provider. Copies materialize the
// exclusion; direct lookups can avoid the provider entirely for that filename.
// The table itself may also belong to another registry, so leave it unchanged.
function markPhysicalSource(registry, filename) {
  const previous = Object.getOwnPropertyDescriptor(registry, physicalNamesKey);
  const names = preparePhysicalSources(registry);
  const had = names.has(filename);
  names.add(filename);
  markChanged(registry);
  const last = publications.get(registry);
  const current = revisions.current;
  publications.set(registry, current);
  return () => {
    if (physicalNames(registry) !== names) return;
    markChanged(registry);
    if (publications.get(registry) === current)
      publications.set(registry, last);
    if (!had) names.delete(filename);
    if (!previous && !names.size)
      Reflect.deleteProperty(registry, physicalNamesKey);
  };
}

// Filename lookup includes every own string key. Keep accessors lazy and bound
// to their original registry while giving the owned map writable data entries.
function copyEntries(
  target,
  registry,
  names,
  fallback = false,
  remapValues = false,
  excluded,
) {
  if (registry == null) return target;
  copyScalarInputs(target, registry, names);
  const project =
    remapValues && names?.size ? projectOrigins(names) : undefined;
  for (const key of Object.getOwnPropertyNames(registry)) {
    if (excluded?.has(key)) continue;
    const name = names?.get(key) ?? key;
    // A preceding physical source can deliberately have no text. Keep
    // that decision just as we keep an earlier explicit empty string.
    if (
      fallback &&
      (Object.hasOwn(target, name) || hasPhysicalSource(target, name))
    )
      continue;
    const descriptor = Object.getOwnPropertyDescriptor(registry, key);
    const entry = {configurable: true, enumerable: descriptor.enumerable};
    if (Object.hasOwn(descriptor, 'value')) {
      const terminal = isTerminal(registry, key, descriptor.value);
      entry.value =
        remapValues && !terminal
          ? names?.get(descriptor.value) ?? descriptor.value
          : descriptor.value;
      rememberTerminal(target, name, terminal ? descriptor.value : undefined);
      entry.writable = true;
    } else {
      rememberTerminal(target, name);
      entry.get =
        descriptor.get && bindReader(descriptor.get, registry, project);
    }
    Object.defineProperty(target, name, entry);
  }
  return target;
}

function overlaySources(target, registry, names) {
  copyEntries(target, registry, names);
  retainPhysicalSources(target, registry);
  // A loader can deliberately clear an older frame when the original bytes
  // have no text view. Keep the absence distinct from an explicit empty string.
  for (const key of physicalNames(registry) || [])
    if (!Object.hasOwn(registry, key)) Reflect.deleteProperty(target, key);
}

function merge(...registries) {
  return copyRegistry(registries);
}

function copyRegistry(registries, readOrigins = originsOf) {
  const sources = Object.create(null);
  const origins = Object.create(null);
  const allocations = new Map();
  const publishers = new Map();
  for (const registry of registries) {
    overlaySources(sources, registry);
    const incoming = readOrigins(registry);
    const excluded = physicalNames(registry);
    copyEntries(origins, incoming, undefined, false, false, excluded);
    mergeAllocations(sources, allocations, registry, incoming, publishers);
  }
  Object.defineProperty(sources, originsKey, {
    configurable: true,
    value: origins,
  });
  finishRegistry(sources, allocations, publishers, registries);
  return sources;
}

function allocationRecords(registry) {
  return (
    registry && Object.getOwnPropertyDescriptor(registry, allocationsKey)?.value
  );
}

// A filter's output coordinates can replace the last visible occurrence
// of its input filename. Keep that authored claim on the rewritten Block.
// A call inside a generated fragment uses that fragment's own allocation.
function rememberFilterInput(
  record,
  filename,
  registry,
  readOrigins = originsOf,
) {
  if (filename && !isGeneratedFilename(registry, filename, readOrigins))
    Object.defineProperty(record, filterInput, {
      configurable: true,
      value: filename,
    });
}

// An input whose provider was consumed by an identity filter is no
// longer part of the surrounding carrier. Reserve its spelling there like
// an authored name, even if the receiving tree uses it for generated text.
const independentInput = Object.freeze(Object.create(null));

// Recursion follows the template's identity. Usage follows its declaration
// in a particular source, including when that declaration is still waiting.
function declarationUse(identity, carrier) {
  if (!carrier) return identity;
  const uses = (identity.uses ??= new WeakMap());
  if (!uses.has(carrier)) uses.set(carrier, {});
  return uses.get(carrier);
}

// Authored inputs can share a publisher across copies without claiming
// any particular generated registration. Keep this proof off string keys.
const authoredInputs = Symbol.for('pugneum.authoredInputs');

// Include and extends both combine owned documents. Forward the contributing
// root's inputs to the surviving root before it publishes or joins another.
function inheritAuthoredInputs(root, contributor) {
  const tokens = implicitInputs.get(contributor);
  if (!tokens) return;
  let inherited = implicitInputs.get(root);
  if (!inherited) implicitInputs.set(root, (inherited = new Set()));
  for (const token of tokens) inherited.add(token);
}

function retainAuthoredInputs(root, registry) {
  const tokens = implicitInputs.get(root);
  if (!tokens) return;
  const retained = inputTokens(registry, authoredInputs);
  for (const token of tokens) retained.add(token);
}

// The document owns its authored identities until its first successful
// publication. A caller can reuse the same options map after a failed pass.
function publishAuthoredInput(root, registry) {
  retainAuthoredInputs(root, registry);
  implicitInputs.delete(root);
}

// A Text node may move without its generating Block. Match its input
// to its provider because another tree can use the same synthetic name.
// Tokens survive graph copies without holding the original registry alive.
function inputTokens(registry, filename) {
  let entries = scalarInputs.get(registry);
  if (!entries) scalarInputs.set(registry, (entries = new Map()));
  if (!entries.has(filename)) entries.set(filename, new Set());
  return entries.get(filename);
}

function copyScalarInputs(target, registry, names) {
  const entries = scalarInputs.get(registry);
  if (!entries) return;
  // The later coordinate pass receives the original carrier's rename map.
  if (names?.size) scalarInputs.set(names, entries);
  for (const [key, tokens] of entries) {
    const copied = inputTokens(target, names?.get(key) ?? key);
    // Identical providers may have been coalesced into one output entry.
    for (const token of tokens) copied.add(token);
  }
}

// A physical file can displace a generated source with the same name.
function forgetScalarInput(registry, filename) {
  scalarInputs.get(registry)?.delete(filename);
  generatedEntries.get(registry)?.delete(filename);
  generatedNames.delete(registry);
}

function scalarBodyCarrier(saved, carrier) {
  return saved.inputToken &&
    scalarInputs.get(carrier)?.get(saved.filename)?.has(saved.inputToken)
    ? carrier
    : independentInput;
}

// Copies of a Text node can share the same immutable body and acquire
// different local names. Rewriting the node replaces its body identity.
function localScalarBody(node) {
  const saved = Object.getOwnPropertyDescriptor(node, scalarBody)?.value;
  const location = saved && scalarLocations.get(node);
  return location?.identity && location.identity === saved.identity
    ? {...saved, filename: location.filename}
    : saved;
}

// A later pass can edit the visible result without changing the private
// snapshot. Check the value accepted by this consumer or its validator.
function savedScalarBody(node, html) {
  const saved = localScalarBody(node);
  if (saved && saved.html === html) return saved;
}

function filterInputLocation(node, role, carrier, read, fields) {
  if (role === 'Block' || role === 'Mixin') {
    const filename = Object.getOwnPropertyDescriptor(node, filterInput)?.value;
    if (filename) return {filename, carrier: independentInput};
  } else if (role === 'Text' && Object.hasOwn(node, scalarBody)) {
    const saved = savedScalarBody(node, read(node, 'val', fields));
    if (saved?.filename)
      return {
        filename: saved.filename,
        carrier: scalarBodyCarrier(saved, carrier),
      };
  }
}

// Keep the verified key current even while an edit suppresses the body.
// In-place filtering can roll back this location without writing through
// a locked annotation. A later restoration then uses the committed name.
function remapScalarBody(node, names, remember) {
  const saved = localScalarBody(node);
  if (!saved?.inputToken || scalarBodyCarrier(saved, names) !== names) return;
  const filename = names.get(saved.filename);
  if (filename === undefined) return;
  let location = scalarLocations.get(node);
  if (!location) scalarLocations.set(node, (location = {}));
  remember?.(location);
  location.identity = saved.identity;
  location.filename = filename;
}

// The entry follows the root's own allocation, including an earlier assembly
// that already moved this root away from its original synthetic filename.
function entryFilename(filename, rootFilename, carrier, carrierNames) {
  if (!filename || !carrier) return filename;
  const record = allocationRecords(carrier)?.get(rootFilename);
  if (
    (record?.base === filename || record?.previous?.has(filename)) &&
    !hasPhysicalSource(carrier, rootFilename)
  )
    filename = rootFilename;
  // An explicit entry in another file is independent of a generated
  // child with that spelling. Only the root follows its own allocation.
  if (filename !== rootFilename) return filename;
  return carrierNames?.get(carrier)?.get(filename) ?? filename;
}

function mergeAllocations(
  sources,
  allocations,
  registry,
  origins,
  publishers,
  active,
) {
  const retained = allocationRecords(registry);
  const excluded = physicalNames(registry);
  if (!origins) return;
  for (const key of Object.getOwnPropertyNames(origins)) {
    if (excluded?.has(key) || active?.has(key)) continue;
    rememberEntry(sources, key, generatedEntry(registry, key));
    publishers.set(key, registry);
    if (retained?.has(key)) allocations.set(key, retained.get(key));
    else allocations.delete(key);
  }
}

// A declaration moved under a different contributor cannot use the
// shared entry as its own publisher. Keep a private reference that can
// still recognize a later copy of its actual registration set.
function privateReference(registry, readOrigins) {
  const copy = copyRegistry([registry], readOrigins);
  assignFamily(copy, {
    contributors: sourceFamilies(registryFamily(registry)),
    privateReference: true,
  });
  return copy;
}

// Related copies can be edited independently. Compare source and origin
// descriptors without reading either provider, including a copied reader's
// original receiver. Physical refreshes can also remove the text entirely.
function equivalentSources(left, right, restricted, readOrigins) {
  const identify = sourceEntryIdentities();
  const family = registryCopiesByFamily.get(left);
  const sameFamily = family === registryCopiesByFamily.get(right);
  function sameRegistration(name) {
    const token = generatedEntry(left, name);
    if (token !== generatedEntry(right, name)) return false;
    if (!restricted && !family?.privateReference) return true;
    const a = allocationRecords(left)?.get(name)?.registrations;
    const b = allocationRecords(right)?.get(name)?.registrations;
    if ((a?.size ?? 1) !== (b?.size ?? 1)) return false;
    if (a?.size > 1) {
      for (const id of a.keys()) if (!b.has(id)) return false;
    }
    return true;
  }
  function sameEntries(a, b, origins = false) {
    if (!a || !b) return a === b && (!origins || sameFamily);
    // Physical publication masks an old origin in place. Composition
    // removes it from the copy. Compare only the effective origin keys.
    function keys(table) {
      const names = Object.getOwnPropertyNames(table);
      return origins && physical?.size
        ? names.filter((key) => !physical.has(key))
        : names;
    }
    const names = keys(a);
    return (
      (!origins || sameFamily || names.length > 0) &&
      names.length === keys(b).length &&
      names.every(
        (name) =>
          Object.hasOwn(b, name) &&
          (!origins || sameRegistration(name)) &&
          identify(a, name) === identify(b, name),
      )
    );
  }
  const physical = physicalNames(left);
  const other = physicalNames(right);
  if ((physical?.size ?? 0) !== (other?.size ?? 0)) return false;
  for (const key of physical || []) if (!other.has(key)) return false;
  return (
    sameEntries(left, right) &&
    sameEntries(readOrigins(left), readOrigins(right), true)
  );
}

// Only a branch containing a bound declaration needs different source
// decisions for two registrations of the same physical carrier. Propagate
// that fact through ordinary wrappers and already accepted subtrees.
function markDeclarationPath(entry) {
  if (
    !entry.reusedFrom?.hasDeclaration &&
    !(entry.type === 'Mixin' && registryKey in entry.node)
  )
    return;
  for (let outer = entry; outer && !outer.hasDeclaration; outer = outer.parent)
    outer.hasDeclaration = true;
}

// The structural roots that can retain a filtered subtree publish its
// registry. A Filter becomes a Block before publication. A Mixin instead
// holds a reference to its publisher. Keep the distinction by occurrence
// since a record can also serve as an attribute or argument.
const bindingRoles = new Set([
  'Block',
  'BlockComment',
  'Extends',
  'FileReference',
  'FootnoteRef',
  'Footnotes',
  'Given',
  'Include',
  'InterpolatedTag',
  'Mixin',
  'NamedBlock',
  'ReferenceImage',
  'ReferenceLink',
  'Tag',
]);

function hasSourceBinding(role) {
  return bindingRoles.has(role);
}

// Ordinary shared children are replayed once per publisher boundary.
// A declaration also depends on the path of generated wrappers inside it.
// Deferred expansion must use the same key as the reservation traversal.
function sourceContext(path, hasDeclaration) {
  const scope = path?.scope || path;
  return hasDeclaration ? path : scope?.boundary || scope;
}

function trackCarriers(
  read = (record, key) => record[key],
  {
    fallback,
    refresh,
    readOrigins = originsOf,
    observe = (select) => select(),
  } = {},
) {
  const roots = new WeakMap();
  const owners = new Map();
  const registries = new Set();
  const families = familyIndex();
  const queries = familyIndex();
  const aliases = new Map();
  const localReferences = new Set();
  let checked = revisions.current;
  function match(registry, family, restricted) {
    const selected = observe(() =>
      family
        .values()
        .find((published) =>
          equivalentSources(registry, published, restricted, readOrigins),
        ),
    );
    if (!aliases.has(registry)) {
      queries.add(registryFamily(registry), registry);
      aliases.set(registry, new Map());
    }
    aliases.get(registry).set(restricted, selected);
    return selected;
  }
  function invalidate(family) {
    for (const alias of queries.get(family) || []) {
      aliases.delete(alias);
      queries.delete(registryFamily(alias), alias);
    }
  }
  // A getter or callback can edit a map without a revisioned writer.
  // Recheck only references with related publishers (including prior misses).
  // Exact references never depend on descriptor comparisons.
  function synchronize(recheck = false) {
    if (
      (!aliases.size && !localReferences.size) ||
      (!recheck && checked >= (revisions.lastFamilyChange || 0))
    )
      return;
    // Include prior misses and local fallbacks in the same batch. A
    // provider reached by a revisioned write can also edit other families.
    observe(() => {
      compare(recheck);
      recheck = true;
    });
  }
  function compare(recheck) {
    const previous = checked;
    checked = revisions.current;
    const changed = new Set();
    for (const [alias, prior] of aliases) {
      const family = registryCopiesByFamily.get(alias);
      if (
        !recheck &&
        sourceFamilies(family).every(
          (group) => previous >= (group.revision || 0),
        )
      )
        continue;
      for (const [restricted, selected] of prior)
        if (match(alias, families.get(family), restricted) !== selected)
          changed.add(family);
    }
    // A matching local registration can change independently of whole-map
    // equivalence, including when an unrelated key keeps both maps distinct.
    for (const record of localReferences) {
      const registry = roots.get(record);
      const carrier =
        rootFor(record, 'Mixin') || references.get(record).parent.registry;
      if (carrier !== owners.get(record)) changed.add(registryFamily(registry));
    }
    for (const family of changed) refresh?.(family);
  }
  function publisher(registry, restricted = false) {
    synchronize();
    if (registries.has(registry)) return registry;
    const matches = aliases.get(registry);
    if (matches?.has(restricted)) return matches.get(restricted);
    const family = families.get(registryCopiesByFamily.get(registry));
    if (!family) return;
    return match(registry, family, restricted);
  }
  function publish(registry) {
    if (registries.has(registry)) return;
    registries.add(registry);
    const family = registryFamily(registry);
    invalidate(family);
    families.add(family, registry);
  }
  function withdraw(registry) {
    registries.delete(registry);
    const family = registryFamily(registry);
    families.delete(family, registry);
    invalidate(family);
  }
  const entries = [];
  const expanded = new WeakMap();
  const paths = new WeakMap();
  const serializationRoots = new WeakMap();
  const unrestricted = {boundaries: new WeakMap()};
  const references = new WeakMap();
  const isolated = new Map();
  const projected = new WeakSet();
  const conditionalCopies = new WeakMap();
  const document = {};
  let identify;
  // Only a declaration needs the enclosing Block's accepted coordinates.
  // Leave them unread when registering the root ahead of validation.
  function declarationPath(record, path, fields) {
    const binding = roots.get(record);
    if (!path || !binding || binding === path.registry) return;
    const {registry} = path;
    const key = read(record, 'filename', fields);
    // Capture the accepted path even if this key currently has no origin.
    // A later callback can publish or withdraw it without moving the Block.
    let enclosing;
    for (let outer = path; outer?.token; outer = outer.parent) {
      if (!Object.hasOwn(outer, 'key'))
        outer.key = read(outer.record, 'filename', outer.fields);
      if (outer.key !== key) continue;
      enclosing = outer.token;
      break;
    }
    return {parent: {registry, enclosing, waiting: path.waiting}, key};
  }

  // A nested declaration can have a private copy of any enclosing
  // registration. Keep those requirements across intervening publishers.
  // Share the same path when a helper repeats an existing requirement.
  function requiresPublisher(waiting, token) {
    for (let entry = waiting; entry; entry = entry.parent)
      if (entry.token === token) return true;
    return false;
  }
  function requireRegistration(parent, registry, key) {
    const token = generatedEntry(registry, key);
    if (requiresPublisher(parent, token)) return parent;
    const children = ((parent || unrestricted).children ??= new Map());
    if (!children.has(token))
      children.set(token, {token, parent, boundaries: new WeakMap()});
    return children.get(token);
  }

  // A restricted miss is a decision. A waiting declaration cannot
  // establish ownership from the enclosing invocation's coordinates.
  function declarationPublisher(record, registry, parent, key) {
    if (!registry) return;
    if (
      isGeneratedBinding(record, registry) ||
      (parent?.waiting &&
        requiresPublisher(parent.waiting, generatedEntry(registry, key)))
    )
      return publisher(registry, true) || independentInput;
    return publisher(registry);
  }
  function referenceFor(record, reference) {
    const registry = roots.get(record);
    const carrier = declarationPublisher(
      record,
      registry,
      reference?.parent,
      reference?.key,
    );
    if (!reference || carrier === registry || carrier === independentInput)
      return carrier;
    const {parent, key} = reference;
    if (!isGeneratedFilename(parent.registry, key, readOrigins)) return carrier;
    if (
      separateDeclaration(
        registry,
        carrier,
        parent,
        key,
        (identify ??= sourceEntryIdentities()),
        readOrigins,
      )
    )
      return publisher(registry, true) || independentInput;
    return carrier || parent.registry;
  }
  // Resolve by occurrence, since a node can double as an attribute. At
  // reservation time the owning Block may have been visited after the mixin.
  function rootFor(record, role) {
    if (role !== 'Mixin' && hasSourceBinding(role)) return roots.get(record);
    if (role === 'Mixin') return referenceFor(record, references.get(record));
  }
  // A publishing fragment can itself have been parsed from an outer
  // source. Its own coordinates and the default for its children are
  // independent. Follow only the publishers on this occurrence's path.
  const coordinates = new WeakMap();
  let relocated = false;
  function childPath(record, role, parent, fields, own) {
    if (serializationRoots.has(record)) return serializationRoots.get(record);
    const path = scopePath(record, role, parent?.scope || parent, fields, own);
    if (!path || path.waiting) return path;
    const token = coordinateToken(record, role);
    const physical = physicalLocations.get(record);
    const assigned = token && generatedLocations.get(record)?.filename;
    if (token) {
      // A single publisher with this exact registration needs no name
      // lookup. Leave its coordinate and origin providers lazy.
      if (
        !path.outer &&
        (!assigned ||
          generatedEntries.get(path.registry)?.get(assigned) === token)
      )
        return path;
    } else if (!physical) return path;
    const key = read(record, 'filename', fields);
    let registry, local;
    if (!token) {
      if (
        key !== physical ||
        !isGeneratedFilename(path.registry, key, readOrigins)
      )
        return path;
      registry = independentInput;
    } else {
      // A shared template runs in its caller's enclosing document. A
      // fragment can publish new children without redefining an existing
      // generated coordinate. Prefer the actual registration, then the
      // nearest generated occurrence of the same template filename.
      for (let outer = path; outer; outer = outer.outer) {
        if (hasGeneratedToken(outer.registry, key, token, readOrigins)) {
          registry = outer.registry;
          break;
        }
        if (assigned && assigned === key) {
          const names = registrationNames(outer.registry, token);
          if (
            names.length === 1 &&
            hasGeneratedToken(outer.registry, names[0], token, readOrigins)
          ) {
            registry = outer.registry;
            local = names[0];
            break;
          }
        }
        if (!registry && isGeneratedFilename(outer.registry, key, readOrigins))
          registry = outer.registry;
      }
      if (!registry || (registry === path.registry && !local)) return path;
    }
    const frames = (path.frames ??= new WeakMap());
    if (!frames.has(registry)) frames.set(registry, {registry, scope: path});
    let frame = frames.get(registry);
    if (local) {
      // The selected filename belongs only to this occurrence. Its children
      // still inherit the enclosing scope, including any physical homonym.
      const locals = (frame.locals ??= new Map());
      if (!locals.has(local)) locals.set(local, new Map());
      const matches = locals.get(local);
      if (!matches.has(key))
        matches.set(key, {registry, scope: path, from: key, local});
      frame = matches.get(key);
      relocated = true;
    }
    coordinates.set(record, frame);
    return frame;
  }
  // Share ordinary paths within a scope. A generated Block also retains
  // the accepted fields a declaration can use to identify its publisher.
  function scopePath(record, role, parent, fields, own) {
    let waiting = parent?.waiting;
    if (role === 'Mixin' && own === independentInput)
      waiting = requireRegistration(
        waiting,
        roots.get(record),
        read(record, 'filename', fields),
      );
    if (
      own &&
      (own !== parent?.registry ||
        waiting !== parent?.waiting ||
        (role !== 'Mixin' && !isGeneratedBinding(record, own)))
    ) {
      const boundary = parent?.boundary || parent;
      const outer =
        waiting || own === independentInput
          ? undefined
          : boundary?.registry === own
          ? boundary.outer
          : boundary;
      const scopes = outer
        ? (outer.boundaries ??= new WeakMap())
        : (waiting || unrestricted).boundaries;
      if (!scopes.has(own)) scopes.set(own, {registry: own, waiting, outer});
      parent = scopes.get(own);
    }
    if (!parent || role !== 'Block') return parent;
    const token = Object.getOwnPropertyDescriptor(
      record,
      generatedOutput,
    )?.value;
    if (!token) return parent;
    const children = (parent.blocks ??= new WeakMap());
    const current = children.get(record);
    if (current?.token !== token || current.fields !== fields)
      children.set(record, {
        registry: parent.registry,
        waiting,
        outer: parent.outer,
        boundary: parent.boundary || parent,
        parent,
        record,
        fields,
        token,
      });
    return children.get(record);
  }
  // A validated schema can be replayed under several enclosing Blocks.
  // Supply the actual incoming path, including on a skipped subtree.
  function occurrenceSource(record, role, parent, fields) {
    if (role !== 'Mixin' && hasSourceBinding(role)) return roots.get(record);
    if (role === 'Mixin' && roots.get(record))
      return referenceFor(record, declarationPath(record, parent, fields));
  }
  function pathFor(record, role, parent, fields) {
    if (
      !hasSourceBinding(role) &&
      !generatedLocations.has(record) &&
      !physicalLocations.has(record)
    )
      return parent?.scope || parent;
    return childPath(
      record,
      role,
      parent,
      fields,
      occurrenceSource(record, role, parent, fields),
    );
  }
  // Preflight can reject a child before recording its role. Use the
  // occurrence actually being validated, including its physical ancestors.
  function framePath(frame, fields) {
    const frames = [];
    for (; frame; frame = frame.parent) frames.push(frame);
    let path;
    while (frames.length) {
      const {node, type} = frames.pop();
      path = pathFor(node, type, path, fields);
    }
    return path;
  }
  return {
    registries,
    coordinates,
    get relocated() {
      return relocated;
    },
    inheritPath(record, origin) {
      const path = paths.get(origin);
      if (path) serializationRoots.set(record, path);
    },
    coordinateSource(record) {
      const path = paths.get(record);
      return path?.scope ? path : undefined;
    },
    isolated,
    document,
    conditionalCopies,
    // When another declaration projects this same registry, keep a
    // separate copy on the waiting edge and its private metadata.
    isolatedCopies(registryCopies, templates) {
      const plans = new Map();
      let scoped;
      for (const [record, registry] of isolated) {
        if (!registryCopies.has(registry)) continue;
        // A mixed declaration's private map can be projected independently
        // of another declaration using the same registry in its body.
        const key = projected.has(record) ? record : registry;
        if (!plans.has(key)) {
          const copy = privateReference(registry, readOrigins);
          const plan = new Map([[registry, copy]]);
          const origins = readOrigins(registry);
          if (origins) plan.set(origins, originsOf(copy));
          plans.set(key, plan);
        }
        const plan = plans.get(key);
        // A shared declaration can be waiting in just one physical copy.
        // Route its private aliases together, including frozen metadata.
        if (projected.has(record)) {
          conditionalCopies.set(plan, record);
          // Direct resolution keeps one shared template until a call runs.
          // Its owned body must copy the active map and its origin table.
          if (templates) {
            const aliases = new Map();
            for (const [original, local] of plan)
              aliases.set(local, registryCopies.get(original));
            const template = templates.get(record);
            template.aliases = new WeakMap();
            for (const path of template.paths.values())
              if (path.registry !== independentInput)
                template.aliases.set(path, aliases);
          }
        }
        (scoped ??= new Map()).set(record, plan);
      }
      return scoped;
    },
    forget(record) {
      localReferences.delete(record);
      references.delete(record);
      paths.delete(record);
      roots.delete(record);
      owners.delete(record);
    },
    withdraw,
    rootFor,
    requireRegistration,
    waitingFor: (record) => paths.get(record)?.waiting,
    pathFor,
    atFailure: framePath,
    synchronize,
    get owners() {
      synchronize();
      return owners;
    },
    roots,
    // The validator captures coordinates on each incoming edge. If it reuses
    // a schema, its descendants belong to the previously expanded occurrence.
    occurrence(entry, role) {
      if (role === 'MixinParameter') return;
      entry.reusedFrom = expanded.get(entry.node)?.get(role);
      markDeclarationPath(entry);
      const parent = entry.parent;
      if (!parent) {
        entries.push(entry);
        return;
      }
      if (!parent.children) {
        parent.children = [];
        if (!expanded.has(parent.node)) expanded.set(parent.node, new Map());
        expanded.get(parent.node).set(parent.type, parent);
      }
      parent.children.push(entry);
    },
    *occurrences(templates) {
      const files = new WeakMap();
      const ordinary = new WeakMap();
      const published = new Map();
      publishedAliases.set(registries, published);
      const pending = entries.map((entry) => ({entry, file: document}));
      while (pending.length) {
        let {entry, parent, file} = pending.pop();
        const own = occurrenceSource(entry.node, entry.type, parent);
        const path = childPath(entry.node, entry.type, parent, undefined, own);
        const carrier = path?.registry || fallback;
        if (templates && (own || path !== parent)) {
          // A shared template may enter and leave an outer coordinate
          // under just one of its callers. Record every transition with
          // the same incoming path used during deferred expansion.
          if (!templates.has(entry.node))
            templates.set(entry.node, {
              paths: new Map(),
              hasDeclaration: entry.hasDeclaration,
            });
          const template = templates.get(entry.node);
          template.paths.set(
            sourceContext(parent, template.hasDeclaration),
            path,
          );
        }
        // Materialization follows each dependency separately. Remember the
        // decision under that file edge, including a reused dependency AST.
        if (entry.dependencyFile) {
          if (!files.has(entry.node)) files.set(entry.node, new Map());
          const contexts = files.get(entry.node);
          if (!contexts.has(path)) contexts.set(path, {});
          const child = contexts.get(path);
          (file.dependencies ??= new WeakMap()).set(
            entry.dependencyFile,
            child,
          );
          file = child;
        }
        if (entry.type === 'Mixin' && own) {
          const registry = roots.get(entry.node);
          if (own === independentInput) {
            isolated.set(entry.node, registry);
            (file.isolated ??= new WeakSet()).add(entry.node);
          } else {
            projected.add(entry.node);
            published.set(registry, own);
          }
        }
        yield [entry, carrier, path];
        const children = entry.reused
          ? entry.reusedFrom?.children
          : entry.children;
        if (!children) continue;
        // A shared subtree can have many incoming edges. Expand its accepted
        // children once per relevant source context, even across diamonds.
        const seen = entry.hasDeclaration
          ? (file.seen ??= new WeakMap())
          : ordinary;
        const context = sourceContext(path, entry.hasDeclaration);
        if (!seen.has(children)) seen.set(children, new Set());
        const contexts = seen.get(children);
        if (contexts.has(context)) continue;
        contexts.add(context);
        for (const child of children)
          pending.push({entry: child, parent: path, file});
      }
    },
    add(record, role, parent, fields) {
      // Mixin parameter descriptors have no source-location schema.
      if (role === 'MixinParameter') return;
      let own;
      let path = paths.get(parent);
      // Publishers and declarations both use their effective binding. A
      // validator may already have accepted an inherited or removed edge.
      if (hasSourceBinding(role)) {
        if (!roots.has(record))
          roots.set(record, read(record, registryKey, fields));
        if (role === 'Mixin') {
          const reference = declarationPath(record, path, fields);
          references.set(record, reference);
          if (refresh && reference) localReferences.add(record);
          else localReferences.delete(record);
        }
        own = rootFor(record, role);
        if (role !== 'Mixin' && own) publish(own);
        // Assembly can give an implicit document its first map. Carry
        // the root's accepted identity into that composition even if a
        // former publisher left an empty registry field on the Block.
        if (role !== 'Mixin' && !own && !parent && !owners.size) {
          const implicit = implicitInputs.get(record);
          if (implicit) implicitInputs.set(registries, implicit);
        }
      }
      path = childPath(record, role, path, fields, own);
      const effective = path?.registry || own || owners.get(parent) || fallback;
      const changed =
        effective !== owners.get(record) || path !== paths.get(record);
      owners.set(record, effective);
      if (path) paths.set(record, path);
      else paths.delete(record);
      return changed;
    },
    // A validation charge can precede this occurrence's registration. Its
    // parent is on the last accepted path, but an intervening sibling may
    // have published a map that was missing when we entered the parent.
    atCharge(record, parent, last, fields) {
      for (let frame = last; frame; frame = frame.parent) {
        if (!frame.type || frame.node !== parent) continue;
        const path = framePath(frame, fields);
        const role = references.has(record) ? 'Mixin' : 'Block';
        return pathFor(record, role, path, fields);
      }
      const role = references.has(record) ? 'Mixin' : 'Block';
      return (
        pathFor(record, role, paths.get(parent), fields) || {
          registry: owners.get(parent || record),
        }
      );
    },
  };
}

// A pending include can already resolve a physical path through a prototype.
// Stop at the first descriptor, leaving an accessor for the include consumer.
function pendingIncludePath(file) {
  for (; file; file = Object.getPrototypeOf(file)) {
    const descriptor = Object.getOwnPropertyDescriptor(file, 'fullPath');
    if (descriptor) return descriptor.value;
  }
}

// Keep the physical carrier alongside each diagnostic. A filter can introduce
// or consume a subtree, so retain filenames only while their owners survive.
function trackLocations(
  root,
  options,
  read = (record, key) => record[key],
  overlay = options.sources,
) {
  // The table edge is part of this observation. Its filename entries stay
  // live and are compared by descriptor. A callback or compiler write can
  // replace the table before the next observation.
  let tables;
  let originReads = 0;
  // The first required table read can edit either map, an earlier
  // candidate, or even an unrelated declaration. Repeat a selection
  // against the same accepted tables until no new getter was needed.
  function observe(select) {
    let before, result;
    do {
      before = originReads;
      result = select();
    } while (before !== originReads);
    return result;
  }
  function captureOrigins(registry) {
    if (!registry) return;
    const revision = revisions.byRegistry.get(registry);
    let entry = tables?.get(registry);
    if (!entry || entry.revision !== revision) {
      // Accept the own descriptor (including absence) with its registry.
      const descriptor = Object.getOwnPropertyDescriptor(registry, originsKey);
      entry = {
        revision,
        getter: descriptor?.get,
      };
      if (!entry.getter) entry.table = descriptor?.value;
      (tables ??= new WeakMap()).set(registry, entry);
    }
    return entry;
  }
  function readOrigins(registry) {
    const entry = captureOrigins(registry);
    if (entry?.getter && !Object.hasOwn(entry, 'table')) {
      entry.table = Reflect.apply(entry.getter, registry, []);
      originReads++;
    }
    return entry?.table;
  }
  // A private copy contains the physical files available when generation
  // began. A lazy include can publish another one later in this pass.
  let copiedPublication;
  function outputSources(registry) {
    copiedPublication = publications.get(overlay);
    return copyRegistry([registry], readOrigins);
  }
  function outputNeedsOverlay() {
    return generated.size && publications.get(overlay) !== copiedPublication;
  }
  const carriers = trackCarriers(read, {refresh, readOrigins, observe});
  const initialSources = options.sources;
  const pending = new Set();
  const ownersByName = new Map();
  const active = overlay
    ? {has: (name) => ownersByName.get(name)?.has(overlay)}
    : undefined;
  const rootName = {};
  const priorOrigins = new Set();
  // A callback can save a registry from a Block or declaration and edit it
  // even after that node is consumed. Track exposure for the entire pass.
  const exposed = new WeakSet();
  const generated = new Set();
  let consumedWarningName;
  const initialPublication = publications.get(overlay);
  let view, registryCount, outputRegistry, revision;
  let indexedRegistry, indexedRevision;

  function stale() {
    if (revision === revisions.current) return false;
    const updated = (registry) => revisions.byRegistry.get(registry) > revision;
    if (updated(outputRegistry) || updated(overlay)) return true;
    for (const registry of carriers.registries)
      if (updated(registry)) return true;
    revision = revisions.current;
    return false;
  }

  // A fragment owns its registry while its root survives. A moved
  // declaration only references it. Keep the dependent paths reversible
  // through both publication and consumption of structured filter bodies.
  const publishers = new Map();
  const references = new Map();
  const dependents = familyIndex();
  const deferred = new Map();
  const edges = new WeakMap();
  function filenameOf(entry) {
    if (!Object.hasOwn(entry, 'filename'))
      entry.filename = read(entry.record, 'filename', entry.fields);
    return entry.filename;
  }

  // Record the source of each live occurrence. A callback can change a
  // published filename between authored and generated without moving a
  // single node. Classify the name when allocating, against the same maps
  // that supply its text and origins.
  function reserve(entry, filename, registry) {
    if (!filename) return;
    if (!ownersByName.has(filename)) ownersByName.set(filename, new Map());
    const owners = ownersByName.get(filename);
    const count = owners.get(registry) || 0;
    if (!count) view = undefined;
    owners.set(registry, count + 1);
    if (entry) (entry.claims ??= []).push({registry, filename});
  }

  function release(entry) {
    for (const {registry, filename} of entry.claims || []) {
      const owners = ownersByName.get(filename);
      const count = owners.get(registry);
      if (count > 1) owners.set(registry, count - 1);
      else {
        owners.delete(registry);
        if (!owners.size) ownersByName.delete(filename);
        view = undefined;
      }
    }
    entry.claims = undefined;
  }

  function hasAuthoredOwner(filename) {
    const owners = ownersByName.get(filename);
    if (owners)
      for (const registry of owners.keys())
        if (!isGeneratedFilename(registry, filename, readOrigins)) return true;
    return false;
  }

  function* authoredNames() {
    for (const filename of ownersByName.keys())
      if (hasAuthoredOwner(filename)) yield filename;
  }

  function refresh(family) {
    view = undefined;
    for (const uses of dependents.get(family) || []) refreshReferences(uses);
  }

  function refreshReferences(uses) {
    // Visit dependencies in parent order, including a declaration nested
    // inside another reference to this same registry.
    const affected = [...uses].reverse();
    const seen = new Set();
    while (affected.length) {
      const entry = affected.pop();
      const {record, role, parent} = entry;
      if (edges.get(record) !== entry || seen.has(entry)) continue;
      seen.add(entry);
      // A new publisher also changes the path below a fixed inner root.
      // Replay the accepted fields until both path and carrier agree.
      if (!carriers.add(record, role, parent, entry.fields)) continue;
      pending.add(entry);
      if (entry.children)
        for (const child of entry.children) affected.push(child);
    }
  }

  function unpublish(record, registry) {
    const blocks = publishers.get(registry);
    blocks.delete(record);
    if (blocks.size) return false;
    publishers.delete(registry);
    carriers.withdraw(registry);
    return true;
  }

  function consume(stack) {
    const removed = new Set();
    while (stack.length) {
      const entry = stack.pop();
      const {record, role} = entry;
      if (edges.get(record) !== entry) continue;
      edges.delete(record);
      if (entry.children) for (const child of entry.children) stack.push(child);
      const registry = carriers.roots.get(record);
      if (role !== 'Mixin' && registry && unpublish(record, registry))
        removed.add(registry);
      if (entry.reference) references.get(entry.reference).delete(entry);
      deferred.delete(record);
      carriers.forget(record);
      pending.delete(entry);
      release(entry);
    }
    for (const registry of removed) refresh(registryFamily(registry));
  }

  function add(record, role, parent, fields, trackFilename = true) {
    if (role === 'MixinParameter') return;
    const seen = carriers.owners.has(record);
    const previous = carriers.owners.get(record);
    carriers.add(record, role, parent, fields);
    const carrier = carriers.owners.get(record);
    if (hasSourceBinding(role)) {
      const registry = carriers.roots.get(record);
      if (registry) exposed.add(registry);
      captureOrigins(registry);
    }
    const published = role !== 'Mixin' && carriers.roots.get(record);
    if (published) {
      if (!publishers.has(published)) {
        publishers.set(published, new Set());
        refresh(registryFamily(published));
      }
      publishers.get(published).add(record);
    }
    if (
      trackFilename &&
      (!seen || previous !== carrier || edges.get(record)?.role !== role)
    ) {
      const own = carriers.rootFor(record, role);
      const registry = role === 'Mixin' && carriers.roots.get(record);
      const reference = registry && registryFamily(registry);
      const ancestor = !own && deferred.get(parent);
      let entry = edges.get(record);
      if (!entry) {
        entry = {record, role, parent, fields, reference};
        // A pending include can have a resolved path even before the loader
        // publishes its text. Reserve that path for the life of this edge.
        if (role === 'FileReference') {
          const path = pendingIncludePath(record);
          if (typeof path === 'string')
            entry.extra = [{filename: path, carrier: independentInput}];
        }
        edges.set(record, entry);
        const incoming = edges.get(parent);
        if (incoming) (incoming.children ??= []).push(entry);
      } else if (entry.role !== role) {
        // A rewritten filter now holds the output coordinates. Its retained
        // input is accounted for separately when we update the claims.
        entry.role = role;
        entry.fields = fields;
        delete entry.filename;
      }
      if (reference || ancestor) {
        deferred.set(record, entry);
        if (reference) {
          // Index the set once even if many declarations use a mixed map.
          if (!references.has(reference)) {
            const uses = new Set();
            references.set(reference, uses);
            dependents.add(reference, uses);
          }
          references.get(reference).add(entry);
        }
      } else deferred.delete(record);
      pending.add(entry);
    }
  }

  // A new generated source belongs to the current output map even before
  // that map is published on the root. Retained Blocks take precedence.
  function inputOwner(record) {
    const carrier = carriers.owners.get(record);
    if (carrier || !generated.size) return carrier;
    const entry = edges.get(record);
    if (entry && generated.has(filenameOf(entry))) return options.sources;
  }

  function inputToken(registry, key) {
    const tokens = inputTokens(registry, key);
    if (!tokens.size) {
      tokens.add(Symbol());
      // A retained projection must include this new input's identity.
      view = undefined;
    }
    return tokens.values().next().value;
  }

  function reserveAuthoredNames() {
    carriers.synchronize();
    for (const entry of pending) {
      const {record, role, scalar} = entry;
      if (!record) {
        reserve(undefined, entry.filename, entry.carrier || options.sources);
        continue;
      }
      release(entry);
      const carrier = carriers.owners.get(record);
      reserve(
        entry,
        localFilename(carriers.coordinateSource(record), filenameOf(entry)),
        carrier || options.sources,
      );
      if (scalar) {
        reserve(
          entry,
          scalar.filename,
          scalarBodyCarrier(scalar, inputOwner(record)),
        );
      } else {
        const input = filterInputLocation(
          record,
          role,
          carrier,
          read,
          entry.fields,
        );
        if (input) reserve(entry, input.filename, input.carrier);
      }
      for (const extra of entry.extra || [])
        reserve(entry, extra.filename, extra.carrier || options.sources);
    }
    pending.clear();
    const carrier = carriers.owners.get(root) || options.sources;
    if (!Object.hasOwn(rootName, 'carrier') || rootName.carrier !== carrier) {
      release(rootName);
      rootName.carrier = carrier;
      reserve(rootName, options.filename, carrier);
    }
  }

  function displaySources(registries) {
    // Only this pass's new registrations need an additional carrier.
    // The caller's overlay may also contain unrelated physical overrides.
    const output = generated.size && !registries.has(options.sources);
    return compose(
      output ? new Set([options.sources, ...registries]) : registries,
      overlay,
      authoredNames(),
      active,
      readOrigins,
    );
  }

  function sources(filename, carrier) {
    // A saved scalar input can use a generated name in another document.
    if (
      !carriers.registries.size &&
      !(generated.size && carrier === independentInput) &&
      !outputNeedsOverlay()
    )
      return {sources: options.sources};
    reserveAuthoredNames();
    // A diagnostic can precede acceptance. Its lookup must not leave a
    // permanent claim after the corresponding occurrence is consumed.
    const lookup = {};
    reserve(lookup, filename, carrier || options.sources);
    if (
      !view ||
      registryCount !== carriers.registries.size ||
      outputRegistry !== options.sources ||
      stale()
    ) {
      revision = revisions.current;
      view = displaySources(carriers.registries);
      registryCount = carriers.registries.size;
      outputRegistry = options.sources;
    }
    // Removing a temporary claim can invalidate the cached view.
    const result = view;
    release(lookup);
    return result;
  }

  // A validation getter can change the entries within an accepted table.
  // Recheck descriptors and rebuild the view without rereading its edge.
  function refreshEntries() {
    view = undefined;
    // Only private output can rely on compiler revisions alone.
    if (indexedRegistry === overlay || exposed.has(indexedRegistry))
      indexedRegistry = undefined;
    carriers.synchronize(true);
  }

  function afterCallback() {
    tables = undefined;
    // A new observation includes the live bindings even if the first match
    // or a source mismatch delays a comparison until validation finishes.
    for (const registry of publishers.keys()) captureOrigins(registry);
    for (const uses of references.values())
      for (const {record} of uses) captureOrigins(carriers.roots.get(record));
    refreshEntries();
  }

  function location(coordinates, carrier, prepare, fallback = '') {
    let view, filename;
    function resolve() {
      if (view) return;
      if (prepare) ({carrier, coordinates} = prepare());
      const original = coordinates.filename;
      view = sources(original, carrier);
      filename =
        view.carrierNames?.get(carrier || options.sources)?.get(original) ??
        original;
    }
    return {
      get line() {
        if (prepare) resolve();
        return coordinates.line;
      },
      get column() {
        if (prepare) resolve();
        return coordinates.column;
      },
      get filename() {
        resolve();
        return filename;
      },
      get source() {
        resolve();
        return (
          lookup(view.sources, filename) ??
          (!filename || filename === options.filename
            ? options.source
            : undefined) ??
          (hasPhysicalSource(view.sources, filename) ? '' : fallback)
        );
      },
    };
  }

  return {
    add,
    consume(record) {
      const entry = edges.get(record);
      if (entry) consume([entry]);
    },
    // A rewrite keeps the invocation and replaces all its outgoing edges.
    // Retire the old inputs before registering any children of the result.
    consumeInputs(record) {
      const children = edges.get(record)?.children;
      if (children) consume(children);
    },
    rewritten(record) {
      const entry = edges.get(record);
      if (entry) add(record, record.type, entry.parent);
    },
    afterCallback,
    refreshEntries,
    readOrigins,
    outputSources,
    outputNeedsOverlay,
    dependsOnPublisher(record) {
      return deferred.has(record);
    },
    get owners() {
      return carriers.owners;
    },
    roots: carriers.roots,
    coordinateSource: carriers.coordinateSource,
    localFilename(record, name) {
      return localFilename(carriers.coordinateSource(record), name);
    },
    // Generated declarations receive their source binding after validation.
    bindDeclaration(record, registry) {
      carriers.roots.set(record, registry);
      exposed.add(registry);
    },
    rootFor(record, role) {
      // A declaration from this pass already has its binding, even before
      // the document publishes its first registry on the root Block.
      if (
        role === 'Mixin' &&
        generated.size &&
        carriers.roots.get(record) === options.sources
      )
        return options.sources;
      return carriers.rootFor(record, role);
    },
    inheritPath: carriers.inheritPath,
    pathFor: carriers.pathFor,
    atFailure(frame, fields) {
      refreshEntries();
      return carriers.atFailure(frame, fields);
    },
    sources,
    // A temporary serialization root has its own path, but the entry
    // still belongs to the document that started this pass.
    entryFilename(filename, carrierNames) {
      const carrier = carriers.owners.get(root);
      if (!carrier) return filename;
      const entry = edges.get(root);
      const key = entry ? filenameOf(entry) : read(root, 'filename');
      return entryFilename(filename, key, carrier, carrierNames);
    },
    warningIdentity(warning) {
      const registry = sources().sources;
      const key = warning.filename;
      const token = generatedToken(registry, key, readOrigins);
      if (token)
        return {
          token,
          base: allocationRecords(registry)?.get(key)?.base ?? key,
        };
    },
    warningLocation(identity, warning, finalSources) {
      if (!identity) return;
      const original = warning.filename;
      const {token, base} = identity;
      const registry = finalSources || sources().sources;
      if (hasGeneratedToken(registry, original, token, readOrigins)) return;
      const names = registrationNames(registry, token);
      let filename;
      if (names.length === 1) filename = names[0];
      else {
        consumedWarningName ??= diagnosticNames(
          authoredNames(),
          registry,
          overlay,
          readOrigins,
        );
        filename = consumedWarningName(token, base, original);
      }
      if (filename === original) return;
      return {filename, source: lookup(registry, filename) ?? warning.source};
    },
    publicationSources(retained) {
      // Composition needs every publisher's table. Resolve those edges
      // before allocating names or committing declaration matches, since
      // even an unrelated publisher can edit an earlier map. References
      // that failed the source comparison still need no origin lookup.
      readOrigins(overlay);
      if (generated.size) readOrigins(options.sources);
      for (const registry of carriers.registries) readOrigins(registry);
      refreshEntries();
      return sources(undefined, retained);
    },
    // A preloaded file can require a new name even when this pass only
    // produced scalar values. Plain excerpt overlays remain temporary.
    needsPhysicalProjection(retained) {
      if (retained && publications.get(overlay) !== initialPublication)
        return true;
      const physical = physicalNames(overlay);
      if (!physical?.size) return false;
      // The document can inherit a conflict from any surviving fragment.
      // A consumed body or an unrelated loaded name does not change it.
      for (const registry of carriers.registries) {
        const origins = readOrigins(registry);
        if (!origins) continue;
        for (const key of Object.getOwnPropertyNames(origins))
          if (physical.has(key) && !hasPhysicalSource(registry, key))
            return true;
      }
      return false;
    },
    reserve(filename, carrier) {
      if (filename) pending.add({filename, carrier});
    },
    // The nested renderer can observe additional coordinates during its own
    // validation. Their lifetime is that of the serialization wrapper.
    forSerialization(body) {
      const entry = edges.get(body);
      const scoped = Object.create(this);
      scoped.reserve = (filename, carrier) => {
        if (!filename) return;
        (entry.extra ??= []).push({filename, carrier});
        pending.add(entry);
      };
      return scoped;
    },
    retainScalar(record, scalar) {
      const entry = edges.get(record);
      if (!entry || !scalar.origin || !scalar.filename) return;
      entry.scalar = scalar;
      pending.add(entry);
    },
    mayExposeAuthoredName(previous, current) {
      reserveAuthoredNames();
      previous ||= options.sources;
      current ||= options.sources;
      const origins = readOrigins(previous);
      const other = readOrigins(current);
      return (
        (origins !== other ||
          physicalNames(previous) !== physicalNames(current)) &&
        origins &&
        Object.getOwnPropertyNames(origins).some(
          (name) =>
            !hasPhysicalSource(previous, name) &&
            !hasAuthoredOwner(name) &&
            (!other ||
              hasPhysicalSource(current, name) ||
              !Object.hasOwn(other, name)),
        )
      );
    },
    inputOwner,
    inputToken(filename, registry) {
      if (isGeneratedFilename(registry, filename, readOrigins))
        return inputToken(registry, filename);
    },
    authoredInputToken(filename, registry, previous) {
      if (!registry) {
        let tokens = implicitInputs.get(root);
        if (previous !== undefined)
          return tokens?.has(previous) ? previous : undefined;
        if (!tokens) implicitInputs.set(root, (tokens = new Set([Symbol()])));
        return tokens.values().next().value;
      }
      if (previous === undefined) return inputToken(registry, authoredInputs);
      if (
        scalarInputs.get(registry)?.get(authoredInputs)?.has(previous) &&
        !isGeneratedFilename(registry, filename, readOrigins)
      )
        return previous;
    },
    hasAuthoredFilename(filename) {
      reserveAuthoredNames();
      // An unrelated filter can share a registry with pending includes.
      // Check the live attachments without reading the file or its path.
      return (
        hasAuthoredOwner(filename) ||
        priorOrigins.has(filename) ||
        lazySourceRevisions.get(overlay)?.has(filename) ||
        lazySourceRevisions.get(initialSources)?.has(filename)
      );
    },
    reserveOrigins(registry, origins) {
      const current = revisions.byRegistry.get(registry);
      if (registry === indexedRegistry && current === indexedRevision) return;
      // A newly composed registry already contains every surviving terminal
      // origin. Claims held only by a withdrawn publisher expire with it.
      priorOrigins.clear();
      reserveAuthoredOrigins(priorOrigins, registry, origins);
      indexedRegistry = registry;
      indexedRevision = current;
    },
    registerGenerated(filename, origin) {
      const token = Symbol();
      rememberEntry(options.sources, filename, token);
      markChanged(options.sources);
      if (indexedRegistry === options.sources)
        indexedRevision = revisions.byRegistry.get(options.sources);
      if (typeof origin === 'string') priorOrigins.add(origin);
      generated.add(filename);
      view = undefined;
      return token;
    },
    location,
    atPath(coordinates, path) {
      return location(localCoordinates(path, coordinates), path?.registry);
    },
    atRecord(record, coordinates, fallback) {
      return location(
        localCoordinates(carriers.coordinateSource(record), coordinates),
        carriers.owners.get(record),
        undefined,
        fallback,
      );
    },
    preflight(record, coordinates, parent, fields, prepare, project) {
      return location(coordinates, undefined, () => {
        // Without a field cache the walker defers these getters until a
        // charge fails. Finish reading them before resolving its publisher.
        if (coordinates === record) {
          const {filename, line, column} = record;
          coordinates = {filename, line, column};
        }
        // A getter may have changed a publisher before validation failed.
        refreshEntries();
        if (registryKey in record && !carriers.roots.has(record))
          add(record, read(record, 'type', fields), parent, fields, !prepare);
        const last = prepare?.();
        const path = carriers.atCharge(record, parent, last, fields);
        const carrier = path?.registry;
        if (project) coordinates = project(coordinates, carrier);
        return {
          carrier,
          coordinates: localCoordinates(path, coordinates),
        };
      });
    },
  };
}

// A caller's overlay can also be a carrier. Only its generated files used
// by this tree compete with other fragments for an allocated name.
function trackFilenames(overlay, readOrigins) {
  const authored = new Set();
  const active = overlay ? new Set() : undefined;
  return {
    authored,
    active,
    reserve(filename, registry) {
      if (filename && registry === overlay) active?.add(filename);
      reserveFilename(authored, filename, registry, readOrigins);
    },
  };
}

// A filename observed outside its generating registry is authored, even when
// the caller supplies its text through the scalar entry source.
function reserveFilename(authored, filename, registry, readOrigins) {
  if (filename && !isGeneratedFilename(registry, filename, readOrigins))
    authored.add(filename);
}

function isGeneratedFilename(registry, filename, readOrigins = originsOf) {
  if (hasPhysicalSource(registry, filename)) return false;
  const origins = readOrigins(registry);
  return origins && Object.hasOwn(origins, filename);
}

// A previous pass may know the authored file only as a terminal origin. Its
// own data entry survives copies and disappears on rollback. Keep any lazy
// origin providers unread, including superseded entries in a reused map.
function reserveAuthoredOrigins(authored, registry, origins) {
  if (!origins) return;
  for (const key of Object.getOwnPropertyNames(origins)) {
    if (hasPhysicalSource(registry, key)) continue;
    const origin = Object.getOwnPropertyDescriptor(origins, key)?.value;
    if (
      typeof origin === 'string' &&
      (!Object.hasOwn(origins, origin) || isTerminal(origins, key, origin))
    )
      authored.add(origin);
  }
}

// Index physical providers without reading them or comparing every pair of
// fragments. Copies retain the original getter and receiver as their identity.
function sourceEntryIdentities() {
  const values = new Map();
  const readers = new WeakMap();
  return (registry, key) => {
    const descriptor = Object.getOwnPropertyDescriptor(registry, key);
    if (!descriptor) return generatedEntry(registry, key);
    if (Object.hasOwn(descriptor, 'value')) {
      const value = descriptor.value;
      if (Number.isNaN(value)) return {};
      if (!values.has(value)) values.set(value, {});
      return values.get(value);
    }
    if (!descriptor.get) return {};
    const {getter, receiver, projection} = copiedReaders.get(
      descriptor.get,
    ) || {
      getter: descriptor.get,
      receiver: registry,
    };
    if (!readers.has(getter)) readers.set(getter, new WeakMap());
    const receivers = readers.get(getter);
    if (!receivers.has(receiver)) receivers.set(receiver, new Map());
    const variants = receivers.get(receiver);
    if (!variants.has(projection?.key)) variants.set(projection?.key, {});
    return variants.get(projection?.key);
  };
}

// A warning can outlive its source when a structured body becomes HTML.
// Reserve the final map first. Allocate any remaining diagnostic names
// without retaining or republishing the consumed documents.
function diagnosticNames(authored, registry, overlay, readOrigins) {
  const reserved = new Set(authored);
  for (const map of new Set([registry, overlay])) {
    if (!map) continue;
    // Plain entries can deliberately replace an excerpt. Only a loaded
    // file, an authored occurrence or a live registration claims a name.
    for (const key of physicalNames(map) || []) reserved.add(key);
    const origins = readOrigins(map);
    if (!origins) continue;
    for (const key of Object.getOwnPropertyNames(origins)) reserved.add(key);
    reserveAuthoredOrigins(reserved, map, origins);
  }
  const groups = new Map();
  const names = new Map();
  return (token, base, key) => {
    if (names.has(token)) return names.get(token);
    if (!groups.has(base)) groups.set(base, {base, next: 2});
    const name = reserved.has(key)
      ? nextFragmentName(groups.get(base), reserved)
      : key;
    reserved.add(name);
    names.set(token, name);
    return name;
  };
}

function nextFragmentName(group, reserved, generated) {
  let name;
  do {
    name = group.base + ' [fragment ' + group.next++ + ']';
  } while (reserved.has(name) || generated?.has(name));
  return name;
}

// A prior allocation gets first choice of its existing spelling, regardless of
// whether a later composition sees the original or the allocated copy first.
function allocateNames(
  registries,
  overlay,
  overlayOrigins,
  authoredNames,
  identify,
  active,
  readOrigins,
) {
  const generated = new Map();
  const authored = new Set(authoredNames);
  function isOverride(name) {
    return (
      overlay &&
      Object.hasOwn(overlay, name) &&
      !hasPhysicalSource(overlay, name) &&
      (!registries.has(overlay) ||
        (active && !active.has(name)) ||
        !overlayOrigins ||
        !Object.hasOwn(overlayOrigins, name))
    );
  }
  // A loaded file always owns its name, even without text or when its
  // map is supplied as a diagnostic overlay. Only plain entries can
  // replace the excerpt of an existing generated coordinate.
  for (const registry of registries)
    for (const name of physicalNames(registry) || []) authored.add(name);
  for (const name of physicalNames(overlay) || []) authored.add(name);
  const terminals = new Set();
  if (overlay && !registries.has(overlay))
    reserveAuthoredOrigins(terminals, overlay, overlayOrigins);
  // A retained overlay can already hold a generated output under a
  // suffix. Allocate new names outside that set as well. Plain text
  // overrides still address the chosen spelling.
  const reserved = new Set(
    overlayOrigins ? Object.getOwnPropertyNames(overlayOrigins) : [],
  );
  const occupied = new Set();
  const carriers = [];
  for (const registry of registries) {
    const origins = readOrigins(registry);
    // Reserve each carrier's terminal names before another carrier can
    // make one of them look like the next link in an origin chain.
    reserveAuthoredOrigins(terminals, registry, origins);
    const records = allocationRecords(registry);
    const entries = [];
    carriers.push({registry, origins, entries, names: new Map()});
    // A generated coordinate survives the loss of its source text. Allocate
    // its origin even when there is no source entry to copy, so a different
    // fragment cannot supply the missing frame.
    const keys = Object.getOwnPropertyNames(registry);
    if (origins)
      for (const key of Object.getOwnPropertyNames(origins))
        if (!Object.hasOwn(registry, key) && !hasPhysicalSource(registry, key))
          keys.push(key);
    for (const key of keys) {
      if (registry === overlay && active && !active.has(key)) continue;
      if (
        !origins ||
        hasPhysicalSource(registry, key) ||
        !Object.hasOwn(origins, key)
      ) {
        // A map used for new output can also carry a diagnostic override.
        // Actual authored occurrences still reserve their own coordinates.
        if (!isOverride(key)) authored.add(key);
        continue;
      }
      reserved.add(key);
      const record = records?.get(key);
      const base = record?.base ?? key;
      let group = generated.get(base);
      if (!group) {
        group = {
          base,
          overridden: isOverride(base),
          providers: new Map(),
          next: 2,
          disambiguated: false,
        };
        generated.set(base, group);
      }
      const source = identify(registry, key);
      const origin = identify(origins, key);
      const prior = retainedAllocation(record, origin, identify);
      const retained = descriptors(group, source, origin);
      // Two names in one accepted map remain independently addressable.
      // Separate maps can have allocated the same source in different orders.
      if (retained.last === registry) retained.names ??= new Map();
      retained.last = registry;
      entries.push({key, group, retained, source, origin, record, prior});
    }
  }
  for (const name of terminals) {
    if (!generated.get(name)?.overridden) authored.add(name);
  }
  for (const name of authored) reserved.add(name);

  function descriptors(group, source, origin) {
    if (!group.providers.has(source)) group.providers.set(source, new Map());
    const origins = group.providers.get(source);
    if (!origins.has(origin)) origins.set(origin, {});
    return origins.get(origin);
  }

  function available({key, group}) {
    return !authored.has(key) && (key === group.base || !generated.has(key));
  }

  // Each accepted filename can be overridden independently, even after an
  // earlier override made two entries equal. At one spelling, the overlay
  // supplies a single descriptor and preserves the generated origin.
  function providerFor(entry) {
    const {group, key, retained, prior} = entry;
    const wasSuffix = key !== group.base;
    if (available(entry) && isOverride(key)) {
      const overrides = (group.overrides ??= new Map());
      if (!overrides.has(key)) overrides.set(key, new Map());
      const origins = overrides.get(key);
      const origin = prior ? identify(prior, 'original') : entry.origin;
      if (!origins.has(origin)) origins.set(origin, {wasSuffix, override: key});
      return origins.get(origin);
    }
    const {names} = retained;
    if (!names) return (retained.provider ??= {wasSuffix});
    if (!names.has(key)) names.set(key, {wasSuffix});
    return names.get(key);
  }

  function rememberOriginal(descriptors, token, provider) {
    const matches = (descriptors.originals ??= new Map());
    if (!matches.has(token)) matches.set(token, provider);
    else if (matches.get(token) !== provider) matches.set(token, null);
  }

  for (const {registry, entries} of carriers) {
    for (const entry of entries) {
      const {key, group, retained, source, record, prior} = entry;
      if (record?.base === undefined) continue;
      group.disambiguated = true;
      const provider = (entry.provider = providerFor(entry));
      if (
        provider.name === undefined &&
        available(entry) &&
        !occupied.has(key)
      ) {
        provider.name = key;
        occupied.add(key);
      }
      // An original can still arrive under its unallocated name. Match its
      // registration and retained descriptors before following the override.
      const initial =
        prior && descriptors(group, source, identify(prior, 'original'));
      for (const token of registrationsOf(
        record,
        generatedEntry(registry, key),
      )) {
        rememberOriginal(retained, token, provider);
        if (initial) rememberOriginal(initial, token, provider);
      }
    }
  }
  for (const {registry, entries, names} of carriers) {
    for (const entry of entries) {
      const {key, group, retained, record} = entry;
      const provider =
        entry.provider ||
        retained.originals?.get(generatedEntry(registry, key)) ||
        providerFor(entry);
      const base = group.base;
      if (provider.name === undefined) {
        let name = base;
        if (provider.wasSuffix || authored.has(base) || occupied.has(base)) {
          name = nextFragmentName(group, reserved, generated);
        }
        reserved.add(name);
        occupied.add(name);
        provider.name = name;
      }
      if (provider.name !== group.base) group.disambiguated = true;
      if (provider.name !== key) names.set(key, provider.name);
      // A caller can select the current filename between any two stages.
      // Preserve only spellings actually allocated to this provider.
      for (const prior of record?.previous || [])
        (provider.previous ??= new Set()).add(prior);
      if (key !== group.base && key !== provider.name)
        (provider.previous ??= new Set()).add(key);
      // A shared name alone is insufficient. Only entries grouped by
      // both descriptors contribute registrations to the same provider.
      const registrations = (provider.registrations ??= new Set());
      for (const token of registrationsOf(
        record,
        generatedEntry(registry, key),
      ))
        registrations.add(token);
      entry.provider = provider;
    }
  }
  return carriers;
}

function rememberOrigin(record, field, origins, key) {
  const descriptor = Object.getOwnPropertyDescriptor(origins, key);
  Object.defineProperty(
    record,
    field,
    Object.hasOwn(descriptor, 'value')
      ? {value: descriptor.value}
      : {get: descriptor.get && bindReader(descriptor.get, origins)},
  );
}

function compose(
  registries,
  overlay,
  authoredNames,
  active,
  readOrigins = originsOf,
) {
  const sources = merge();
  retainAuthoredInputs(registries, sources);
  const originsOut = sources[originsKey];
  const registryCopies = new Map([
    [sources, sources],
    [originsOut, originsOut],
  ]);
  const carrierNames = new Map();
  const allocations = new Map();
  const publishers = new Map();
  const overlayOrigins = readOrigins(overlay);
  const overrides = new Map();
  const identify = sourceEntryIdentities();
  const carriers = allocateNames(
    registries,
    overlay,
    overlayOrigins,
    authoredNames,
    identify,
    active,
    readOrigins,
  );
  for (const {registry, origins, entries, names} of carriers) {
    if (names.size) carrierNames.set(registry, names);
    copyEntries(sources, registry, names, true);
    retainPhysicalSources(sources, registry);
    copyEntries(
      originsOut,
      origins,
      names,
      true,
      true,
      physicalNames(registry),
    );
    for (const {key, group, prior, provider} of entries) {
      const name = names.get(key) ?? key;
      if (publishers.has(name)) continue;
      publishers.set(name, registry);
      if (provider.override && name !== provider.override)
        overrides.set(name, provider.override);
      rememberEntry(sources, name, generatedEntry(registry, key));
      // If this allocation changed the origin provider, its unprojected
      // original can still join this copy. Editing the retained origin revokes
      // the association without evaluating either provider.
      const original = prior || origins;
      const originalKey = prior ? 'original' : key;
      const projected =
        identify(original, originalKey) !== identify(originsOut, name);
      // Every projection accepts a provider, even before the first
      // collision. Only an allocated name gets priority in the next pass.
      const record = {registrations: provider.registrations};
      if (group.disambiguated || projected) record.base = group.base;
      if (provider.previous) record.previous = provider.previous;
      if (projected) {
        rememberOrigin(record, 'original', original, originalKey);
        rememberOrigin(record, 'retained', originsOut, name);
      }
      allocations.set(name, record);
    }
    registryCopies.set(registry, sources);
    if (origins) registryCopies.set(origins, originsOut);
  }
  // Assembly also owns references that arrived through a previous graph
  // copy. Their metadata and coordinates follow the live provider.
  for (const [alias, provider] of publishedAliases.get(registries) || []) {
    if (!provider || registries.has(alias) || !registries.has(provider))
      continue;
    registryCopies.set(alias, sources);
    const origins = readOrigins(alias);
    if (origins) registryCopies.set(origins, originsOut);
    if (carrierNames.has(provider))
      carrierNames.set(alias, carrierNames.get(provider));
  }
  if (overlay) {
    const names = carrierNames.get(overlay);
    overlaySources(sources, overlay, names);
    // A newly separated origin still has the explicit text of its input
    // key. Copy the bound reader lazily unless the new key has its own.
    for (const [name, base] of overrides)
      if (!Object.hasOwn(overlay, name) && !hasPhysicalSource(overlay, name))
        Object.defineProperty(
          sources,
          name,
          Object.getOwnPropertyDescriptor(sources, base),
        );
    const excluded = physicalNames(overlay);
    copyEntries(originsOut, overlayOrigins, names, false, true, excluded);
    for (const key of excluded || [])
      Reflect.deleteProperty(originsOut, names?.get(key) ?? key);
    // Active carrier allocations were just recomputed. Keep earlier ones
    // from the rest of the overlay as in a plain registry copy.
    if (!registries.has(overlay) || active)
      mergeAllocations(
        sources,
        allocations,
        overlay,
        overlayOrigins,
        publishers,
        registries.has(overlay) ? active : undefined,
      );
    // A diagnostic overlay supplies text. Only a registry bound to the AST
    // participates in graph copying, as recorded above for each publisher.
  }
  finishRegistry(sources, allocations, publishers, registries);
  return {sources, registryCopies, carrierNames};
}

// Finalize plain copies and allocated views from the same surviving entries.
// Extending a read-only map must preserve the same publisher relationships
// as extending its mutable counterpart.
function finishRegistry(sources, allocations, publishers, registries) {
  function discard(key) {
    Reflect.deleteProperty(sources[originsKey], key);
    allocations.delete(key);
    publishers.delete(key);
    forgetScalarInput(sources, key);
  }
  for (const key of physicalNames(sources) || []) discard(key);
  if (allocations.size)
    Object.defineProperty(sources, allocationsKey, {value: allocations});
  // Only retained registrations identify the generated publisher. A
  // duplicate can lose to an earlier entry, an overlay or a physical file.
  // Every descriptor still participates in the live equivalence check.
  const retained = publishers.size ? publishers.values() : registries.values();
  const families = new Set(retained.map(registryFamily));
  if (families.size === 1) {
    const [family] = families;
    assignFamily(sources, family);
  } else if (publishers.size) {
    const contributors = [...new Set([...families].flatMap(sourceFamilies))];
    for (const family of contributors) family.copied = true;
    assignFamily(sources, {contributors});
  }
}

module.exports = {
  bindGeneratedSource,
  isGeneratedBinding,
  bindReader,
  compose,
  copyEntries,
  copySourceIdentities,
  declarationUse,
  isTerminal,
  rememberTerminal,
  entryFilename,
  filterInputLocation,
  hasGeneratedToken,
  hasPhysicalSource,
  hasSourceBinding,
  inheritAuthoredInputs,
  inheritGeneratedLocation,
  lazySourceRevisions,
  lookup,
  markChanged,
  markDeclarationPath,
  markPhysicalSource,
  merge,
  originsOf,
  preparePhysicalSources,
  publishAuthoredInput,
  remapScalarBody,
  rememberFilterInput,
  rememberGeneratedLocation,
  localFilename,
  projectLocation,
  rememberPhysicalLocation,
  reserveFilename,
  savedScalarBody,
  scalarBodyCarrier,
  sourceContext,
  sourceOrigin,
  trackCarriers,
  trackFilenames,
  trackLocations,
};
