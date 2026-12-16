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
const generatedProviders = (revisions.generatedProviders ??= new WeakMap());
const generatedLocations = (revisions.generatedLocations ??= new WeakMap());
const terminalOrigins = (revisions.terminalOrigins ??= new WeakMap());
const syntaxCopies = (revisions.syntaxCopies ??= new WeakMap());
const syntaxOwners = (revisions.syntaxOwners ??= new WeakMap());
const publishedAliases = new WeakMap();

// An ownership copy can outlive the filtering call that made it. A token
// relates the copies without retaining either graph or publishing a map.
// Index each publisher and reference under this stable identity from the
// start. Its first ownership copy can be created by a later callback.
function syntaxFamily(registry) {
  if (!syntaxCopies.has(registry)) syntaxCopies.set(registry, {});
  return syntaxCopies.get(registry);
}

function assignFamily(copy, family) {
  family.copied = true;
  syntaxCopies.set(copy, family);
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

// A late syntax fragment can introduce a real filename already used by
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
  const initial = (syntaxFamily(registry).entries ??= new Map());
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

function localRegistration(registry, scope, key, identify, readOrigins) {
  const parent = scope.registry;
  const primary = generatedToken(parent, key, readOrigins);
  if (!primary || !scope.enclosing.has(key)) return;
  const tokens =
    scope.enclosing.get(key) ??
    registrationsOf(allocationRecords(parent)?.get(key), primary);
  const source = identify(parent, key);
  const origin = registrationOrigin(parent, key, identify, readOrigins);
  let match;
  for (const token of tokens) {
    // A detached Block identifies a contributor. Only the live publisher
    // can confirm its registration at the selected name.
    if (
      token !== primary &&
      !hasGeneratedToken(parent, key, token, readOrigins)
    )
      continue;
    for (const name of registrationNames(registry, token)) {
      if (match?.name !== name) {
        if (
          identify(registry, name) !== source ||
          !isGeneratedFilename(registry, name, readOrigins) ||
          registrationOrigin(registry, name, identify, readOrigins) !== origin
        )
          continue;
        if (match) return;
        match = {name, tokens: new Set()};
      }
      // Several registrations may prove the same name. Only their
      // intersection with this map can carry on to another private scope.
      match.tokens.add(token);
    }
  }
  return match;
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
  const projected = parent.names?.get(key) ?? key;
  if (parent.enclosing.has(projected))
    return (
      localRegistration(binding, parent, projected, identify, readOrigins)
        ?.name !== key
    );
  // A sibling can occupy a declaration's spelling after its parent
  // moved. That entry is outside the enclosing path.
  return (
    !carrier && isGeneratedFilename(parent.registry, projected, readOrigins)
  );
}

// Before the first projection the generation itself assigned the name.
// A later projection may only move that occurrence from its assigned name.
function assignedName(location, token) {
  return location?.token === token && location.allocation
    ? location.filename
    : generatedProviders.get(token)?.filename;
}

// A Block can be off-tree while its registry acquires a local name. Index
// registrations in both directions. Entries can still be masked or edited
// through a public registry, so check the descriptors at acceptance time.
function generatedAllocation(block, registry, token, filename, readOrigins) {
  const entries = generatedEntries.get(registry);
  if (!entries || !filename) return;
  const records = allocationRecords(registry);
  const location = generatedLocations.get(block);
  const allocation = location?.token === token && location.allocation;
  // The receiving registry may never have seen this occurrence's local
  // name. Trust the assigned spelling only while the field still has it.
  const assigned = assignedName(location, token);
  if (assigned && assigned !== filename) return;
  // An unprojected occurrence starts at its registration token. From
  // there every projection has the same current and predecessor checks.
  const identity = allocation || token;
  const identify = sourceEntryIdentities();
  const origins = readOrigins(registry);
  let selected;
  let ambiguous = false;
  let restored = false;
  for (const name of registrationNames(registry, token)) {
    if (!isGeneratedFilename(registry, name, readOrigins)) continue;
    const record = records?.get(name);
    if (
      !assigned &&
      filename !== name &&
      record?.base !== filename &&
      !record?.previous?.has(filename)
    )
      continue;
    // An original occurrence can still use its own unprojected map.
    if (!allocation && !record && name === filename) return {name, identity};
    const contributor = record?.registrations.get(token);
    const current = contributor
      ? contributor.identities.has(identity)
      : identity === token;
    const provider = record?.provider ?? generatedProviders.get(token);
    if (current && sameProvider(provider, registry, origins, name, identify))
      return {name, identity};
    const prior = contributor?.predecessors?.get(identity);
    if (!prior) continue;
    // Prefer a restoration of the accepted pair to any number of forks.
    // A unique override is a fallback only while its own provider is live.
    if (sameProvider(prior.provider, registry, origins, name, identify)) {
      if (!restored) {
        restored = true;
        selected = undefined;
        ambiguous = false;
      }
    } else if (
      restored ||
      !sameProvider(prior.guard ?? provider, registry, origins, name, identify)
    )
      continue;
    if (selected !== undefined) ambiguous = true;
    // An exact restoration and a restored guard both prove the returning
    // occurrence. Only a live successor establishes a new identity.
    selected = {
      name,
      identity:
        restored || prior.guard
          ? identity
          : contributor.identities.values().next().value,
    };
  }
  if (!ambiguous) return selected;
}

function sameSourceEntry(provider, registry, name, identify) {
  return (
    Object.hasOwn(provider, 'source') === Object.hasOwn(registry, name) &&
    (!Object.hasOwn(provider, 'source') ||
      identify(provider, 'source') === identify(registry, name))
  );
}

function sameProvider(provider, registry, origins, name, identify) {
  return (
    provider &&
    sameSourceEntry(provider, registry, name, identify) &&
    identify(provider, 'origin') === identify(origins, name)
  );
}

function generatedLocation(block, token, remember) {
  let location = generatedLocations.get(block);
  if (!location) generatedLocations.set(block, (location = {}));
  remember?.(location);
  if (location.token !== token) {
    location.token = token;
    delete location.allocation;
    delete location.filename;
    delete location.binding;
  }
  return location;
}

// A compiler-selected map can belong to a Block or identify a declaration
// waiting for its own publisher. Replacing the map or rewriting the
// occurrence ends the association.
function bindGeneratedSource(block, registry, remember) {
  const token = Object.getOwnPropertyDescriptor(block, generatedOutput)?.value;
  generatedLocation(block, token, remember).binding = new WeakSet([registry]);
}

function isGeneratedBinding(block, registry) {
  const location = generatedLocations.get(block);
  return (
    location?.binding?.has(registry) &&
    location.token ===
      Object.getOwnPropertyDescriptor(block, generatedOutput)?.value
  );
}

// A concrete occurrence already projected into this allocation has stronger
// evidence than the provider it had when first generated. Keep that evidence
// even for an unchanged spelling, without keeping the source graph alive.
function acceptGeneratedAllocation(
  block,
  registry,
  filename,
  remember,
  original,
  verifiedIdentity,
  readOrigins = originsOf,
) {
  const token = Object.getOwnPropertyDescriptor(block, generatedOutput)?.value;
  const contributor = allocationRecords(registry)
    ?.get(filename)
    ?.registrations.get(token);
  if (!contributor && !generatedLocations.get(block)?.allocation) return;
  if (!token || !hasGeneratedToken(registry, filename, token, readOrigins))
    return;
  // Divergent copies of one registration can have different names in
  // this same map. A caller edit to another copy's name is not a projection.
  if (assignedName(generatedLocations.get(block), token) !== original) return;
  const location = generatedLocation(block, token, remember);
  // Returning to the unprojected publisher also restores its local name.
  location.filename = filename;
  if (!contributor) return;
  // Syntax selection already compared all competing descriptors. A
  // projection of a resident Block instead starts at its assigned name.
  if (verifiedIdentity) {
    location.allocation = verifiedIdentity;
    return;
  }
  const identity = location.allocation || token;
  const {identities, predecessors} = contributor;
  // A restored descriptor can revive a detached identity directly.
  const prior = predecessors?.get(identity);
  if (
    identities.has(identity) ||
    (prior &&
      sameProvider(
        prior.provider,
        registry,
        readOrigins(registry),
        filename,
        sourceEntryIdentities(),
      ))
  )
    location.allocation = identity;
  else location.allocation = identities.values().next().value;
}

function copySourceIdentities(copy, original, isRegistry, binding) {
  copyScalarInputs(copy, original);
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
  if (isRegistry || syntaxCopies.get(original)?.copied)
    assignFamily(copy, syntaxFamily(original));
  // The declaration and its privately owned metadata can be cloned between
  // filter passes. Preserve the boundary without holding any graph alive.
  if (syntaxOwners.has(original))
    syntaxOwners.set(copy, syntaxOwners.get(original));
  const entries = terminalOrigins.get(original);
  if (entries) terminalOrigins.set(copy, new Map(entries));
}

function markChanged(registry) {
  revisions.byRegistry.set(registry, ++revisions.current);
  // Editing either side can invalidate a match or make a different copy
  // eligible. Track this on the shared token without retaining the copies.
  const family = syntaxCopies.get(registry);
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

// Syntax preflight can materialize the edge to the origin table. Plan
// against the same table the owned graph will carry. Entries within that
// table remain live, as do later lookups after the candidate is accepted.
function originsOf(registry, fields, fallback) {
  const captured = fields?.get(registry);
  if (captured?.has(originsKey)) return captured.get(originsKey);
  if (fallback) return fallback(registry);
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

function copyRegistry(registries, retain, readOrigins = originsOf) {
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
  finishRegistry(sources, allocations, publishers, registries, retain);
  return sources;
}

// Fresh syntax keeps authored providers and the registrations on its
// enclosing path. Other generated names cannot supply these new inputs.
function syntaxRegistry(
  registry,
  enclosing,
  independent,
  overlay,
  readOrigins,
) {
  const local = copyRegistry(
    [registry],
    (name) => enclosing.has(name) && !independent.has(name),
    readOrigins,
  );
  // Keep explicit text for new authored inputs even if no subsequent
  // filter generates source.
  if (overlay && overlay !== registry)
    for (const name of independent) {
      const entry = Object.getOwnPropertyDescriptor(overlay, name);
      if (!entry) continue;
      if (entry.get) entry.get = bindReader(entry.get, overlay);
      Object.defineProperty(local, name, entry);
    }
  return local;
}

// An ordinary descendant can still cite an outer generation. An inner
// occurrence resolves its own key first, shadowing an outer substitution
// at the same spelling. Saved scalar inputs follow the same projection.
function generatedSubstitutions(inherited, key, verified, registry) {
  if (verified === key && !inherited?.has(key)) return inherited;
  const names = new Map(inherited);
  const inputs = new Map(scalarInputs.get(inherited));
  inputs.delete(key);
  if (verified === key) names.delete(key);
  else {
    names.set(key, verified);
    const tokens = scalarInputs.get(registry)?.get(verified);
    if (tokens) inputs.set(key, tokens);
  }
  if (inputs.size) scalarInputs.set(names, inputs);
  return names;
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

// Both a rollback and a private syntax scope remove the registration.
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
  const copy = copyRegistry([registry], undefined, readOrigins);
  assignFamily(copy, {
    contributors: sourceFamilies(syntaxFamily(registry)),
    privateReference: true,
  });
  return copy;
}

// Related copies can be edited independently. Compare source and origin
// descriptors without reading either provider, including a copied reader's
// original receiver. Physical refreshes can also remove the text entirely.
function equivalentSources(left, right, restricted, readOrigins) {
  const identify = sourceEntryIdentities();
  const family = syntaxCopies.get(left);
  const sameFamily = family === syntaxCopies.get(right);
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

// A retained Block publishes a registry. A generated declaration can
// identify that registry after moving, but cannot republish a removed map.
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
  function match(registry, family, restricted, candidate) {
    const cache = candidate?.aliases || aliases;
    const selected = observe(() =>
      family
        .values()
        .find((published) =>
          equivalentSources(
            registry,
            published,
            restricted,
            candidate?.readOrigins || readOrigins,
          ),
        ),
    );
    if (!cache.has(registry)) {
      if (!candidate) queries.add(syntaxFamily(registry), registry);
      cache.set(registry, new Map());
    }
    cache.get(registry).set(restricted, selected);
    return selected;
  }
  function invalidate(family) {
    for (const alias of queries.get(family) || []) {
      aliases.delete(alias);
      queries.delete(syntaxFamily(alias), alias);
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
      const family = syntaxCopies.get(alias);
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
      if (carrier !== owners.get(record)) changed.add(syntaxFamily(registry));
    }
    for (const family of changed) refresh?.(family);
  }
  function publisher(registry, restricted = false, candidate) {
    synchronize();
    if (registries.has(registry)) return registry;
    const matches = (candidate?.aliases || aliases).get(registry);
    if (matches?.has(restricted)) return matches.get(restricted);
    const family = families.get(syntaxCopies.get(registry));
    if (!family) return;
    return match(registry, family, restricted, candidate);
  }
  function publish(registry) {
    if (registries.has(registry)) return;
    registries.add(registry);
    const family = syntaxFamily(registry);
    invalidate(family);
    families.add(family, registry);
  }
  function withdraw(registry) {
    registries.delete(registry);
    const family = syntaxFamily(registry);
    families.delete(family, registry);
    invalidate(family);
  }
  const entries = [];
  const expanded = new WeakMap();
  const paths = new WeakMap();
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
    const enclosing = new Map();
    for (let outer = path; outer?.token; outer = outer.parent) {
      if (!Object.hasOwn(outer, 'key'))
        outer.key = read(outer.record, 'filename', outer.fields);
      if (outer.key !== key) continue;
      enclosing.set(key, [outer.token]);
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
  function declarationPublisher(record, registry, parent, key, candidate) {
    if (!registry) return;
    if (
      isGeneratedBinding(record, registry) ||
      (parent?.waiting &&
        requiresPublisher(parent.waiting, generatedEntry(registry, key)))
    )
      return publisher(registry, true, candidate) || independentInput;
    return publisher(registry, false, candidate);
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
    if (role === 'Block') return roots.get(record);
    if (role === 'Mixin') return referenceFor(record, references.get(record));
  }
  // An ordinary publisher introduces a boundary even if all its generated
  // outputs are siblings. Ordinary descendants share the same path. Keep
  // the accepted fields of each generated Block for a later declaration.
  function childPath(record, role, parent, fields, own) {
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
        (role === 'Block' && !isGeneratedBinding(record, own)))
    ) {
      const scopes = (waiting || unrestricted).boundaries;
      if (!scopes.has(own)) scopes.set(own, {registry: own, waiting});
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
    if (role === 'Block') return roots.get(record);
    if (role === 'Mixin' && roots.get(record))
      return referenceFor(record, declarationPath(record, parent, fields));
  }
  function pathFor(record, role, parent, fields) {
    if (role !== 'Block' && role !== 'Mixin') return parent;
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
    publisher,
    declarationPublisher,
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
    atFailure: (frame, fields) => framePath(frame, fields)?.registry,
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
          // The replay below visits ordinary children once per publisher.
          // A nested root there has a fixed source even on a skipped path.
          // Only a bound declaration can need the exact enclosing path.
          if (entry.hasDeclaration) {
            if (!templates.has(entry.node))
              templates.set(entry.node, {paths: new Map()});
            templates.get(entry.node).paths.set(parent, path);
          } else if (own) templates.set(entry.node, {site: path});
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
        yield [entry, carrier];
        const children = entry.reused
          ? entry.reusedFrom?.children
          : entry.children;
        if (!children) continue;
        // A shared subtree can have many incoming edges. Expand its accepted
        // children once per relevant source context, even across diamonds.
        const seen = entry.hasDeclaration
          ? (file.seen ??= new WeakMap())
          : ordinary;
        const context = entry.hasDeclaration ? path : carrier;
        if (!seen.has(children)) seen.set(children, new Set());
        const contexts = seen.get(children);
        if (contexts.has(context)) continue;
        contexts.add(context);
        for (const child of children)
          pending.push({entry: child, parent: path, file});
      }
    },
    add(record, role, parent, fields, local) {
      // Mixin parameter descriptors have no source-location schema.
      if (role === 'MixinParameter') return;
      let own;
      let path = paths.get(parent);
      // Blocks and declarations both use their effective binding. A
      // validator may already have accepted an inherited or removed edge.
      if (role === 'Block' || role === 'Mixin') {
        if (!roots.has(record))
          roots.set(record, read(record, registryKey, fields));
        if (role === 'Mixin') {
          const reference = declarationPath(record, path, fields);
          references.set(record, reference);
          if (refresh && reference) localReferences.add(record);
          else localReferences.delete(record);
        }
        own = rootFor(record, role);
        if (role === 'Block' && own) publish(own);
        // Assembly can give an implicit document its first map. Carry
        // the root's accepted identity into that composition even if a
        // former publisher left an empty registry field on the Block.
        if (role === 'Block' && !own && !parent && !owners.size) {
          const implicit = implicitInputs.get(record);
          if (implicit) implicitInputs.set(registries, implicit);
        }
      }
      const effective = own || local || owners.get(parent) || fallback;
      path = childPath(record, role, path, fields, own || local);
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
        return occurrenceSource(record, role, path, fields) || path?.registry;
      }
      const own = rootFor(record, 'Mixin');
      if (own) return own;
      return owners.get(parent || record);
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
  onOrigins,
) {
  // The table edge is part of this observation. Its filename entries stay
  // live and are compared by descriptor. A callback or compiler write can
  // replace the table before the next observation.
  let tables, previewFields;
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
      // A syntax failure may already have materialized this table.
      const captured = previewFields?.get(registry);
      const descriptor = captured?.has(originsKey)
        ? {value: captured.get(originsKey)}
        : Object.getOwnPropertyDescriptor(registry, originsKey);
      entry = {
        revision,
        present: descriptor !== undefined,
        getter: descriptor?.get,
      };
      if (!entry.getter) entry.table = descriptor?.value;
      (tables ??= new WeakMap()).set(registry, entry);
      // Ownership can share the accepted table with syntax metadata as
      // soon as it is known. A lazy provider stays unread until needed.
      if (entry.table) onOrigins?.(registry, entry.table);
    }
    return entry;
  }
  function readOrigins(registry) {
    const entry = captureOrigins(registry);
    if (entry?.getter && !Object.hasOwn(entry, 'table')) {
      entry.table = Reflect.apply(entry.getter, registry, []);
      originReads++;
      if (entry.table) onOrigins?.(registry, entry.table);
    }
    return entry?.table;
  }
  // Input attribution uses the accepted table. Registration must write
  // through the edge still present after that lookup. A caller can remove
  // it or supply a different table, even from an origin entry getter.
  function registrationDestination(registry) {
    const entry = captureOrigins(registry);
    let table = readOrigins(registry);
    let descriptor = Object.getOwnPropertyDescriptor(registry, originsKey);
    if (descriptor?.get && descriptor.get !== entry.getter) {
      // Only a new provider needs a read. It can in turn replace itself.
      const seen = new Map([[entry.getter, table]]);
      while (descriptor?.get && !seen.has(descriptor.get)) {
        table = Reflect.apply(descriptor.get, registry, []);
        seen.set(descriptor.get, table);
        descriptor = Object.getOwnPropertyDescriptor(registry, originsKey);
      }
      if (descriptor?.get) table = seen.get(descriptor.get);
    }
    if (descriptor && !descriptor.get) table = descriptor.value;
    // A provider can also make the outer registry read-only. Copy the
    // table it left attached, without evaluating the provider again.
    if (!Object.isExtensible(registry)) {
      registry = copyRegistry([registry], undefined, () => table);
      descriptor = Object.getOwnPropertyDescriptor(registry, originsKey);
      table = descriptor.value;
    }
    return {registry, descriptor, table};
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

  // A Block owns its registry for as long as the Block survives. A moved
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
      if (!carriers.add(record, role, parent, entry.fields, entry.local))
        continue;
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
      if (role === 'Block' && registry && unpublish(record, registry))
        removed.add(registry);
      if (entry.reference) references.get(entry.reference).delete(entry);
      deferred.delete(record);
      // The same record can return through a later syntax callback with a
      // different registry. Its next attachment must capture that provider.
      carriers.forget(record);
      pending.delete(entry);
      release(entry);
    }
    for (const registry of removed) refresh(syntaxFamily(registry));
  }

  function add(record, role, parent, fields, trackFilename = true) {
    if (role === 'MixinParameter') return;
    const seen = carriers.owners.has(record);
    const previous = carriers.owners.get(record);
    carriers.add(record, role, parent, fields);
    const carrier = carriers.owners.get(record);
    if (role === 'Block' || role === 'Mixin') {
      const registry = carriers.roots.get(record);
      if (registry) exposed.add(registry);
      captureOrigins(registry);
    }
    if (role === 'Block' && carrier && carriers.roots.get(record)) {
      if (!publishers.has(carrier)) {
        publishers.set(carrier, new Set());
        refresh(syntaxFamily(carrier));
      }
      publishers.get(carrier).add(record);
    }
    if (
      trackFilename &&
      (!seen || previous !== carrier || edges.get(record)?.role !== role)
    ) {
      const own = carriers.rootFor(record, role);
      const registry = role === 'Mixin' && carriers.roots.get(record);
      const reference = registry && syntaxFamily(registry);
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
      reserve(entry, filenameOf(entry), carrier || options.sources);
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

  function sources(filename, carrier, preview) {
    // Syntax output can introduce an independent input after a filter has
    // already generated the same name. Include that output in allocation
    // even when the input's original registry was consumed.
    if (
      !(preview || carriers.registries).size &&
      !(generated.size && carrier === independentInput)
    )
      return {sources: options.sources};
    reserveAuthoredNames();
    // A diagnostic can precede acceptance. Its lookup must not leave a
    // permanent claim after the corresponding occurrence is consumed.
    const lookup = {};
    reserve(lookup, filename, carrier || options.sources);
    let result;
    if (preview) {
      result = displaySources(preview);
    } else {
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
      result = view;
    }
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

  function afterCallback(fields) {
    tables = undefined;
    previewFields = fields;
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
      let preview;
      if (prepare) ({carrier, coordinates, preview} = prepare());
      const original = coordinates.filename;
      view = sources(original, carrier, preview);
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

  // Resolve each candidate occurrence before projecting coordinates or
  // publishing bindings. Validation can use the same selection on a partial
  // path without mutating the candidate or advancing the live transaction.
  function syntaxScopes(invocation, completed, fields) {
    const inherited = carriers.owners.get(invocation);
    // A candidate can have an accepted origin table that differs from the
    // caller's current map. Keep these matches local to this admission.
    const tableOf = fields
      ? (registry) => originsOf(registry, fields, readOrigins)
      : readOrigins;
    const candidate = fields && {readOrigins: tableOf, aliases: new Map()};
    let identify;

    // A generated Block identifies its own contributor. An ordinary
    // coordinate can cite the whole allocation, but cannot widen a more
    // specific enclosing registration with the same spelling.
    function enclose(scope, key, token) {
      if (token) scope.enclosing.set(key, [token]);
      else if (!scope.enclosing.has(key)) scope.enclosing.set(key, undefined);
    }

    // A caller-supplied publisher starts its own path. A compiler-installed
    // map can carry enclosing registrations under their own local names.
    // The same rule applies to an already attached ancestor and to a new
    // occurrence within the candidate.
    function inherit(parent, registry) {
      if (registry === parent.registry)
        return {
          registry,
          enclosing: new Map(parent.enclosing),
          names: parent.names,
        };
      const enclosing = new Map();
      const local = new Map();
      identify ??= sourceEntryIdentities();
      for (const key of parent.enclosing.keys()) {
        const match = localRegistration(
          registry,
          parent,
          key,
          identify,
          tableOf,
        );
        if (!match) continue;
        const {name, tokens} = match;
        const known = enclosing.get(name);
        if (known) {
          for (const token of tokens) known.add(token);
        } else enclosing.set(name, tokens);
        local.set(key, name);
      }
      let names;
      function translate(from, to) {
        if (
          from === to ||
          Object.hasOwn(registry, from) ||
          isGeneratedFilename(registry, from, tableOf) ||
          hasPhysicalSource(registry, from)
        )
          return;
        names = generatedSubstitutions(names, from, to, registry);
      }
      for (const [key, name] of local) translate(key, name);
      for (const [key, name] of parent.names || [])
        if (local.has(name)) translate(key, local.get(name));
      return {registry, enclosing, names};
    }

    function invocationScope() {
      const current = inherited || options.sources;
      const captured = fields?.get(current);
      // Planning a scope needs only the accepted presence of a table.
      // A getter can remove itself while providing that same table.
      const hasOrigins = captured?.has(originsKey)
        ? captured.get(originsKey)
        : captureOrigins(current)?.present;
      if (!hasOrigins) return {registry: current, enclosing: new Map()};
      const path = [];
      for (
        let edge = edges.get(invocation);
        edge;
        edge = edges.get(edge.parent)
      ) {
        if (
          edge.record !== invocation &&
          edge.role !== 'Block' &&
          edge.role !== 'Mixin'
        )
          continue;
        path.push(edge);
        if (edge.role === 'Block') {
          const own = carriers.rootFor(edge.record, edge.role);
          if (own && !isGeneratedBinding(edge.record, own)) break;
        }
      }
      let scope;
      while (path.length) {
        const edge = path.pop();
        const registry = carriers.owners.get(edge.record) || options.sources;
        if (!scope || (edge.role === 'Mixin' && scope.registry !== registry))
          scope = {registry, enclosing: new Map()};
        else if (scope.registry !== registry) scope = inherit(scope, registry);
        const key = filenameOf(edge);
        const token =
          edge.role === 'Block' &&
          Object.getOwnPropertyDescriptor(edge.record, generatedOutput)?.value;
        enclose(scope, key, token);
      }
      return scope;
    }

    const outer = invocationScope();
    outer.waiting = carriers.waitingFor(invocation);
    const scopes = [outer];
    const owners = new Map();

    function declarationPublisher(record, registry, parent, key) {
      return carriers.declarationPublisher(
        record,
        registry,
        owners.get(parent) || outer,
        key,
        candidate,
      );
    }

    function select(
      record,
      role,
      parentRecord,
      key,
      binding = carriers.roots.get(record),
      // The syntax path can verify a rename that ordinary attachment
      // could not. Start with the publisher, then check the projected key.
      carrier = role === 'Mixin'
        ? declarationPublisher(record, binding, parentRecord, key)
        : carriers.rootFor(record, role),
    ) {
      if (role === 'MixinParameter') return;
      const parent = owners.get(parentRecord) || outer;
      const token =
        role === 'Block' &&
        Object.getOwnPropertyDescriptor(record, generatedOutput)?.value;
      let scope = parent;
      // The body's incoming edge starts a new scope even when its node
      // is a single Filter or Tag. Attributes stay with the declaration.
      const body =
        parent.reference &&
        parent.record === parentRecord &&
        role !== 'Attribute';
      // A declaration's enclosing registration matters even when no
      // coordinate changes. A whole-map alias can identify the primary
      // contributor while this Block belongs to another one.
      const separate =
        role === 'Mixin' &&
        binding &&
        (carrier === independentInput ||
          separateDeclaration(
            binding,
            carrier,
            parent,
            key,
            (identify ??= sourceEntryIdentities()),
            tableOf,
          ));
      if (separate) carrier = independentInput;
      if (carrier || token || body) {
        const registry = carrier || parent.registry;
        const reference = role === 'Mixin' && !!carrier;
        const publisher =
          carrier && !reference && !isGeneratedBinding(record, carrier);
        const verified =
          token && generatedAllocation(record, registry, token, key, tableOf);
        // A caller-supplied map owns the subtree. A compiler-installed
        // binding establishes only its verified registrations.
        if (!carrier && !verified && parent.publisher) {
          owners.set(record, parent);
          return parent;
        }
        scope =
          publisher || (reference && registry !== parent.registry)
            ? {registry, enclosing: new Map()}
            : inherit(parent, registry);
        Object.assign(scope, {
          record,
          parent,
          carrier,
          publisher,
          reference,
          original: key,
          separate,
          verified,
          directBody: body && role !== 'Block',
        });
        scopes.push(scope);
        scope.waiting = separate
          ? carriers.requireRegistration(parent.waiting, binding, key)
          : parent.waiting;
        if (verified) {
          scope.names = generatedSubstitutions(
            scope.names,
            key,
            verified.name,
            registry,
          );
          enclose(scope, verified.name, token);
        } else if (token) {
          scope.names = undefined;
          // This occurrence failed verification. It cannot widen the
          // enclosing registration to every contributor at this spelling.
          scope.enclosing.set(key, []);
        }
        if (reference) enclose(scope, scope.names?.get(key) ?? key);
      }
      owners.set(record, scope);
      const filename = scope.names?.get(key) ?? key;
      if (
        scope.publisher ||
        scope.reference ||
        !filename ||
        (scope === outer && !inherited && !completed.has(filename)) ||
        !isGeneratedFilename(scope.registry, filename, tableOf)
      )
        return scope;
      // Ordinary coordinates can refer to an enclosing output. A separate
      // generated occurrence must prove its own registration even when it
      // happens to have exactly its parent's local filename.
      if (token ? !scope.verified : !scope.enclosing.has(filename))
        (scope.independent ??= new Set()).add(filename);
      return scope;
    }

    function localize() {
      for (const scope of scopes) {
        const {registry, independent, parent} = scope;
        scope.local = registry;
        if (independent) {
          scope.local = syntaxRegistry(
            registry,
            scope.enclosing,
            independent,
            overlay,
            tableOf,
          );
        } else if (parent && !scope.verified && !scope.carrier) {
          scope.local = parent.local;
        }
        // A waiting declaration changes the carrier just like a private
        // Block, but has no source map to publish in a preflight preview.
        scope.isolated =
          scope.local !== registry || scope.local === independentInput;
      }
    }
    return {
      outer,
      scopes,
      owners,
      select,
      localize,
      declarationPublisher,
      tableOf,
    };
  }

  return {
    add,
    // An absent declaration publisher can return after this candidate has
    // already adopted a new spelling. Transfer the reference and all its
    // aliases together, only for a verified enclosing registration.
    projectedDeclarations(
      invocation,
      records,
      parents,
      fields,
      {incoming, roots},
      completed,
    ) {
      // Admission keeps its own matches and scope decisions. Rebuild them
      // together if a publisher was first observed during this plan.
      return observe(() => {
        const {select, declarationPublisher, tableOf} = syntaxScopes(
          invocation,
          completed,
          fields,
        );
        const declarations = new Map();
        const isolated = new Map();
        const identify = sourceEntryIdentities();
        for (const [record, role] of records) {
          if (role === 'MixinParameter') continue;
          const registry = roots.get(record);
          const key = read(record, 'filename', fields);
          const parent = parents.get(record);
          const carrier =
            registry &&
            (incoming.has(registry)
              ? registry
              : declarationPublisher(record, registry, parent, key));
          const scope = select(record, role, parent, key, registry, carrier);
          if (role !== 'Mixin' || !registry || carrier === registry) continue;
          const name = scope.names?.get(key) ?? key;
          let target = carrier === independentInput ? undefined : carrier;
          if (scope.separate && target) {
            if (!isolated.has(registry))
              isolated.set(registry, privateReference(registry, tableOf));
            target = isolated.get(registry);
          } else if (
            !carrier &&
            (carriers.registries.has(scope.registry) ||
              incoming.has(scope.registry)) &&
            localRegistration(registry, scope, name, identify, tableOf)
              ?.name === key
          )
            target = scope.registry;
          // A missing match is also a decision. Preserve each occurrence
          // until we know whether every reference agrees on the same map.
          if (!declarations.has(registry))
            declarations.set(registry, new Map());
          const groups = declarations.get(registry);
          if (!groups.has(target)) groups.set(target, []);
          groups.get(target).push(record);
        }
        return declarations;
      });
    },
    addSyntax(records, parents, fields) {
      for (const [record, role] of records)
        add(record, role, parents.get(record), fields);
    },
    // A validation charge can precede registration of the current node.
    // Classify the available prefix and that last edge together, without
    // projecting names or publishing private maps onto the rejected tree.
    preflightSyntax(record, coordinates, parent, candidate) {
      return location(coordinates, undefined, () => {
        const {invocation, records, parents, fields, project, completed} =
          candidate;
        // Only a failed charge requests this preview. Use the same accepted
        // prefix for carrier indexing, declaration selection and display.
        candidate.retain();
        afterCallback(fields);
        const before = originReads;
        this.addSyntax(records, parents, fields);
        let role = records.get(record);
        if (
          !role &&
          (registryKey in record || Object.hasOwn(record, generatedOutput))
        ) {
          role = read(record, 'type', fields);
          add(record, role, parent, fields, false);
        }
        // Indexing a later reference can change whether this child inherits
        // the invocation's coordinates. Resolve that before projecting it.
        if (before !== originReads) refreshEntries();
        const carrier = carriers.atCharge(record, parent);
        const current = project(coordinates, carrier);
        const {owners, select, localize} = syntaxScopes(
          invocation,
          completed,
          fields,
        );
        for (const [node, type] of records) {
          if (type === 'MixinParameter') continue;
          const edge = edges.get(node);
          const {filename} = project(
            {filename: filenameOf(edge)},
            carriers.owners.get(node),
          );
          const scope = select(node, type, edge.parent, filename);
          edge.filename = scope.names?.get(filename) ?? filename;
        }
        const scope =
          owners.get(record) ?? select(record, role, parent, current.filename);
        localize();
        // Compose the visible publishers with the private maps that would
        // own the accepted prefix. Keep these display names out of the cache
        // and leave the caller's bindings unpublished.
        let preview;
        for (const [node, owner] of owners) {
          carriers.owners.set(node, owner.local);
          if (owner.isolated && owner.local !== independentInput)
            (preview ??= new Set(carriers.registries)).add(owner.local);
        }
        if (preview) {
          for (const [registry, blocks] of publishers) {
            if (
              [...blocks].every((block) => {
                const owner = owners.get(block);
                return owner && owner.local !== registry;
              })
            )
              preview.delete(registry);
          }
        }
        current.filename =
          scope.names?.get(current.filename) ?? current.filename;
        return {
          coordinates: current,
          preview,
          carrier: scope.local,
        };
      });
    },
    consume(record) {
      const entry = edges.get(record);
      if (entry) consume([entry]);
    },
    // A rewrite keeps the invocation and replaces all its outgoing edges.
    // Retire the old inputs before registering any children of the result,
    // even when rollback requires keeping the actual fields until commit.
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
    registrationDestination,
    dependsOnPublisher(record) {
      return deferred.has(record);
    },
    // Exact references need no projection. For related maps each
    // declaration first has to agree with its enclosing registration.
    publisher(registry) {
      if (carriers.registries.has(registry)) return registry;
    },
    get owners() {
      return carriers.owners;
    },
    roots: carriers.roots,
    // Generated declarations receive their source binding after validation.
    bindDeclaration(record, registry) {
      carriers.roots.set(record, registry);
      exposed.add(registry);
    },
    rootFor: carriers.rootFor,
    pathFor: carriers.pathFor,
    atFailure(frame, fields) {
      refreshEntries();
      return carriers.atFailure(frame, fields);
    },
    sources,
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
    // Cache invalidation includes rollbacks. Only committed physical writes
    // and clears require a retained root to adopt a new overlay.
    physicalOverlayChanged() {
      return publications.get(overlay) !== initialPublication;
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
    // Classify each accepted occurrence before publishing any new maps.
    // A generated Block identifies just its own registration. Only a real
    // publisher introduces a complete registry for the incoming subtree.
    syntaxSources(
      invocation,
      records,
      completed,
      {project, publish, remember},
    ) {
      const {outer, scopes, owners, select, localize} = syntaxScopes(
        invocation,
        completed,
      );
      for (const [record, role] of records) {
        if (role === 'MixinParameter') continue;
        const edge = edges.get(record);
        const scope = select(record, role, edge.parent, record.filename);
        if (scope.names) {
          project(record, role, scope.names);
          edge.filename = record.filename;
          pending.add(edge);
        }
      }
      localize();
      for (const scope of scopes) {
        const {parent} = scope;
        if (parent && scope.local !== (scope.carrier || parent.local)) {
          if (scope.carrier && unpublish(scope.record, scope.carrier))
            refresh(syntaxFamily(scope.carrier));
          const block = publish(
            scope.record,
            scope.local,
            scope.directBody && parent.record,
          );
          if (scope.directBody) {
            // The inserted Block now owns the original incoming edge.
            const child = edges.get(scope.record);
            const siblings = edges.get(parent.record).children;
            siblings.splice(siblings.indexOf(child), 1);
            edges.get(block).children = [child];
            child.parent = block;
          }
          bindGeneratedSource(block, scope.local, remember);
        }
        if (scope.separate)
          bindGeneratedSource(
            scope.record,
            carriers.roots.get(scope.record),
            remember,
          );
        if (scope.verified)
          acceptGeneratedAllocation(
            scope.record,
            scope.local,
            scope.verified.name,
            remember,
            scope.original,
            scope.verified.identity,
            readOrigins,
          );
      }
      for (const [record, scope] of owners) {
        if (!scope.isolated) continue;
        const edge = edges.get(record);
        // Only a new private map fixes the incoming source. An inherited
        // wait must still follow a publisher returned during the callback.
        if (edge.parent === invocation && scope.local !== independentInput)
          edge.local = scope.local;
        carriers.owners.set(record, scope.local);
        pending.add(edge);
      }
      if (outer.independent) return outer.local;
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
    // An implicit invocation uses its authored input map. A generated key
    // belongs to the output map only when this pass actually emitted it.
    sameSource(invocation, carrier) {
      const owner = carriers.owners.get(invocation);
      if (owner === carrier) return true;
      if (owner) return false;
      const filename = read(invocation, 'filename');
      if (generated.has(filename)) return carrier === options.sources;
      return (
        carrier === initialSources &&
        !isGeneratedFilename(initialSources, filename, readOrigins)
      );
    },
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
    reserveOrigins(registry, origins, replacement) {
      const current = revisions.byRegistry.get(registry);
      if (
        !replacement &&
        registry === indexedRegistry &&
        current === indexedRevision
      )
        return;
      // A newly composed registry already contains every surviving terminal
      // origin. Claims held only by a withdrawn publisher expire with it.
      priorOrigins.clear();
      reserveAuthoredOrigins(priorOrigins, registry, origins);
      if (replacement)
        reserveAuthoredOrigins(priorOrigins, options.sources, replacement);
      indexedRegistry = registry;
      indexedRevision = current;
    },
    registerGenerated(filename, origin, source) {
      const token = Symbol();
      rememberEntry(options.sources, filename, token);
      generatedProviders.set(token, {filename, source, origin});
      markChanged(options.sources);
      if (indexedRegistry === options.sources)
        indexedRevision = revisions.byRegistry.get(options.sources);
      if (typeof origin === 'string') priorOrigins.add(origin);
      generated.add(filename);
      if (overlay === options.sources) reserve(undefined, filename, overlay);
      view = undefined;
      return token;
    },
    location,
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
        const carrier = carriers.atCharge(record, parent, last, fields);
        return {
          carrier,
          coordinates: project ? project(coordinates, carrier) : coordinates,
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
      (!registries.has(overlay) ||
        (active && !active.has(name)) ||
        hasPhysicalSource(overlay, name) ||
        !overlayOrigins ||
        !Object.hasOwn(overlayOrigins, name))
    );
  }
  for (const registry of registries) {
    for (const name of physicalNames(registry) || [])
      if (!isOverride(name)) authored.add(name);
  }
  // A marker without text still reserves its physical name for diagnostics.
  for (const name of physicalNames(overlay) || [])
    if (!Object.hasOwn(overlay, name)) authored.add(name);
  const terminals = new Set();
  if (overlay && !registries.has(overlay))
    reserveAuthoredOrigins(terminals, overlay, overlayOrigins);
  const reserved = new Set();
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
  // supplies a single descriptor. Only a physical file replaces its origin.
  function providerFor(entry) {
    const {group, key, retained, prior} = entry;
    const wasSuffix = key !== group.base;
    if (available(entry) && isOverride(key)) {
      const overrides = (group.overrides ??= new Map());
      if (!overrides.has(key)) overrides.set(key, new Map());
      const origins = overrides.get(key);
      const origin = hasPhysicalSource(overlay, key)
        ? key
        : prior
        ? identify(prior, 'original')
        : entry.origin;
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
          do {
            name = base + ' [fragment ' + group.next++ + ']';
          } while (reserved.has(name) || generated.has(name));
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
      const registrations = (provider.registrations ??= new Map());
      for (const token of registrationsOf(
        record,
        generatedEntry(registry, key),
      ))
        if (!registrations.has(token))
          registrations.set(token, {identities: new Set()});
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

// A direct edit revokes a detached occurrence's match until its descriptors
// are restored. A projection that actually sees the edited entry receives
// the new allocation instead. Keep the proof on the registry so a detached
// Block needs only its identity, even for a getter bound to a receiver.
function inheritAllocation(contributor, identity, provider, guard) {
  const predecessors = (contributor.predecessors ??= new Map());
  // Keep the predecessor's accepted pair even when a unique successor
  // can be followed. A direct edit separately suspends that fallback.
  if (!guard || !predecessors.has(identity))
    predecessors.set(identity, {provider, guard});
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
  const successors = new Map();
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
    // An occurrence can be absent while its map is copied, merged or
    // split. Retain each contributor's history under its own identity.
    for (const {key, record: previous, provider} of entries) {
      const name = names.get(key) ?? key;
      const record = allocations.get(name);
      if (record.registrations !== provider.registrations) continue;
      const primary = generatedEntry(registry, key);
      const accepted = previous?.provider ?? generatedProviders.get(primary);
      if (!accepted) continue;
      const live = sameProvider(accepted, registry, origins, key, identify);
      for (const token of registrationsOf(previous, primary)) {
        const contributor = record.registrations.get(token);
        const prior = previous?.registrations.get(token);
        for (const identity of prior?.identities ?? [token]) {
          if (!live) {
            // The first projection can accept a unique provider supplied
            // at generation. Later edits require the accepted descriptors.
            const guard = previous && accepted;
            inheritAllocation(contributor, identity, guard, guard);
            continue;
          }
          if (!successors.has(identity))
            successors.set(identity, {
              provider: accepted,
              records: new Map(),
            });
          successors.get(identity).records.set(contributor, name);
        }
        for (const [id, predecessor] of prior?.predecessors || []) {
          const {provider = accepted, guard} = predecessor;
          const matches =
            sameProvider(provider, registry, origins, key, identify) ||
            (guard
              ? sameProvider(guard, registry, origins, key, identify)
              : live);
          inheritAllocation(
            contributor,
            id,
            provider,
            matches ? undefined : guard ?? accepted,
          );
        }
      }
    }
    registryCopies.set(registry, sources);
    if (origins) registryCopies.set(origins, originsOut);
  }
  // Assembly also owns references that arrived through a previous syntax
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
    registryCopies.set(overlay, sources);
    if (overlayOrigins) registryCopies.set(overlayOrigins, originsOut);
  }
  // An explicit override can fork two otherwise identical copies before
  // they are composed together. Keep the prior identity on ordinary copies
  // and renames only. Equal providers can converge here, so retain every
  // unchanged identity. An off-tree occurrence can follow a unique override.
  for (const [identity, {provider, records}] of successors) {
    for (const [contributor, name] of records) {
      if (
        records.size === 1 &&
        sameSourceEntry(provider, sources, name, identify)
      ) {
        contributor.identities.add(identity);
        contributor.predecessors?.delete(identity);
      } else inheritAllocation(contributor, identity, provider);
    }
  }
  for (const {registrations} of allocations.values())
    for (const {identities} of registrations.values())
      if (!identities.size) identities.add(Symbol());
  finishRegistry(sources, allocations, publishers, registries);
  return {sources, registryCopies, carrierNames};
}

// Finalize plain copies and allocated views from the same surviving entries.
// Extending a read-only map must preserve the same publisher relationships
// as extending its mutable counterpart.
function finishRegistry(sources, allocations, publishers, registries, retain) {
  function discard(key) {
    Reflect.deleteProperty(sources[originsKey], key);
    allocations.delete(key);
    publishers.delete(key);
    forgetScalarInput(sources, key);
  }
  for (const key of physicalNames(sources) || []) discard(key);
  if (retain)
    for (const name of publishers.keys()) {
      if (retain(name)) continue;
      Reflect.deleteProperty(sources, name);
      discard(name);
    }
  if (allocations.size) {
    // A historical name identifies the providers that actually survived
    // the allocation, including any explicit override and its receiver.
    for (const [name, record] of allocations) {
      if (record.provider) continue;
      record.provider = {};
      if (Object.hasOwn(sources, name))
        rememberOrigin(record.provider, 'source', sources, name);
      rememberOrigin(record.provider, 'origin', sources[originsKey], name);
    }
    Object.defineProperty(sources, allocationsKey, {value: allocations});
  }
  // Only retained registrations identify the generated publisher. A
  // duplicate can lose to an earlier entry, an overlay or a physical file.
  // Every descriptor still participates in the live equivalence check.
  if (retain && !publishers.size) return;
  const retained = publishers.size ? publishers.values() : registries.values();
  const families = new Set(retained.map(syntaxFamily));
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
  acceptGeneratedAllocation,
  bindGeneratedSource,
  isGeneratedBinding,
  bindReader,
  compose,
  copyEntries,
  copySourceIdentities,
  declarationUse,
  syntaxOwners,
  isTerminal,
  rememberTerminal,
  entryFilename,
  filterInputLocation,
  forgetScalarInput,
  generatedToken,
  hasGeneratedToken,
  hasPhysicalSource,
  inheritAuthoredInputs,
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
  reserveFilename,
  savedScalarBody,
  scalarBodyCarrier,
  sourceOrigin,
  trackCarriers,
  trackFilenames,
  trackLocations,
};
