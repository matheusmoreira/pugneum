'use strict';

const {
  Lexer,
  isInlineStart,
  bracketShorthandBySigil,
  parenShorthandBySigil,
  parseVariableAt,
  readLeadingField,
  scanChar,
  scanExpressionGroup,
  throwUnclosed,
  whitespaceRe,
} = require('pugneum-lexer/tokens');
const {Parser} = require('./parser');

function endsHead(str, i) {
  return (
    i >= str.length ||
    str[i] === ' ' ||
    str[i] === '\t' ||
    str[i] === '|' ||
    str[i] === ')' ||
    (str[i] === '#' && str[i + 1] === '{')
  );
}

// Read structural tokens with the same dispatch as a real inline child.
// Preserve the body mode even if a delimited field fails.
function inlineHead(str, start) {
  const reader = new Lexer(
    str.slice(start),
    {},
    {
      originalInput: str,
      interpolated: true,
    },
  );
  const head = readHead(reader);
  return {
    complete: head !== undefined,
    end: str.length - reader.input.length,
    rich: reader.interpolationAllowed,
  };
}

// The boundary scan needs the body mode. The trial reader also keeps the
// token boundary between the head (including colon children) and its body.
function readHead(reader) {
  // Trials operate on one folded logical line. A lexical failure can leave
  // the diagnostic column inside a field whose entire input was consumed.
  const endColumn = reader.colno + reader.input.length;
  let malformedAt;
  while (!endsHead(reader.input, 0)) {
    const before = reader.input;
    try {
      reader.advance();
    } catch (error) {
      if (!error.code?.startsWith('PUGNEUM:')) throw error;
      if (reader.unclosedField) return;
      malformedAt ??= reader.tokens.length;
      // A delimited field can fail after consuming its entire spelling.
      // Continue with the actual lexer so a following colon child still
      // chooses its own text mode. The committed reader reports the error.
      if (before === reader.input) {
        // For an unrecognized head, resume at the next attached field,
        // colon or text separator.
        let i = 1;
        while (!endsHead(before, i) && before[i] !== '(' && before[i] !== ':')
          i++;
        reader.consume(i);
      }
      // Replay child spans from the actual cursor, including explicit skips.
      reader.colno = endColumn - reader.input.length;
    }
  }
  return {malformedAt, end: reader.tokens.length};
}

// Each competing interpretation owns its evidence until the enclosing
// reader commits it. A discarded reading contributes neither child spans
// nor diagnostic locations to a later one.
class InlineReading {
  constructor(start, referenceText = false) {
    this.start = start;
    this.referenceText = referenceText;
    this.children = new Map();
    this.fields = [];
  }

  // Unfinished quotes and attribute lists keep the extent actually read.
  field(from, limit, end) {
    const field = {from, limit, end};
    this.fields.push(field);
    return field;
  }

  include(child) {
    for (const [start, width] of child.children)
      this.children.set(start, width);
    for (const field of child.fields) this.fields.push(field);
  }

  // Cached suffixes can be requested from another slice of the source.
  // Only the lexical ranges survive rejection, relative to this opener.
  reject(after) {
    const fields = [];
    for (const {from, limit, end} of this.fields) {
      if (from >= after) break;
      const to = Math.min(end ?? limit, after);
      if (to > from)
        fields.push({
          from: from - this.start,
          to: to - this.start,
          complete: end !== undefined && end <= after,
        });
    }
    return {kind: 'literal', after, fields};
  }
}

function rejectedAttributes(start, after) {
  const reading = new InlineReading(start);
  reading.field(start, after);
  return reading.reject(after);
}

// A second failed reading can start inside a field of the first. Its
// ranges supplement the enclosing fields for as long as each is in scope.
function activeFields(ranges, index) {
  while (ranges && index >= ranges.after) ranges = ranges.outer;
  return ranges;
}

function insideRejectedField(ranges, index) {
  return rejectedFieldEnd(ranges, index) !== undefined;
}

function rejectedFieldEnd(ranges, index, requireComplete = false) {
  for (; ranges; ranges = ranges.outer) {
    if (index >= ranges.after) continue;
    const field = fieldAt(ranges, index);
    if (field && (!requireComplete || field.complete))
      return ranges.start + field.to;
  }
}

function fieldAt({fields, start}, index) {
  const position = index - start;
  let lo = 0,
    hi = fields.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const {from, to} = fields[mid];
    if (position < from) hi = mid;
    else if (position >= to) lo = mid + 1;
    else return fields[mid];
  }
}

module.exports = function createBoundaries(assessGroup) {
  function openingFrame(str, start, referenceText) {
    const sigil = str[start];
    const frame =
      str[start + 1] === '['
        ? bracketFrame(sigil, false, true)
        : parenFrame(sigil, false, referenceText);
    frame.stop = true;
    return frame;
  }

  // The structural end and the extent read are different for unfinished
  // attributes, whether attached directly or through a competing group.
  function attributeExtent(str, start) {
    const end = scanExpressionGroup(str, start);
    return {end, after: end === -1 ? str.length : end};
  }

  function groupExtent(str, start, close) {
    const hasAttributes =
      str[start] === '!' || (str[start] === '@' && str[start + 1] === '[');
    return hasAttributes && str[close + 1] === '('
      ? attributeExtent(str, close + 1)
      : {end: close + 1, after: close + 1};
  }

  // Committed input needs its structural extent even when a field is invalid.
  function scanInlineGroupAt(str, start, cache, referenceText) {
    if (!isInlineStart(str, start)) return -1;
    const frame = openingFrame(str, start, referenceText);
    const close = scanCompleteInline(str, start + 2, frame, cache);
    return close === -1 ? -1 : groupExtent(str, start, close).end;
  }

  // The reader reuses the primary closer, then consumes any attached fields.
  // A committed error retains its owning syntax. Otherwise a failed
  // proposal contributes only its lexical fields to literal recovery.
  function proposal(str, reading, close) {
    const {start, referenceText, children} = reading;
    const {end, after} = groupExtent(str, start, close);
    const kind = assessGroup(
      str,
      start,
      close,
      end === -1 ? close + 1 : end,
      referenceText,
      children,
    );
    if (kind === 'diagnostic') return {kind, after};
    if (kind === 'group' && end !== -1)
      return {kind, after, attributeLength: after - close - 1};
    if (after > close + 1)
      reading.field(close + 1, after, end === -1 ? undefined : end);
    return reading.reject(after);
  }

  // The same input prefix can be tried more than once after recovering
  // an enclosing closer. A different end changes every suffix offset.
  function prefixCache(state, distance) {
    const cache = state.cache ?? state;
    const suffixes = (cache.suffixes ??= {});
    const bounded = (suffixes.bounded ??= new Map());
    if (!bounded.has(distance)) bounded.set(distance, {});
    return bounded.get(distance);
  }

  function scanSibling(str, start, cache, disputedEnd, keyCandidate = false) {
    if (!isInlineStart(str, start)) return;
    // Direct label recovery and outside lookahead can request the same
    // independent bracketed sibling. Reuse only complete decisions on the
    // same suffix with the same enclosing delimiter requirements.
    const offset = str.length - start;
    const key = cache?.reserve
      ? offset + ':' + cache.reserve + ':' + cache.required
      : offset;
    const memo =
      cache &&
      disputedEnd === undefined &&
      !keyCandidate &&
      str[start + 1] === '['
        ? ((cache.suffixes ??= {}).bracketGroups ??= new Map())
        : undefined;
    if (memo?.has(key)) {
      const prior = memo.get(key);
      return prior && {...prior, after: start + prior.after};
    }
    const frame = openingFrame(str, start);
    frame.competing = true;
    frame.keyCandidate = keyCandidate;
    if (disputedEnd !== undefined) frame.disputedEnd = disputedEnd;
    const close = scanCompleteInline(str, start + 2, frame, cache);
    let result;
    if (close !== -1) result = proposal(str, frame.reading, close);
    else if (frame.attemptEnd !== undefined)
      result = frame.reading.reject(frame.attemptEnd);
    if (memo && !cache.pending)
      memo.set(key, result && {...result, after: result.after - start});
    return result;
  }

  /**
   * Find a shorthand boundary using the same contexts as multiline scanning.
   * Prose quotes remain literal; nested constructs own their delimiters.
   */
  function parseTextUntil(str, start, sigil, referenceText, cache) {
    const frame = parenFrame(sigil, false, referenceText);
    frame.stop = true;
    const end = scanCompleteInline(str, start, frame, cache);
    if (end === -1) throwUnclosed(')', str.length);
    return {end, src: str.substring(start, end)};
  }

  function parenFrame(sigil, escaped, referenceText = false) {
    if (sigil === '#' && !escaped)
      return {
        kind: 'interpolation',
        depth: 0,
        rich: true,
        referenceText,
        stop: false,
      };
    const resource = !escaped && ['@', '!', '?'].includes(sigil);
    return {
      kind: 'text-paren',
      hasMarkup: resource,
      depth: 1,
      escaped,
      referenceText,
      rich: escaped || (sigil !== '!' && sigil !== '?' && sigil !== '`'),
      resource: resource ? 'start' : null,
      abbreviation: !escaped && sigil === '?',
      trailingAttributes: !escaped && sigil === '!',
      stop: false,
    };
  }

  function bracketFrame(sigil, escaped, stop, parent) {
    const nested = parent?.referenceText;
    return {
      kind: 'bracket',
      escaped,
      identifier: !escaped && !nested && sigil !== '^',
      image: !escaped && !nested && sigil === '!',
      // A reference inside another reference is literal bracketed text. Its
      // payload inherits the enclosing text grammar, not the nested sigil's.
      rich: nested ? parent.rich : escaped || sigil !== '!',
      referenceText: nested || !escaped,
      attributes: !escaped && (sigil === '@' || sigil === '!'),
      trailingAttributes:
        !nested && !escaped && !stop && (sigil === '@' || sigil === '!'),
      stop,
    };
  }

  function expressionFrame() {
    return {kind: 'expression', depth: 1, quote: null, stop: false};
  }

  // An apparent sibling needs a closing parenthesis in addition to the closing
  // parentheses owed to its ancestors. All direct suffix scans end at the same
  // source position, so each successive bound can be found and cached once.
  function hasSiblingCloser(str, index, end, required, offsets) {
    while (offsets.length <= required) {
      const last = offsets.at(-1) ?? 0;
      if (last === Infinity) return false;
      const before = end - last - 1;
      const previous = before >= 0 ? str.lastIndexOf(')', before) : -1;
      offsets.push(previous === -1 ? Infinity : end - previous);
      if (previous === -1) return false;
    }
    return end - index > offsets[required];
  }

  // Find a closing parenthesis in outside prose. Complete following elements
  // own their internal delimiters. Direct suffix scans share the result for
  // each position reached at the outer depth.
  function outsideClosingParen(str, state, start, required, options) {
    // Each free parenthesis closes one ancestor. Keep the remaining depth
    // across intervening groups without including earlier speculative trials.
    const minimum = options?.minimum ?? start;
    while (required > 0) {
      const end = outsideBoundary(str, state, start, options);
      if (end === -1) return -1;
      start = end + 1;
      // Scan the whole continuation to balance prose across the disputed
      // marker. A free closer before it cannot close the proposed reading.
      if (end < minimum) continue;
      required--;
      if (options?.reserve)
        options =
          options.required > 1
            ? {...options, required: options.required - 1}
            : {referenceText: options.referenceText};
    }
    return start - 1;
  }

  function enclosingEnd(str, state, start, required) {
    return outsideClosingParen(str, state, start, required, {
      reserve: 'enclosing',
      required,
    });
  }

  function outsideBoundary(
    str,
    state,
    start,
    {limit, referenceText, literal, term, reserve, required, labelDepth} = {},
  ) {
    const cache = state.cache ?? state;
    if (start >= (limit ?? str.length)) return -1;
    if (labelDepth === undefined && str[start] === (literal ?? ')'))
      return start;
    const suffixes = (cache.suffixes ??= {});
    const key =
      labelDepth !== undefined
        ? 'label' + labelDepth
        : term
        ? 'term'
        : literal
        ? 'literal' + literal
        : referenceText
        ? 'referenceParens'
        : reserve
        ? reserve + required
        : 'parens';
    const boundaries = (suffixes[key] ??= new Map());
    const known = boundaries.get(str.length - start);
    if (known !== undefined) return known === -1 ? -1 : str.length - known;

    // An independent following group can have its own disputed closing
    // bracket. Resolve its outside prose first without recursing down a line
    // of such groups. Dependencies always start farther to the right.
    const task = {
      start,
      boundaries,
      labelDepth,
      literal: term ? ')' : literal,
      term,
      reserve,
      required,
      key,
    };
    const independent = limit === undefined && !referenceText;
    if (independent && cache.probingOutside) {
      cache.pending = task;
      return -1;
    }
    // Escape decisions are reusable only under the same outstanding parent
    // requirement. The suffix maps are shared by all probes.
    const probes = {};
    const work = [task];
    while (work.length) {
      const current = work.at(-1);
      const groups = independent
        ? (probes[
            current.reserve || current.labelDepth !== undefined
              ? current.key
              : 'free'
          ] ??= {
            suffixes,
            // Each probe scans the same suffix. Share resolved key boundaries,
            // while keeping pending work and escape decisions local.
            keys: (cache.keys ??= {}),
            probingOutside: true,
            reserve: current.reserve,
            required: current.required,
          })
        : undefined;
      const visited = [];
      let end;
      if (current.labelDepth !== undefined) {
        // A mandatory label is still open. A later abbreviation is
        // subject to the same label grammar, even during lookahead.
        // Only the initial position has this exact outstanding depth.
        const label = bracketFrame('@', false, true);
        label.identifier = false;
        label.literalProbe = true;
        label.proseDepth = current.labelDepth;
        visited.push(str.length - current.start);
        end = scanCompleteInline(str, current.start, label, groups);
      } else {
        const frame = parenFrame('*', false, referenceText);
        frame.stop = true;
        frame.requiredParens = 1;
        const probe = {
          stack: [frame],
          end: str.length,
          limit,
          literalProbe: true,
          outside: {
            boundaries: current.boundaries,
            literal: current.literal,
            term: current.term,
            visited,
            groups,
          },
        };
        end = scanInlineContexts(str, probe, current.start);
      }
      if (groups?.pending !== undefined) {
        work.push(groups.pending);
        groups.pending = undefined;
        continue;
      }
      const result = end === -1 ? -1 : str.length - end;
      for (const position of visited) current.boundaries.set(position, result);
      work.pop();
      if (!work.length) return end;
    }
  }

  function acceptedAttributeEnd(str, start, owner) {
    if (str[start] !== '(') return start;
    const end = scanExpressionGroup(str, start);
    return viableAttributes(str, start, end, owner) ? end : start;
  }

  function viableAttributes(str, start, end, reference) {
    if (end === -1) return false;
    try {
      const trial = new Lexer(str.slice(start, end), {});
      if (!trial.attrs()) return false;
      if (!reference) return true;
      // When a complete literal reading competes with attached attributes,
      // only a list accepted by the reference can protect its closing bracket.
      // The reference supplies its own URL and, for images, alternative text.
      trial.tokens.push(trial.tokEnd(trial.tok('eos')));
      new Parser(trial.tokens).parseReferenceAttributes(reference.image);
      return true;
    } catch (error) {
      if (!error.code?.startsWith('PUGNEUM:')) throw error;
      return false;
    }
  }

  // An alternative image label starts after the earlier escaped pair.
  // Resolve only the new payload's escapes, within the proposed boundary.
  // Its accepted attribute list belongs to the same reading everywhere
  // that the caller resumes scanning the surrounding prose.
  function literalReference(str, state, parent, start, end) {
    const next = str.indexOf(']', start + 1);
    if (next === -1 || next >= end) return;
    // Ancestor reservations and completed sibling trials revisit the same
    // bounded label. Cache its relative spans with the other suffix results.
    const cache = state.cache ?? state;
    const suffixes = (cache.suffixes ??= {});
    const labels = (suffixes.labels ??= new Map());
    const key = [
      str.length - start,
      end - start,
      parent.rich,
      parent.image,
      parent.attributes,
    ].join(':');
    if (!labels.has(key))
      labels.set(key, scanLiteralReference(str, parent, start, end));
    const span = labels.get(key);
    return span && {close: start + span.close, after: start + span.after};
  }

  function scanLiteralReference(str, parent, start, end) {
    const frame = bracketFrame(parent.image ? '!' : '@', false, true);
    frame.identifier = false;
    frame.trailingAttributes = parent.attributes;
    frame.rich = parent.rich;
    frame.literalProbe = true;
    const close = scanCompleteInline(str.slice(0, end), start, frame);
    if (close === -1) return;
    return {
      close: close - start,
      after: acceptedAttributeEnd(str, close + 1, parent) - start,
    };
  }

  // After a paired escaped bracket, '(' may be literal reference text or an
  // attribute group on a reference that closed earlier. The latter cannot use
  // the closing parenthesis of a complete element following the literal text.
  function prospectiveAttributes(str, state, start, key) {
    const field = attributeExtent(str, start);
    const {end} = field;
    if (end === -1) return field;
    // Only an actual attribute list can move the start of an opaque key's
    // suffix scan. A balanced expression alone can end inside later prose.
    if (key && !viableAttributes(str, start, end, key)) return;
    const literalRef = literalReference(
      str,
      state,
      state.stack.at(-1),
      start,
      end,
    );
    if (!literalRef) return {end, fixed: true};
    const {after} = literalRef;

    // A rejected expression cannot decide which parenthesis is free. From
    // the literal reference boundary, prose owns escapes, nested pairs and
    // complete following elements.
    if (!key && !viableAttributes(str, start, end)) {
      if (outsideBoundary(str, state, after) === end - 1)
        return {end, literal: true};
      return;
    }

    // A bracket inside a quoted value or partway through a field cannot
    // independently close the wrapper. After a complete field, ordinary prose
    // can still lead to the same free ')' as the attribute reading.
    let quote = null;
    for (let i = start + 1; i < after; ) {
      if (quote || str[i] === '"' || str[i] === "'")
        ({i, quote} = scanChar(str, i, quote));
      else i++;
    }
    if (endsInSibling(str, after, end, {quote})) return;
    if (key || quote) return {end};
    let next = after;
    while (whitespaceRe.test(str[next])) next++;
    const literal =
      after === end - 1 ||
      (next > after &&
        str[next] !== '=' &&
        outsideBoundary(str, {}, after, {limit: end}) === end - 1);
    return {end, literal};
  }

  // Only a complete following element can own the proposed closing parenthesis.
  // An unfinished marker inside literal code or an image is ordinary data.
  function endsInSibling(str, after, end, {quote, cache}) {
    // Quotes and unquoted backslashes in attributes keep expression rules.
    for (let i = after; i < end - 1; ) {
      const ch = str[i];
      if (quote !== undefined && (quote || ch === '"' || ch === "'")) {
        ({i, quote} = scanChar(str, i, quote));
        continue;
      }
      if (ch === '\\') {
        i += 2;
        continue;
      }
      const sibling = scanSibling(str, i, cache, cache && end);
      if (
        cache?.pending ||
        (sibling && sibling.kind !== 'literal' && sibling.after >= end)
      )
        return true;
      i = sibling ? sibling.after : i + 1;
    }
    return false;
  }

  // A disputed candidate inside an earlier trial can use a closing
  // parenthesis only if all enclosing frames still have their own. Count
  // free delimiters after the entire candidate, including for attributes.
  function leavesEnclosingClosers(str, state, parent, start, end) {
    if (parent.siblingLimit === undefined || start >= parent.siblingLimit)
      return true;
    // A limit found for this very trial already counted its own closers.
    // An inherited limit may leave only some of those closers available.
    if (!parent.followsBracketEscape && end <= parent.siblingLimit) return true;
    const required = parent.requiredParens;
    if (outsideClosingParen(str, state, end, required) !== -1) return true;
    // A complete sibling can extend past a limit computed inside it.
    // Check a shared parent only for that sibling's own limit. A limit
    // inherited from an earlier image still bounds the whole proposal.
    return (
      !parent.followsBracketEscape &&
      state.canReserve &&
      required > 1 &&
      enclosingEnd(str, state, end, required) !== -1
    );
  }

  // The enclosing prose can already have closed after the disputed ']'.
  // In that case a later independent element owes it no parenthesis.
  function followsClosedWrapper(str, parent, index, reserve) {
    return (
      (parent.requiredParens || reserve) &&
      parent.escapeEnd < index &&
      str.slice(parent.escapeEnd, index).includes(')') &&
      outsideBoundary(str, {}, parent.escapeEnd, {limit: index}) !== -1
    );
  }

  // Outside prose skipped a complete reference, including its fields.
  // Like a resource with attached attributes, it can own their ')' only
  // if the image's wrapper still closes. Otherwise the literal image may
  // end inside the field. Reuse the proposal cached by the outside scan.
  function attachedImageEnd(str, state, frame, start) {
    const cache = state.cache ?? state;
    if (
      cache.pending ||
      !frame.image ||
      !frame.requiredParens ||
      frame.directEscape === undefined ||
      followsClosedWrapper(str, frame, start, cache.reserve)
    )
      return;
    const sibling = scanSibling(str, start, cache);
    if (cache.pending || !sibling?.attributeLength) return;
    // A second image might already have its own literal reading with
    // that parenthesis reserved. In that case keep both images intact.
    const limit = sibling.after - 1;
    const bounded = scanSibling(
      str.slice(0, limit),
      start,
      prefixCache(state, str.length - limit),
    );
    if (bounded && bounded.kind !== 'literal') return;
    if (
      outsideClosingParen(str, state, sibling.after, frame.requiredParens) !==
        -1 ||
      cache.pending
    )
      return;
    const literal = literalReference(str, state, frame, start, limit);
    if (literal && literal.close >= sibling.after - sibling.attributeLength)
      return literal.close;
  }

  function possibleSiblingOpener(str, state, index, opener) {
    if (
      opener === undefined ||
      state.literalProbe ||
      state.pairedOpeners?.has(opener) ||
      state.cache?.pairedOpeners?.has(opener)
    )
      return;
    const cache = state.cache ?? state;
    const offsets = (cache.parenOffsets ??= []);
    const parent = state.stack.at(-1);
    const required = parent.requiredParens;
    if (followsClosedWrapper(str, parent, index, cache.reserve)) {
      // Once the independent sibling completes, recover the known outer
      // boundary without probing the rest of the line for more brackets.
      parent.siblingLimit = index;
      return opener;
    }
    let attributes;
    if (str[index] === '(') {
      attributes = prospectiveAttributes(str, state, index);
      if (!attributes) return;
      if (attributes.end === -1) {
        markRejected(
          parent,
          index,
          rejectedAttributes(index, attributes.after),
        );
        return;
      }
    }
    // Without a reserved parenthesis an unfinished group still needs its
    // head read. Its fields can contain escaped reference examples.
    if (
      required &&
      !hasSiblingCloser(str, index, str.length, required, offsets)
    )
      return;
    const start = attributes?.end ?? index;
    // No literal bracket inside this field can end the reference.
    // A complete following wrapper keeps all its brackets as well.
    if (
      attributes?.fixed &&
      required &&
      viableAttributes(str, index, start, parent)
    )
      limitSibling(str, state, parent, start);
    if (
      start !== index &&
      !leavesEnclosingClosers(str, state, parent, index, start)
    )
      return;
    // An independent wrapper pays for its own contents. An earlier
    // reservation can affect only an unwrapped alternative here.
    if (!required) {
      if (
        attributes?.literal &&
        cache.reserve &&
        !parent.followsBracketEscape &&
        (cache.reserve === 'protected' ||
          !viableAttributes(str, index, start, parent)) &&
        (!hasSiblingCloser(str, index, str.length, cache.required, offsets) ||
          outsideClosingParen(str, state, start, cache.required) === -1)
      )
        return;
      return opener;
    }
    const child = attributes ? undefined : parenFrame(str[index], false);
    const protectedContent = attributes
      ? viableAttributes(str, index, start, parent)
      : !child.rich;

    const enclosing = state.stack.findLastIndex(
      (frame) => frame.kind === 'text-paren' || frame.kind === 'interpolation',
    );
    if (enclosing === -1) return opener;
    const scope = state.stack[enclosing];
    // On replay the earlier image already has its bracket. Use the proposed
    // sibling's actual end to bound the literal alternative in finishInlineFrame.
    // An unbounded probe here can pair its escapes with every later group.
    if (scope.recoveredImage && parent.image && start === index) return opener;
    // A bounded attribute trial may already have identified the first free
    // parenthesis. A longer probe could pair an escape in the trailing prose
    // with a bracket from a later independent element.
    let boundary = attributes?.literal ? start : scope.literalEnd;
    if (boundary === undefined) {
      // Find the boundary the enclosing element already has if the image keeps
      // its literal alternative. Only spare parentheses can license a sibling.
      const stack = state.stack
        .slice(enclosing)
        .map((frame) => ({...frame, reading: undefined, field: undefined}));
      stack[0].stop = true;
      stack[0].afterEscape = undefined;
      const probe = {
        stack,
        end: state.end,
        literalProbe: true,
        enclosing: state,
      };
      boundary = scanInlineContexts(str, probe, index) + 1;
      scope.literalEnd = boundary;
    }
    if (index < boundary) {
      const outside = scope.ancestorParens ?? 0;
      // Ordinary prose pairs add depth within this frame. Subtract only the
      // free closers reached after the candidate, which owes its own ')'.
      let remaining = required;
      if (attributes || str.indexOf(')', start) < boundary - 1) {
        let from = start;
        while (from < boundary) {
          const free = outsideBoundary(str, scope, from, {
            referenceText: scope.referenceText,
            limit: boundary,
          });
          if (free === -1) break;
          if (--remaining === outside) return opener;
          from = free + 1;
        }
      }
      // A literal alternative can close its own wrapper here. Protected
      // content cannot, even after recovering another image in this wrapper.
      let reservation;
      if (protectedContent && attributes) {
        reservation = attributes.literal ? 'attributes' : 'protected';
      } else if (protectedContent) {
        // Code, abbreviation and image text can contain the literal image's
        // own ']'. Prose after that bracket may still close this same wrapper.
        const image = literalReference(str, state, parent, index, boundary);
        const literal =
          image &&
          outsideClosingParen(str, {}, image.after, required - outside, {
            referenceText: scope.referenceText,
            limit: boundary,
          }) ===
            boundary - 1;
        reservation = literal ? 'literal' : 'protected';
      }
      const end = outsideClosingParen(
        str,
        state,
        Math.max(start, boundary),
        remaining,
        {
          referenceText: scope.referenceText,
          reserve: reservation,
          // Count every outer closer above, but pass only this wrapper's
          // actual depth to the next group. A previous trial is not an ancestor.
          required: remaining,
        },
      );
      // A primary group may still take a trailing field. Its full
      // extent and the literal alternative are checked on completion.
      if (end === -1) return child?.trailingAttributes ? opener : undefined;
      // If the image remains open at this available enclosing closer, recover
      // its own bracket before attempting to read the following element.
      state.stack.at(-1).siblingLimit = end;
    }
    return opener;
  }

  function pushInlineFrame(state, frame, index) {
    const parent = state.stack.at(-1);
    // This subtree may already be outside a reference whose escaped opener
    // claimed its closing bracket. Its completed children keep their own pairs.
    frame.followsBracketEscape =
      parent.followsBracketEscape ||
      (parent.kind === 'bracket' && parent.directEscape !== undefined);
    frame.position = state.end - index;
    // A nested trial cannot extend past the enclosing boundary found
    // while probing the first image.
    if (frame.image) frame.siblingLimit = parent.siblingLimit;
    // A later sibling can contain its own contested image. Its decisions belong
    // to that sibling while we test whether an earlier image can end here.
    const separateScope =
      parent.requiredParens > 0 &&
      (frame.afterEscape !== undefined ||
        (parent.recoveredImage && frame.kind !== 'bracket'));
    frame.scope = separateScope ? frame.position : parent.scope;
    // Recovery changes which bracket escapes are in scope. Once the sibling
    // is part of the enclosing prose again it owes every enclosing closer.
    frame.ancestorParens =
      frame.afterEscape !== undefined ? 0 : parent.requiredParens;
    frame.requiredParens =
      frame.ancestorParens + (frame.kind === 'bracket' ? 0 : 1);
    frame.reading =
      frame.afterEscape === undefined
        ? parent.reading
        : new InlineReading(index, frame.referenceText);
    if (frame.kind === 'expression')
      frame.field = frame.reading?.field(index, state.end);
    frame.rejectedUntil = parent.rejectedUntil;
    frame.rejectedFields = activeFields(parent.rejectedFields, index);
    frame.inField = insideRejectedField(frame.rejectedFields, index);
    state.stack.push(frame);
  }

  // Ordinary prose can close after a reference or any complete sibling. Start
  // each key trial and its suffix lookup at the same following marker.
  function keySiblingStart(str, start) {
    while (str[start] === ')') start++;
    return start;
  }

  function popInlineFrame(str, state, frame, index) {
    state.stack.pop();
    const parent = state.stack.at(-1);
    if (
      state.keyProbe &&
      parent?.kind === 'bracket' &&
      !(index < parent.rejectedUntil)
    ) {
      // A complete group, including its attached attributes, can be followed
      // immediately by the next sibling. Share those suffixes on replay too.
      const after = keySiblingStart(str, index + 1);
      if (state.stack.length === 1) parent.keyBoundary = after;
      const next = str[after];
      if (
        parent.rich === state.keyProbe.rich &&
        (next === undefined ||
          whitespaceRe.test(next) ||
          next === ']' ||
          (str[after + 1] === '(' &&
            parenShorthandBySigil[next] !== undefined) ||
          (str[after + 1] === '[' &&
            bracketShorthandBySigil[next] !== undefined))
      )
        (parent.keySuffixes ??= []).push(
          keySuffix(
            state.end,
            after,
            state.stack.length === 1 ? state.keyProbe.wordEnd : 0,
          ),
        );
    }
    if (frame.afterEscape !== undefined) {
      parent.reading?.include(frame.reading);
      // A completed sibling keeps its span even if a later candidate fails.
      // Its ')' might still belong to an enclosing frame on replay.
      state.closedSiblings ??= new Map();
      state.closedSiblings.set(frame.afterEscape, parent.scope);
    }
  }

  // Once a complete sibling protects an apparent ']', the reference can only
  // stay open if it has another closer outside subsequent complete siblings.
  // Reuse that suffix result instead of replaying them all for each image.
  function limitSibling(str, state, parent, end) {
    if (
      parent.siblingLimit === undefined &&
      outsideBoundary(str, state, end, {literal: ']'}) === -1
    )
      parent.siblingLimit = end;
  }

  function markRejected(parent, start, proposal) {
    parent.rejectedUntil = proposal.after;
    const outer = activeFields(parent.rejectedFields, start);
    parent.rejectedFields = proposal.fields.length
      ? {start, after: proposal.after, fields: proposal.fields, outer}
      : outer;
  }

  // A complete but invalid proposal and an unfinished one both belong to
  // the literal parent. Preserve only the extent of fields actually read.
  function rejectSibling(state, frame, proposal) {
    const start = state.end - frame.position;
    state.stack.length = state.stack.lastIndexOf(frame);
    markRejected(state.stack.at(-1), start, proposal);
    return start;
  }

  function finishInlineFrame(str, state, frame, index) {
    // A marker at the edge of a mixed key can instead be an unfinished
    // example in the name. Its ')' cannot come from a complete element
    // following the reference's own unprotected ']'.
    if (
      frame.keyCloser !== undefined &&
      endsInSibling(str, frame.keyCloser + 1, index + 1, {cache: state.cache})
    )
      return {end: -1};
    let after = index + 1;
    if (frame.afterEscape !== undefined) {
      const start = state.end - frame.position;
      const candidate = proposal(str, frame.reading, index);
      if (candidate.kind === 'diagnostic') {
        // Finish this trial and recover the earlier reference closer.
        // The committed parser reports the tag error at its real location.
        state.stack.pop();
        return {end: -1};
      }
      if (candidate.kind === 'literal') {
        // Re-read exactly this proposal in the enclosing literal grammar.
        // A different completed sibling says nothing about this one.
        return {next: rejectSibling(state, frame, candidate)};
      }
      after = candidate.after;
    }
    // A completed sibling keeps its paired examples. If the sibling
    // would strand a required parent, recover its own closer before
    // the reference has to surrender an earlier bracket.
    if (frame.kind !== 'bracket' && frame.innerParen !== undefined) {
      if (frame.acceptEnd) {
        if (!frame.acceptEnd(frame, index)) return {end: -1};
      } else if (
        (frame.followsBracketEscape || frame.referenceText) &&
        !leavesEnclosingDelimiters(str, state, after)
      )
        return {end: -1};
    }
    const reference = state.stack.at(-2);
    if (frame.afterEscape !== undefined && reference?.image) {
      // A tentative sibling may span the literal image's own closing bracket.
      // Verify that its ')' is available outside the complete groups that
      // would follow the literal image.
      const start = state.end - frame.position;
      if (!leavesEnclosingClosers(str, state, reference, start, after))
        return {end: -1};
      const literal = literalReference(str, state, reference, start, after - 1);
      if (literal) {
        // A complete literal span still takes priority over a competing
        // plain formatting marker. Tags, resources and formatting with
        // nested markup each have independent structure to preserve.
        const reserved = state.cache?.reserve;
        const plain = frame.kind === 'text-paren' && !frame.hasMarkup;
        // An earlier limit counted the primary closer only. Attached
        // fields can extend this candidate past that boundary.
        const extended = start < reference.siblingLimit && after > index + 1;
        let required =
          reference.siblingLimit === undefined || extended
            ? reference.requiredParens
            : 0;
        if (
          !reference.requiredParens &&
          reserved &&
          !reference.followsBracketEscape &&
          reference.siblingLimit === undefined &&
          (reserved === 'protected' ||
            (reserved === 'literal' && plain && frame.rich))
        )
          required = state.cache.required;
        // Only a complete element after the alternative image boundary can
        // own this ')'. An unfinished example within literal text needs no
        // closer of its own, just as it does in a disputed reference name.
        if (
          endsInSibling(str, literal.after, after, {
            cache: state.cache ?? state,
          })
        )
          return {end: -1};
        // Only a plain formatting example ending directly at the bracket
        // shares a preceding literal span's reservation. A mandatory outer
        // wrapper can also close after trailing prose.
        if (
          required &&
          (reserved !== 'literal' || literal.after === index) &&
          outsideClosingParen(str, state, after, required) === -1
        ) {
          // The known literal boundary leaves this ')' for the wrapper.
          // Replaying the same image could borrow another group's bracket.
          state.stack.pop();
          return finishInlineFrame(str, state, reference, literal.close);
        }
      }
      // A top-level reference can only continue if some later bracket is
      // free, even when nested elements shielded every ']' in this sibling.
      if (literal || !reference.requiredParens)
        limitSibling(str, state, reference, after);
    }
    // Check a competing short name before a later complete wrapper
    // inherits its outstanding closers. Otherwise that wrapper could
    // lose a child to satisfy the earlier, still speculative reading.
    if (
      frame.disputedName &&
      frame.image &&
      frame.requiredParens &&
      !state.literalProbe &&
      !state.reserveClosers &&
      !state.keyProbe
    ) {
      const resume = acceptedAttributeEnd(str, index + 1, frame);
      if (
        str.indexOf(')', resume) === -1 ||
        outsideClosingParen(str, state, resume, frame.requiredParens) === -1
      )
        return {end: -1};
    }
    if (state.keyProbe && !frame.keyEscape && frame.keySuffixes)
      for (const position of frame.keySuffixes)
        state.keyProbe.results.set(position, state.end - index);
    // A trial can replay a completed child at its own opener. Keep these
    // spans private to this reading, including when an escape is retried.
    if (frame.reading && frame.position !== undefined && !frame.escaped) {
      const opener = state.end - frame.position;
      frame.reading.children.set(opener, index - opener);
    }
    popInlineFrame(str, state, frame, index);
    const parent = state.stack.at(-1);
    // An escaped opener is literal, but live children in its rich payload
    // still belong to the surrounding formatting. Suppressed references
    // inside another reference likewise contribute only their live children.
    if (
      parent?.rich &&
      (frame.hasMarkup ||
        (!frame.escaped && (frame.kind !== 'bracket' || !parent.referenceText)))
    )
      parent.hasMarkup = true;
    // A complete following element owns its paired escapes. A speculative
    // outer key or image cannot shorten that element to obtain another closer.
    // A claim can cross several suppressed references before reaching the
    // literal label that recovers it. Keep the original field with the key.
    const nestedClaim = frame.directEscape ?? frame.innerBracket;
    const inField = frame.inField || nestedClaim?.inField;
    const ownsEscapes =
      !inField &&
      (state.keyProbe || frame.followsBracketEscape) &&
      frame.escapedOpener === undefined;
    let claim;
    if (parent && !ownsEscapes) {
      if (frame.keyEscape) parent.keyEscape = true;
      if (frame.recoveredImage) parent.recoveredImage = true;
      // An escaped child can claim its parent's ']', or hide its ')'. If that
      // parent remains open, try its own closer before disturbing a sibling.
      if (parent.kind === 'bracket' && frame.kind === 'bracket') {
        if (frame.escapedOpener !== undefined) {
          claim = frame.escapedOpener;
          parent.directEscape = claim;
        } else if (parent.innerBracket === undefined) {
          // Giving back a nested pair also frees this frame's closing
          // bracket. Its parent can take a suffix at exactly that position.
          parent.innerBracket = nestedClaim;
          // This pair belongs to the literal label. Let its own escape
          // yield the closer before revisiting the earlier dispute. The
          // following syntax is now outside that recovered label.
          if (inField && parent.innerBracket !== undefined)
            parent.directEscape = undefined;
          if (parent.directEscape === undefined) claim = parent.innerBracket;
        }
        if (claim !== undefined) {
          parent.escapeEnd = index + 1;
          // A completed field protects its data up to its own end, even
          // when it is the last field of a rejected proposal. An unfinished
          // field cannot impose a boundary on the following prose.
          if (parent.image && (frame.inField || claim.inField))
            parent.rejectedUntil = rejectedFieldEnd(
              parent.rejectedFields,
              index,
              true,
            );
        }
      } else if (
        frame.escapedOpener &&
        (frame.swallowedParen || frame.innerParen)
      ) {
        // Releasing this more recent pair can expose the parent's
        // closer even when the punctuation is hidden one level deeper.
        parent.directEscape = frame.swallowedParen ?? frame.innerParen;
      }
      let hiddenParen = frame.innerParen;
      if (frame.swallowedParen) hiddenParen = frame.swallowedParen;
      else if (frame.kind !== 'bracket')
        hiddenParen = frame.directEscape ?? hiddenParen;
      if (hiddenParen !== undefined) parent.innerParen ??= hiddenParen;
    }
    if (frame.stop) return {end: index};
    if (str[index + 1] === '(') {
      const possibleSibling = parent?.attributes
        ? possibleSiblingOpener(str, state, index + 1, claim?.key)
        : undefined;
      // An independent reference in a probe may also have borrowed its
      // closing bracket. A valid attached attribute group owns its internal
      // brackets and final parenthesis, even during literal lookahead.
      if (
        claim !== undefined &&
        parent?.trailingAttributes &&
        (state.literalProbe || state.keyProbe || parent.followsBracketEscape)
      ) {
        const end = scanExpressionGroup(str, index + 1);
        if (
          end > 0 &&
          str.slice(index + 2, end).includes(']') &&
          viableAttributes(str, index + 1, end, parent)
        )
          return finishInlineFrame(str, state, parent, index);
      }
      // A proposed reference in key lookahead might instead be suppressed
      // text in a real label. Only a complete attribute list switches out of
      // that inherited grammar. Ordinary references diagnose their own lists.
      const attached =
        frame.trailingAttributes &&
        (!state.keyProbe ||
          !frame.attributes ||
          acceptedAttributeEnd(str, index + 1, frame) > index + 1);
      if (!attached && possibleSibling === undefined) return {next: index + 1};
      const attributes = expressionFrame();
      attributes.afterEscape = possibleSibling;
      pushInlineFrame(state, attributes, index + 1);
      return {next: index + 2};
    }
    return {next: index + 1};
  }

  // An escaped reference sigil is literal text. A paired bracket can protect a
  // literal ')' inside it, but an unpaired opener cannot keep its parent open.
  // Prefer complete pairs; retry only the unfinished construct after discovering
  // which escaped openers failed to close.
  function recoverEscapedBrackets(state) {
    let openers = [];
    const borrowed = [];
    let disputed;
    let possibleSibling;
    let trial;
    for (const frame of state.stack) {
      if (frame.afterEscape !== undefined) {
        // This provisional sibling can protect its delimiters only if it
        // closes. First recover anything unfinished inside the sibling itself.
        trial = frame;
        possibleSibling = frame.afterEscape;
        openers = [];
        borrowed.length = 0;
        disputed = undefined;
      }
      if (frame.escapedOpener !== undefined) {
        // Preserve this pair if its own child can give back a closing bracket.
        // A pair hidden inside a complete sibling cannot supply that closer.
        openers.push((frame.directEscape ?? frame.escapedOpener).key);
        disputed = frame.directEscape?.key;
      } else {
        const closer =
          frame.directEscape ?? frame.innerBracket ?? frame.innerParen;
        if (closer !== undefined) disputed = closer.key;
      }
      // Reclaim the closers lent by unfinished mandatory brackets together.
      // An intervening mandatory bracket without an escape is another required
      // closer, so it cannot satisfy an earlier pair by itself.
      if (frame.kind !== 'bracket' || frame.escapedOpener !== undefined)
        borrowed.length = 0;
      else if (frame.directEscape !== undefined)
        borrowed.push(frame.directEscape.key);
    }
    let cacheable = true;
    if (disputed !== undefined) {
      cacheable = borrowed.at(-1) === disputed;
      openers = cacheable ? borrowed : [disputed];
    } else if (!openers.length && state.exhausted && trial) {
      // Reaching the end of the input leaves the trial unfinished. A
      // conflict over an enclosing delimiter instead needs bracket recovery.
      state.resume = rejectSibling(
        state,
        trial,
        trial.reading.reject(state.end),
      );
      return true;
    } else if (!openers.length && state.closedSiblings?.has(possibleSibling)) {
      // An earlier sibling for this opener completed. Let it keep its own
      // delimiters before discarding all sibling interpretations for the image.
      openers.push(possibleSibling);
    } else if (!openers.length) {
      if (possibleSibling === undefined) {
        if (!state.closedSiblings?.size) return false;
        // Before reclaiming a completed sibling's delimiters, check for
        // a shared parent. Unfinished trials still need local recovery.
        if (state.canReserve && state.enclosedImage) return false;
        // Giving the escaped opener's ']' to the image still left a required
        // frame open. Keep the pair and let the literal image claim its own ']'.
        const owners = new Set(state.stack.map((frame) => frame.position));
        for (const [opener, scope] of state.closedSiblings)
          if (owners.has(scope)) possibleSibling = opener;
        if (possibleSibling === undefined) return false;
        state.closedSiblings.delete(possibleSibling);
        state.literalOpeners?.delete(possibleSibling);
      }
      // Replay the original reference with the escaped pair intact.
      state.pairedOpeners ??= new Set();
      state.pairedOpeners.add(possibleSibling);
      if (state.cache && !state.literalOpeners) {
        state.cache.pairedOpeners ??= new Set();
        state.cache.pairedOpeners.add(possibleSibling);
      }
      return true;
    }
    if (cacheable && state.cache && !state.literalOpeners) {
      // These escaped frames failed to close in the original source suffix.
      // Adjacent inline elements on the same line can reuse that result.
      state.cache.unpaired ??= new Set();
      for (const opener of openers) {
        if (!state.closedSiblings?.has(opener))
          state.cache.unpaired.add(opener);
      }
    }
    state.literalOpeners ??= new Set();
    for (const opener of openers) state.literalOpeners.add(opener);
    return true;
  }

  function scanCompleteInline(
    str,
    start,
    frame,
    cache,
    keyProbe,
    reserveClosers = false,
  ) {
    // The supplied span runs from the two-character opener to the closer.
    const span = cache?.childSpan?.(str.length - start + 2);
    // A committed child can reuse its delimiter. A fresh proposal needs
    // the fields and child choices of its own complete reading.
    if (!frame.competing && span !== undefined) return start + span - 2;
    const state = {
      cache,
      end: str.length,
      keyProbe,
      reserveClosers,
      canReserve:
        !reserveClosers &&
        !keyProbe &&
        !frame.literalProbe &&
        frame.kind !== 'bracket',
      literalProbe: frame.literalProbe,
    };
    do {
      if (state.resume === undefined) {
        keyProbe?.results.clear();
        const reading =
          frame.competing || frame.continueInTitle || cache?.commitReading
            ? new InlineReading(start - 2)
            : undefined;
        state.stack = [
          // A field can end at its separator. Only an actual enclosing
          // group needs a spare parenthesis beyond its complete children.
          {
            ...frame,
            reading,
            requiredParens:
              frame.kind === 'bracket' || frame.continueInTitle
                ? 0
                : 1 + (cache?.reserve === 'enclosing' ? cache.required : 0),
          },
        ];
        // A label continuation can begin inside ordinary parentheses
        // or formatting. Close this prose before looking for its ']'.
        if (frame.proseDepth) {
          const prose = parenFrame('*', false, true);
          pushInlineFrame(state, prose, start);
          prose.depth = prose.requiredParens = frame.proseDepth;
          prose.label = frame;
        }
      }
      state.exhausted = false;
      const primary = state.stack[0];
      let end = scanInlineContexts(str, state, start);
      if (
        frame.continueInTitle &&
        state.exhausted &&
        state.stack.length === 1
      ) {
        // The term has completed all mandatory children. Try the literal
        // title before recovering any parentheses inside those children.
        end = frame.continueInTitle(primary);
      }
      if (frame.competing) frame.headEnd = primary.headEnd;
      if (frame.competing || frame.continueInTitle)
        frame.reading = primary.reading;
      if (cache?.pending || keyProbe?.cache.pending) return -1;
      if (end !== -1) {
        // Publish the winning child spans together. A speculative sibling
        // still owns its evidence until the containing group commits.
        if (!frame.competing)
          cache?.commitReading?.(str.length, primary.reading, end);
        return end;
      }
    } while (recoverEscapedBrackets(state));
    // An image can have spent the last parenthesis of a required wrapper
    // on a following group. After ordinary escape recovery fails, give the
    // enclosing prose one reading with its required closers reserved.
    if (state.canReserve && state.enclosedImage)
      return scanCompleteInline(str, start, frame, cache, keyProbe, true);
    // A bounded term can end at its separator with its abbreviation open.
    if (frame.continueInTitle) frame.remainingDepth = state.stack[0].depth;
    // A trial that reached the end consumed its whole input. Its children
    // cannot stand alone. If an enclosing delimiter blocked the trial first,
    // only the tag head or quoted resource is known to belong to this field.
    if (frame.competing)
      frame.attemptEnd = state.exhausted ? state.end : frame.headEnd;
    if (keyProbe) {
      for (const remaining of state.stack) {
        if (remaining.keyEscape) continue;
        // This tells us the bracket itself never closed. It is not a
        // prediction about the name or label after a completed group.
        if (
          remaining.kind === 'bracket' &&
          !remaining.escaped &&
          remaining.position !== undefined &&
          remaining.rich === keyProbe.rich
        )
          keyProbe.unclosed.add(remaining.position);
        if (remaining.keySuffixes)
          for (const position of remaining.keySuffixes)
            keyProbe.results.set(position, -1);
      }
    }
    return -1;
  }

  function escapedBracketOpener(str, state, index, parent) {
    // A provisional sibling can be replayed at the same position and depth
    // under a different disputed boundary. Compare bounds as suffix offsets
    // so repeated scans of one input can still share identical decisions.
    const context =
      parent.kind +
      ':' +
      parent.referenceText +
      ':' +
      parent.rich +
      ':' +
      parent.requiredParens +
      ':' +
      (parent.siblingLimit === undefined
        ? ''
        : state.end - parent.siblingLimit) +
      ':' +
      (parent.scope ?? '');
    // All successive direct scans consume suffixes of one input. A paired
    // escape needs its own ']' before the parent's possible closing delimiter.
    const cache = state.cache ?? state;
    const inBracket = parent.kind === 'bracket';
    const key = inBracket
      ? 'lastInnerBracketOffset'
      : parent.continueInTitle
      ? 'lastTermBracketOffset'
      : 'lastBracketOffset';
    if (cache[key] === undefined) {
      // The term itself can finish at the word boundary. Its nested
      // children still need a closing delimiter inside the word.
      const parentEnd = parent.continueInTitle
        ? str.length
        : str.lastIndexOf(inBracket ? ']' : ')');
      const last = parentEnd > 0 ? str.lastIndexOf(']', parentEnd - 1) : -1;
      cache[key] = last < 0 ? Infinity : str.length - last;
    }
    const distance = str.length - index;
    if (distance <= cache[key]) return;
    // The same suffix may first be visited as suppressed text inside another
    // reference and later as independent rich text.
    return distance + ':' + context;
  }

  // Inside the original word an unfinished marker is name text. In a label
  // the same marker can open a required group. A nested bracket always scans
  // its label, even if it starts and ends within the first word.
  function keySuffix(end, start, wordEnd, rejected) {
    return (
      (rejected ? 'field:' : start < wordEnd ? 'word:' : 'label:') +
      (end - start)
    );
  }

  // A closer inside a punctuation-bearing key belongs to that key only if the
  // reference can still end beyond it. Complete elements following that point
  // keep their own delimiters, including those in attached attributes.
  // Store suffix distances so a reader can commit the very same closer,
  // including across independent slices ending at the same boundary.
  function referenceCloser(str, start, wordEnd, parent, state) {
    let rejected;
    if (str[start - 1] === ']' && str[start] === '(') {
      const attributes = prospectiveAttributes(str, state, start, parent);
      if (attributes?.end === -1)
        rejected = rejectedAttributes(start, attributes.after);
      else if (attributes) start = attributes.end;
    }
    start = keySiblingStart(str, start);
    const cache = state.cache ?? state;
    const keys = (cache.keys ??= {});
    const mode = parent.rich ? 'rich' : 'literal';
    const {closers, unclosed} = (keys[mode] ??= {
      closers: new Map(),
      unclosed: new Set(),
    });
    const position = keySuffix(str.length, start, wordEnd, rejected);
    function selected() {
      const distance = closers.get(position);
      return distance === -1 ? -1 : str.length - distance;
    }
    if (closers.has(position)) return selected();

    // An adjacent element can itself contain an opaque reference. Resolve its
    // suffix first, without recursive scans down the rest of the line. Each
    // dependency starts strictly farther to the right than the one awaiting it.
    const task = {
      rich: parent.rich,
      start,
      wordEnd,
      closers,
      unclosed,
      rejected,
    };
    if (cache.probing) {
      cache.pending = task;
      return -1;
    }
    const work = [task];
    const probes = {
      keys,
      probing: true,
      referenceWord: cache.referenceWord,
      suffixes: (cache.suffixes ??= {}),
    };
    while (work.length) {
      const current = work.at(-1);
      const suffix = keySuffix(
        str.length,
        current.start,
        current.wordEnd,
        current.rejected,
      );
      // Beyond the name, a candidate needs a bracket outside complete groups.
      // Resolve each group's own escapes first, including for dependent trials.
      // Only publish the result once the outside scan has finished.
      if (
        !current.rejected &&
        current.start >= current.wordEnd &&
        outsideBoundary(str, state, current.start, {literal: ']'}) === -1
      ) {
        if (cache.pending) return -1;
        current.closers.set(suffix, -1);
        work.pop();
        continue;
      }
      const label = bracketFrame(current.rich ? '@' : '!', false, true);
      label.identifier = false;
      if (current.rejected)
        markRejected(label, current.start, current.rejected);
      const probe = {...current, results: new Map(), cache: probes};
      const found = scanCompleteInline(
        str,
        current.start,
        label,
        undefined,
        probe,
      );
      if (probes.pending) {
        work.push(probes.pending);
        probes.pending = undefined;
        continue;
      }
      // Publish only suffixes independent of a sibling's escape choices.
      for (const [suffix, result] of probe.results)
        current.closers.set(suffix, result);
      current.closers.set(suffix, found === -1 ? -1 : str.length - found);
      work.pop();
    }
    return selected();
  }

  // Escaping a marker preserves its spelling in a name. Its paired
  // delimiters still belong together at every nesting depth.
  function nameMarker(str, i) {
    const marker = str[i] === '\\' ? i + 1 : i;
    return isInlineStart(str, marker) ? marker : -1;
  }

  // Only delimiters and escapes have meaning within an identifier. Do not
  // dispatch into tag heads, resource fields, attributes or label grammars.
  function opaqueGroupEnd(word, first) {
    const closers = [word[first] === '(' ? ')' : ']'];
    for (let i = first + 1; i < word.length; i++) {
      const ch = word[i];
      const marker = nameMarker(word, i);
      if (marker !== -1) {
        i = marker + 1;
        closers.push(word[i] === '(' ? ')' : ']');
      } else if (ch === '\\') {
        i++;
      } else if (ch === closers.at(-1)) {
        closers.pop();
        if (!closers.length) return i;
      } else if (ch === '(' && closers.at(-1) === ')') {
        closers.push(')');
      }
    }
    return -1;
  }

  // A reference key is one opaque word. A complete group wholly inside the key
  // can protect a literal ']', just as it does in existing bracketed spellings.
  // An incomplete example in the name cannot consume its rich label or closer.
  function referenceIdentifierEnd(str, start, parent, state) {
    let word, nextClose, lastParen, lastBracket;
    const cache = state.cache ?? state;
    // The whole word may already have been bounded by another reading.
    const known = cache.referenceWord;
    const position = str.length - start;
    let wordEnd =
      known && position <= known.start && position >= known.end
        ? str.length - known.end
        : undefined;
    for (let i = start; i < str.length; ) {
      const ch = str[i];
      if (
        ch === ']' ||
        (wordEnd === undefined ? whitespaceRe.test(ch) : i >= wordEnd)
      )
        return i;
      const escaped = ch === '\\';
      const marker = nameMarker(str, i);
      if (marker !== -1) {
        const payload = marker + 2;
        const delimiter = str[marker + 1];
        if (word === undefined) {
          // Adjacent references may all be part of the same whitespace-free
          // word. Its endpoint and last parenthesis are shared by suffix scans.
          const position = str.length - payload;
          let bounds = cache.referenceWord;
          if (!bounds || position > bounds.start || position < bounds.end) {
            let end = payload;
            let paren = Infinity;
            while (end < str.length && !whitespaceRe.test(str[end])) {
              if (str[end] === ')') paren = str.length - end;
              end++;
            }
            bounds = cache.referenceWord = {
              start: position,
              end: str.length - end,
              paren,
            };
          }
          wordEnd = str.length - bounds.end;
          word = str.slice(start, wordEnd);
          nextClose = word.indexOf(']');
          lastParen = str.length - bounds.paren - start;
          lastBracket = str.lastIndexOf(']') - start;
        }
        if (nextClose !== -1 && nextClose < payload - start)
          nextClose = word.indexOf(']', payload - start);
        if (nextClose === -1) return start + word.length;
        if (
          nextClose < lastBracket &&
          (delimiter === '[' || nextClose < lastParen)
        ) {
          const end = opaqueGroupEnd(word, marker + 1 - start);
          if (end >= nextClose && end < lastBracket) {
            const close = referenceCloser(
              str,
              start + end + 1,
              start + word.length,
              parent,
              state,
            );
            if (close !== -1) {
              // A closer inside this word still needs the opaque name
              // grammar. Beyond the separator the winning literal label is
              // complete. Re-reading it would forget protected siblings.
              if (parent.image && close >= wordEnd) return close;
              i = start + end + 1;
              continue;
            }
            // The short key would release the rest of this word into
            // prose. Its continuation still has to close the wrapper.
            parent.disputedName = true;
          }
        }
      }
      i += escaped && str[i + 1] && !whitespaceRe.test(str[i + 1]) ? 2 : 1;
    }
    return str.length;
  }

  // This is an upper bound on the image, not a choice of the wrapper's
  // actual end. The wrapper still checks the following prose and fields.
  // Bound every part of the image grammar, including name lookahead, to
  // the same prefix, with its own cache of suffix positions.
  function enclosedImageEnd(str, state, start, required) {
    if (str.indexOf(')', start) === -1) return -1;
    // Each ']' suggests where outside prose could resume. Only the
    // continuation grammar can tell us which ')' is free there. The
    // image reader then decides whether that prefix is actually viable.
    const bounds = new Set();
    let shared, fallback;
    for (
      let at = str.indexOf(']', start);
      at !== -1 && (!shared || at < shared.limit);
      at = str.indexOf(']', at + 1)
    ) {
      const limit = outsideBoundary(str, state, at + 1);
      if (state.cache?.pending) return -1;
      if (limit === -1 || bounds.has(limit)) continue;
      bounds.add(limit);
      const close = scanCompleteInline(
        str.slice(0, limit),
        start,
        bracketFrame('!', false, true),
        prefixCache(state, str.length - limit),
      );
      if (close === -1) continue;
      if (required <= 1) return close;
      const end = outsideClosingParen(str, state, limit + 1, required - 1);
      if (end !== -1) {
        if (!shared || end >= shared.limit) return close;
        // A shorter prefix would leave part of the complete child outside
        // its wrapper. Keep it only if the shared parent cannot close.
        fallback ??= close;
        continue;
      }
      if (state.cache?.pending) return -1;
      // This prefix can close the immediate wrapper. Prefer a reading
      // that also closes its ancestors independently, but never search
      // inside a later wrapper for a different image label.
      if (!shared || shared.limit > limit) shared = {limit, close};
    }
    if (
      shared &&
      enclosingEnd(str, state, shared.limit + 1, required - 1) !== -1
    )
      return shared.close;
    return fallback ?? -1;
  }

  // The lexer sees only the field passed to it. During boundary discovery
  // the input still includes following groups and possibly other cells.
  // Before accepting a malformed variable's extent, check for a closer
  // that belongs to the enclosing prose. Pairs inside the spelling keep
  // their usual grammar. The name stops before the first closing brace.
  function variableLength(str, start, frame) {
    const {name, length, error} = parseVariableAt(str, start);
    if (!error || length === undefined) return length;
    const bracket = frame.kind === 'bracket';
    if (!name.includes(bracket ? ']' : ')')) return length;
    const prose = bracket
      ? bracketFrame('@', false, true)
      : parenFrame('*', false, frame.referenceText);
    prose.identifier = false;
    prose.stop = true;
    if (scanCompleteInline(name, 0, prose) === -1) return length;
  }

  // Releasing an escaped opener makes its payload ordinary prose again.
  // Count just the free closers before the next child. A completed
  // descendant can release one parenthesis without closing every ancestor.
  function remainingParens(str, start, limit, required) {
    const scope = {};
    while (required > 0 && start < limit) {
      const close = outsideBoundary(str, scope, start, {limit});
      if (close === -1) break;
      start = close + 1;
      required--;
    }
    return required;
  }

  // A child may use only punctuation left outside complete following
  // groups. Close the remaining prose up to each enclosing reference before
  // reserving the outer prose. A provisional sibling starts its own scope.
  function leavesEnclosingDelimiters(str, state, start) {
    const {stack} = state;
    // The candidate already closed the child itself.
    let required = stack.at(-1).requiredParens - 1;
    // One earlier exit can account for several open frames. Count it
    // once and only within the current label.
    let released = 0;
    let earlier;
    for (let i = stack.length - 1; i > 0; i--) {
      if (stack[i].afterEscape !== undefined) break;
      const parent = stack[i - 1];
      // A tentative pair can already hide the wrapper's closer,
      // even in a completed child. Preserve the following element
      // while the earlier escape can still give that closer back.
      const reference =
        parent.kind === 'bracket' &&
        (parent.directEscape || parent.innerBracket);
      const hidden = parent.swallowedParen ?? parent.innerParen;
      if (hidden || reference) {
        const remaining = remainingParens(
          str,
          hidden?.payload ?? parent.escapeEnd,
          state.end - stack[i].position,
          hidden?.requiredParens ?? parent.requiredParens,
        );
        // An unfinished formatting frame may end before the following
        // child. A completed child of a label cannot release punctuation
        // across the label boundary.
        if (
          hidden &&
          parent.kind !== 'bracket' &&
          remaining < parent.requiredParens
        )
          earlier = {hidden, limit: state.end - stack[i].position};
        released = Math.max(released, parent.requiredParens - remaining);
      }
      if (parent.kind !== 'bracket' || reference || parent.escapedOpener)
        continue;
      // Check the earlier prefix with this label's actual obligations.
      // A following complete link need not surrender its own ']'.
      if (
        earlier &&
        outsideBoundary(
          str.slice(0, earlier.limit),
          prefixCache(state, str.length - earlier.limit),
          earlier.hidden.payload,
          {
            labelDepth: Math.max(
              0,
              earlier.hidden.requiredParens - parent.requiredParens,
            ),
          },
        ) !== -1
      ) {
        required = parent.requiredParens;
        released = 0;
        earlier = undefined;
        continue;
      }
      const close = outsideBoundary(str, state, start, {
        labelDepth: Math.max(0, required - parent.requiredParens - released),
      });
      if (close === -1) return false;
      start = close + 1;
      if (parent.trailingAttributes)
        start = acceptedAttributeEnd(str, start, parent);
      required = parent.requiredParens;
      released = 0;
      earlier = undefined;
    }
    return (
      outsideClosingParen(
        str,
        state,
        start,
        Math.max(0, required - released),
      ) !== -1
    );
  }

  // The bounded term already has a reading. A competing escaped
  // example in the surrounding prose can claim its ')' only if
  // that example can close independently of every enclosing label.
  function availableTermEnd(str, state, start, end, separator) {
    while (start < end) {
      const next = outsideBoundary(str, state, start, {term: true});
      if (next === -1 || next > end) return false;
      if (next === end) return true;
      if (str[next] === ')') {
        start = next + 1;
        continue;
      }
      const payload = next + 3;
      const bracket = outsideBoundary(str, state, payload, {literal: ']'});
      if (state.cache?.pending) return false;
      // The word reader already decided which of its openers paired.
      // In the possible title, protect an independent escaped example
      // only if the label still closes outside any attached attributes.
      if (bracket > end && next >= separator) {
        const label = state.stack.findLast((frame) => frame.kind === 'bracket');
        const after = label?.attributes
          ? acceptedAttributeEnd(str, bracket + 1, label)
          : bracket + 1;
        if (leavesEnclosingDelimiters(str, state, after)) return false;
      }
      start = bracket === -1 || bracket > end ? payload : bracket + 1;
    }
    return start === end;
  }

  // Use a private suffix cache for the word. Keep all child and field
  // positions in the enclosing reading's coordinate system.
  function abbreviationTerm(str, start, separator, referenceText, state) {
    const term = parenFrame('*', false, referenceText);
    term.stop = true;
    let deferred;
    // A following group can start in the word and finish in what
    // looks like the title. Look for independent groups from the
    // first hidden closer, even inside the disputed escaped pair.
    term.acceptEnd = (word, end) => {
      if (
        availableTermEnd(str, state, word.innerParen.after, end, separator) &&
        leavesEnclosingDelimiters(str, state, end + 1)
      )
        return true;
      deferred ??= {end, reading: word.reading};
      return false;
    };
    term.continueInTitle = (word) => {
      if (deferred) return -1;
      const title = parenFrame('?', false);
      title.resource = null;
      title.stop = true;
      title.depth = word.depth;
      const end = scanCompleteInline(str, separator, title);
      if (end !== -1 && word.innerParen && !term.acceptEnd(word, end))
        return -1;
      return end;
    };
    const end = scanCompleteInline(str.slice(0, separator), start, term);
    if (end === -1 && deferred) return deferred;
    return {end, reading: term.reading, remainingDepth: term.remainingDepth};
  }

  function scanInlineContexts(str, state, start) {
    let i = state.resume ?? start;
    state.resume = undefined;
    let disputedEnd = state.literalProbe
      ? undefined
      : state.stack[0].disputedEnd;

    // A literal trial owns only its prefix. Lookahead, including the last
    // possible closer for an escaped opener, must see the same boundary as
    // the loop. Keep state.end for the positions of inherited frames.
    if (state.limit !== undefined) str = str.slice(0, state.limit);
    while (i < str.length) {
      if (state.cache?.pending) return -1;
      const ch = str[i];
      const next = str[i + 1];
      const delimiter = str[i + 2];
      const frame = state.stack[state.stack.length - 1];

      if (!state.literalProbe && i >= frame.siblingLimit) return -1;

      // Every mandatory reference still open at a disputed ')' needs a free
      // ']' beyond it. An escaped pair may already hold that reference's own
      // closer, so finish its sibling trial before declaring it unfinished.
      // Check before reading a name that would extend beyond this boundary.
      if (
        disputedEnd !== undefined &&
        (i >= disputedEnd ||
          (frame.identifier && str.lastIndexOf(']', disputedEnd - 1) < i))
      ) {
        for (const open of state.stack)
          if (
            open.kind === 'bracket' &&
            open.directEscape === undefined &&
            open.innerBracket === undefined &&
            referenceCloser(str, disputedEnd, disputedEnd, open, state) === -1
          )
            return -1;
        if (i >= disputedEnd) disputedEnd = undefined;
      }

      if (
        ch === ']' &&
        frame.keyCandidate &&
        frame.resource !== '"' &&
        frame.resource !== "'"
      )
        frame.keyCloser ??= i;

      if (state.keyProbe && state.stack.length === 1) {
        if (i === frame.keyBoundary && !frame.directEscape) {
          const known = state.keyProbe.closers.get(
            keySuffix(state.end, i, state.keyProbe.wordEnd),
          );
          if (known !== undefined) return known === -1 ? -1 : state.end - known;
        }
        if (
          i < state.keyProbe.wordEnd &&
          ch !== ']' &&
          (ch === '\\' || (i > state.keyProbe.start && i !== frame.keyBoundary))
        ) {
          // Only a completed group can start a new sibling inside the word.
          // Leave punctuation and escaped markers joined to key characters
          // to referenceIdentifierEnd, which bounds them by the word itself.
          i += ch === '\\' && i + 1 < state.keyProbe.wordEnd ? 2 : 1;
          continue;
        }
      }

      if (state.outside && state.stack.length === 1) {
        // A child of ordinary parenthesized prose is still independent.
        // Only a free continuation can share a suffix result or complete
        // an outside reservation. Nested prose keeps its current depth.
        const free = frame.depth === 1;
        if (free) {
          const position = state.end - i;
          const result = state.outside.boundaries.get(position);
          if (result !== undefined)
            return result === -1 ? -1 : state.end - result;
          state.outside.visited.push(position);
        }
        const groups = state.outside.groups;
        if (groups && (next === '(' || next === '[')) {
          const sibling = scanSibling(str, i, groups);
          if (groups.pending !== undefined) return -1;
          if (sibling && sibling.kind !== 'literal') {
            const group = sibling.after;
            // A complete intervening element keeps its closing parenthesis.
            // Continue in the same suffix cache until a free closer appears.
            if (free && groups.reserve)
              return outsideBoundary(str, groups, group, {
                reserve: groups.reserve,
                required: groups.required,
              });
            i = group;
            continue;
          }
          if (sibling && state.outside.literal) {
            // Only the enclosing literal reading can own a delimiter here.
            // Don't cache the interior as independently scanned prose.
            while (i < sibling.after) {
              if (str[i] === state.outside.literal) return i;
              i += str[i] === '\\' ? 2 : 1;
            }
            continue;
          }
        }
        // The outside scan has no parent closer to reserve. An escaped
        // example can protect even the last ')' if it pairs. Resolve its
        // bracket outside following groups before skipping any of its text.
        if (
          ch === '\\' &&
          delimiter === '[' &&
          bracketShorthandBySigil[next] !== undefined
        ) {
          // A term owns its enclosing requirements. Cache the next
          // disputed opener and let the term check its own parents.
          if (state.outside.term) return i;
          const last = (state.lastOutsideBracket ??= str.lastIndexOf(']'));
          const start = i + 3;
          if (last < start) {
            i = start;
            continue;
          }
          const end = groups
            ? outsideBoundary(str, groups, start, {literal: ']'})
            : scanCompleteInline(
                str,
                start,
                bracketFrame(next, true, true, frame),
              );
          if (groups?.pending) return -1;
          i = end === -1 ? start : end + 1;
          continue;
        }
        if (state.outside.literal) {
          if (ch === state.outside.literal) return i;
          i += ch === '\\' ? 2 : 1;
          continue;
        }
      }

      if (frame.identifier) {
        frame.identifier = false;
        if (frame.image && frame.requiredParens) {
          state.enclosedImage = true;
          if (state.reserveClosers) {
            const close = enclosedImageEnd(str, state, i, frame.requiredParens);
            if (close !== -1) {
              i = close;
              continue;
            }
          }
        }
        i = referenceIdentifierEnd(str, i, frame, state);
        continue;
      }

      if (frame.kind === 'interpolation' && !frame.headRead) {
        frame.headRead = true;
        const head = inlineHead(str, i);
        // A later unfinished list leaves the cursor at its opener.
        // Earlier fields have already closed, including on colon parents.
        frame.reading?.field(i, head.end, head.end);
        if (!head.complete) {
          frame.headEnd = str.length;
          frame.reading?.field(head.end, str.length);
          break;
        }
        frame.headEnd = head.end;
        frame.rich = head.rich;
        i = head.end;
        continue;
      }

      // The title is data. A complete child in an unquoted term must
      // choose all its delimiters within the same word the visible reader
      // will receive. Keep that scan's suffix offsets private to the word.
      if (frame.abbreviation && frame.resource === 'start') {
        const field = readLeadingField(str.slice(i));
        if (!field.quoted) {
          frame.resource = null;
          if (i + field.end === str.length) {
            // Already bounded. Nested terms in this word share this scan.
            frame.rich = true;
          } else if (field.end) {
            const term = abbreviationTerm(
              str,
              i,
              i + field.end,
              frame.referenceText,
              state,
            );
            frame.reading?.include(term.reading);
            if (term.end !== -1) {
              // This may be a close in the word or in its literal title.
              i = term.end;
            } else {
              // Only ordinary prose parentheses may span the separator.
              frame.depth = term.remainingDepth;
              frame.requiredParens += frame.depth - 1;
              i += field.end;
            }
            continue;
          }
        }
      }

      const activeText =
        frame.rich && (frame.kind !== 'text-paren' || frame.resource === null);
      // In active text the lexical variable owns its whole spelling, even
      // when a trial must reject its name. A missing brace gives no extent.
      if (activeText && ch === '#' && next === '{') {
        const length = variableLength(str, i, frame);
        if (length !== undefined) {
          i += length;
          continue;
        }
      }

      // Escaped shorthand openers retain their paired closer. Rich text inside
      // those pairs can still contain active markup.
      if (ch === '\\' && (frame.kind === 'bracket' || activeText)) {
        if (activeText && next === '#' && delimiter === '{') {
          i += 3;
          continue;
        }
        if (
          frame.rich &&
          delimiter === '(' &&
          parenShorthandBySigil[next] !== undefined
        ) {
          // Escaped shorthand contributes a literal opening parenthesis.
          // Let ordinary prose count it, including across a field boundary.
          // Bracket labels need a frame to protect the paired example.
          if (frame.kind === 'bracket') {
            pushInlineFrame(
              state,
              parenFrame(next, true, frame.referenceText),
              i,
            );
            i += 3;
          } else i += 2;
          continue;
        }
        if (delimiter === '[' && bracketShorthandBySigil[next] !== undefined) {
          if (state.keyProbe) frame.keyEscape = true;
          const child = bracketFrame(next, true, false, frame);
          const opener = escapedBracketOpener(str, state, i, frame);
          // The available brackets depend only on this suffix. Whether
          // this reading can pair them is a separate decision, regardless
          // of whether it came from a local retry or a shared cache.
          const canPair =
            opener !== undefined &&
            !state.literalOpeners?.has(opener) &&
            !state.cache?.unpaired?.has(opener);
          // A later example can pair in the prose outside a closed wrapper.
          // Before replacing the earlier exit, check for a free bracket
          // or enough spare parentheses beyond the complete groups.
          if (
            frame.image &&
            !state.literalProbe &&
            !state.keyProbe &&
            followsClosedWrapper(str, frame, i, state.cache?.reserve) &&
            outsideBoundary(str, state, i, {literal: ']'}) === -1 &&
            (opener === undefined ||
              outsideClosingParen(
                str,
                state,
                frame.escapeEnd,
                frame.requiredParens,
                {minimum: i},
              ) === -1)
          )
            return -1;
          if (!canPair) {
            if (state.closedSiblings?.has(opener)) frame.recoveredImage = true;
            i += 3;
            continue;
          }
          pushInlineFrame(state, child, i);
          child.escapedOpener = {key: opener, inField: child.inField};
          i += 3;
          continue;
        }
      }

      if (frame.kind === 'text-paren') {
        // A link's first field is a literal resource. Only its explicit label
        // admits nested syntax; image alternatives, abbr titles and code remain
        // literal throughout. Track a quoted URL only to locate its field end.
        if (frame.resource === 'start') {
          if (/[ \t\r\n]/.test(ch)) {
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            frame.resource = ch;
            frame.headEnd = str.length;
            frame.field = frame.reading?.field(i, str.length);
            i++;
            continue;
          }
          frame.resource = 'unquoted';
        } else if (frame.resource === 'unquoted') {
          if (whitespaceRe.test(ch)) frame.resource = null;
        } else if (frame.resource !== null) {
          if (ch === '\\' && next !== undefined) {
            i += 2;
            continue;
          }
          if (ch === frame.resource) {
            frame.resource = null;
            frame.headEnd = i + 1;
            if (frame.field) frame.field.end = i + 1;
          }
          i++;
          continue;
        }

        if (frame.rich && frame.resource === null) {
          let child;
          if (next === '(' && parenShorthandBySigil[ch] !== undefined)
            child = parenFrame(ch, false, frame.referenceText);
          else if (next === '[' && bracketShorthandBySigil[ch] !== undefined)
            child = bracketFrame(ch, false, false, frame);
          if (child) {
            pushInlineFrame(state, child, i);
            i += 2;
            continue;
          }
        }
        // This bracket could have closed the label on the earlier
        // reading. Its attributes and independent following groups
        // keep their punctuation if the prose needs a later exit.
        if (frame.label && ch === ']') {
          const outside = acceptedAttributeEnd(str, i + 1, frame.label);
          const close = outsideClosingParen(str, state, outside, frame.depth);
          if (close === -1) return -1;
          return outsideBoundary(str, state, close + 1, {literal: ']'});
        }
        if (ch === '\\' && (next === '\\' || next === '(' || next === ')')) {
          i += 2;
        } else if (ch === '(') {
          frame.depth++;
          // Ordinary depth in an abbreviation can pass to its title.
          // Only actual child wrappers need to close within this field.
          if (!frame.continueInTitle) frame.requiredParens++;
          i++;
        } else if (ch === ')') {
          frame.depth--;
          if (frame.depth === 0) {
            const finished = finishInlineFrame(str, state, frame, i);
            if (finished.end !== undefined) return finished.end;
            i = finished.next;
          } else {
            if (!frame.continueInTitle) frame.requiredParens--;
            i++;
          }
        } else {
          i++;
        }
        continue;
      }

      if (frame.kind === 'expression') {
        if (frame.quote !== null) {
          if (ch === '\\' && next !== undefined) {
            i += 2;
          } else {
            if (ch === frame.quote) frame.quote = null;
            i++;
          }
        } else if (ch === "'" || ch === '"') {
          frame.quote = ch;
          i++;
        } else if (ch === '(') {
          frame.depth++;
          i++;
        } else if (ch === ')') {
          frame.depth--;
          if (frame.depth === 0) {
            if (frame.field) frame.field.end = i + 1;
            popInlineFrame(str, state, frame, i);
            // Outside prose begins after the attached attributes. Replaying
            // them as prose would change how quotes and backslashes bind.
            if (frame.afterEscape !== undefined) {
              const parent = state.stack.at(-1);
              parent.escapeEnd = i + 1;
              if (!parent.requiredParens)
                limitSibling(str, state, parent, i + 1);
            }
          }
          i++;
        } else {
          i++;
        }
        continue;
      }

      if (frame.kind === 'interpolation') {
        if (ch === '\\') {
          i += next === undefined ? 1 : 2;
          continue;
        }

        if (frame.rich) {
          if (next === '(' && parenShorthandBySigil[ch] !== undefined) {
            pushInlineFrame(
              state,
              parenFrame(ch, false, frame.referenceText),
              i,
            );
            i += 2;
            continue;
          }
          if (next === '[' && bracketShorthandBySigil[ch] !== undefined) {
            pushInlineFrame(state, bracketFrame(ch, false, false, frame), i);
            i += 2;
            continue;
          }
        }

        if (ch === '(') {
          frame.depth++;
          frame.requiredParens++;
          i++;
        } else if (ch === ')') {
          if (frame.depth > 0) {
            frame.depth--;
            frame.requiredParens--;
            i++;
          } else {
            const finished = finishInlineFrame(str, state, frame, i);
            if (finished.end !== undefined) return finished.end;
            i = finished.next;
          }
        } else {
          i++;
        }
        continue;
      }

      if (ch === '\\') {
        i += next === undefined ? 1 : 2;
        continue;
      }

      // An optional escaped pair may have borrowed this reference's own ']'.
      // Following constructs and appended attributes then belong to its outside
      // text, so their payloads cannot lend the reference another delimiter.
      // This boundary check does not change the literal image's rendered text.
      if (
        state.keyProbe &&
        (!frame.rich ||
          (state.stack.length === 1 && i < state.keyProbe.wordEnd)) &&
        isInlineStart(str, i)
      ) {
        const cache = state.keyProbe.cache;
        if (
          !(i < frame.rejectedUntil) &&
          // A literal image label can recover escapes inside an unfinished
          // field. In the name itself an incomplete marker is just spelling.
          (next === '[' ||
            (frame.image && i >= state.keyProbe.wordEnd) ||
            hasSiblingCloser(
              str,
              i,
              str.length,
              0,
              (cache.parenOffsets ??= []),
            ))
        ) {
          const sibling = scanSibling(str, i, cache, undefined, next === '(');
          if (cache.pending) return -1;
          if (sibling?.kind === 'group') {
            const child = openingFrame(str, i);
            pushInlineFrame(state, child, i);
            popInlineFrame(str, state, child, sibling.after - 1);
            // Once the key has ended, the same outside delimiter rule
            // protects following groups as in the literal label reading.
            if (
              frame.image &&
              i >= state.keyProbe.wordEnd &&
              (frame.directEscape || frame.innerBracket)
            )
              limitSibling(str, {cache}, frame, sibling.after);
            if (cache.pending) return -1;
            i = sibling.after;
            continue;
          }
          if (sibling?.kind === 'diagnostic') return -1;
          if (sibling) markRejected(frame, i, sibling);
        }
        // An incomplete marker within the same opaque word remains key text.
        // Literal image labels likewise admit an unpaired opening parenthesis.
        if (next === '(') {
          i += 2;
          continue;
        }
      }
      if (next === '(' && parenShorthandBySigil[ch] !== undefined) {
        const possibleSibling =
          frame.rich || i < frame.rejectedUntil
            ? undefined
            : possibleSiblingOpener(
                str,
                state,
                i,
                (frame.directEscape ?? frame.innerBracket)?.key,
              );
        if (frame.rich || possibleSibling !== undefined) {
          const referenceText =
            possibleSibling === undefined
              ? frame.referenceText
              : state.stack.at(-2)?.referenceText;
          const child = parenFrame(ch, false, referenceText);
          child.afterEscape = possibleSibling;
          pushInlineFrame(state, child, i);
          i += 2;
          continue;
        }
      }

      if (next === '[' && bracketShorthandBySigil[ch] !== undefined) {
        // Reclaiming an escaped pair in this label or a nested one can close
        // the entire reference. It can stay open only with a bracket outside
        // the following independent groups, even inside another wrapper.
        const claim = frame.directEscape ?? frame.innerBracket;
        // A bracket in a rejected field is still part of its enclosing
        // label. It cannot start an independent trial or own attributes.
        const rejected = i < frame.rejectedUntil;
        let owner =
          rejected || frame.directEscape === undefined
            ? frame
            : state.stack.at(-2);
        if (
          claim !== undefined &&
          !rejected &&
          !state.literalProbe &&
          !state.keyProbe
        ) {
          // If the enclosing scope already has a closer, this proposal
          // can only use the prefix before it. Otherwise a later free
          // bracket is still needed to keep the current label open.
          const limit = frame.siblingLimit;
          if (
            limit === undefined &&
            outsideBoundary(str, state, i, {literal: ']'}) === -1
          ) {
            const close = attachedImageEnd(str, state, frame, i);
            if (close === undefined) return -1;
            const finished = finishInlineFrame(str, state, frame, close);
            if (finished.end !== undefined) return finished.end;
            i = finished.next;
            continue;
          }
          if (frame.directEscape !== undefined) {
            const cache =
              limit === undefined
                ? state.cache ?? state
                : prefixCache(state, str.length - limit);
            const sibling = scanSibling(str.slice(0, limit), i, cache);
            if (cache.pending) return -1;
            // A rejected reference belongs to the literal label. Keep its
            // interior fields in that grammar through the entire proposal.
            if (sibling?.kind === 'diagnostic') return -1;
            if (!sibling || sibling.kind === 'literal') {
              owner = frame;
              if (sibling) markRejected(frame, i, sibling);
            }
          }
        }
        const child = bracketFrame(ch, false, false, owner);
        if (
          state.keyProbe &&
          owner?.referenceText &&
          state.keyProbe.rich === child.rich &&
          state.keyProbe.unclosed.has(state.end - i)
        )
          return -1;
        if (state.keyProbe && child.attributes && !(i < frame.rejectedUntil)) {
          // A possible sibling owns its attributes under its own reference
          // rules. Actual nested references retain their parent's grammar.
          child.trailingAttributes = true;
          child.image = ch === '!';
        }
        pushInlineFrame(state, child, i);
        i += 2;
        continue;
      }

      // A later reference in a literal trial can already have its own ']'.
      // Before pairing its escape into the next group, see whether the prose
      // after that bracket can close the whole current scope. Repeat the same
      // check when counting available closers in the bounded prefix.
      if (
        ch === ')' &&
        (state.enclosing || (state.outside && state.limit !== undefined)) &&
        frame.escapeEnd > start
      ) {
        const scope = state.stack[0];
        const free = outsideClosingParen(
          str,
          state.enclosing ?? state,
          frame.escapeEnd,
          frame.requiredParens - (scope.ancestorParens ?? 0),
          {referenceText: scope.referenceText},
        );
        if (state.enclosing?.cache?.pending) return -1;
        if (free >= i) return free;
      }
      // Another complete group can start before the tentative pair
      // ends. Keep the first possible exit even through nested children.
      if (ch === ')' && frame.escapedOpener !== undefined)
        frame.swallowedParen ??= {
          ...frame.escapedOpener,
          after: i + 1,
          payload: state.end - frame.position + 3,
          requiredParens: frame.requiredParens,
        };
      if (ch === ']') {
        const finished = finishInlineFrame(str, state, frame, i);
        if (finished.end !== undefined) return finished.end;
        i = finished.next;
      } else {
        i++;
      }
    }

    state.exhausted = true;
    return -1;
  }

  /**
   * Scan bracket content for `@[...]`, `![...]`, and `^[...]` shorthands.
   * Nested inline constructs delegate to their own text/expression boundary
   * grammar, so literal `]` characters inside them cannot close this bracket.
   * Escaped shorthand openers likewise retain a paired literal closer.
   *
   * @param {string} str - The string to scan
   * @param {number} start - The index to start scanning from
   * @returns {{end: number, src: string} | null}
   */
  function parseBracketContent(str, start, sigil, cache) {
    const end = scanCompleteInline(
      str,
      start,
      bracketFrame(sigil, false, true),
      cache,
    );
    return end === -1 ? null : {end, src: str.substring(start, end)};
  }

  function findInterpolationEnd(str, referenceText, cache) {
    const frame = parenFrame('#', false, referenceText);
    frame.stop = true;
    return scanCompleteInline(str, 0, frame, cache);
  }

  return {
    readHead,
    findInterpolationEnd,
    parseBracketContent,
    parseTextUntil,
    scanInlineGroupAt,
  };
};
