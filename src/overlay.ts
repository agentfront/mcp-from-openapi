import { OverlayError, type ParseError } from './errors';
import { MAX_REPEATED_TEXT, MAX_REPEATED_VALUES, assertBoundedExpansion, copySize } from './json-copy';

/** Most values the updates of an overlay may add to a document, the copy each target gets counted by itself */
export const MAX_OVERLAY_VALUES = 2_000_000;

/**
 * A single Overlay action (OpenAPI Overlay Specification 1.0.0).
 */
export interface OverlayAction {
  /** JSONPath expression selecting the nodes to act on (see supported subset below) */
  target: string;

  /** Human note; ignored by the processor */
  description?: string;

  /**
   * Value merged into each matched node: objects deep-merge, arrays append
   * the value, primitives are replaced.
   */
  update?: unknown;

  /** Remove each matched node from its parent instead of updating */
  remove?: boolean;
}

/**
 * An OpenAPI Overlay document. Applied to specs at load time (before
 * dereferencing and validation), overlays keep spec curation — agent-tuned
 * descriptions, `x-mcp` flags — in a small separate file that survives every
 * regeneration of the source spec.
 */
export interface OverlayDocument {
  /** Overlay Specification version (1.x) */
  overlay: string;
  info?: { title?: string; version?: string };
  /** URL of the spec this overlay targets; informational here */
  extends?: string;
  actions: OverlayAction[];
}

/** A resolved JSONPath match: the node plus its parent slot (null parent = document root). */
interface Match {
  parent: Record<string, unknown> | unknown[] | null;
  key: string | number | null;
  value: unknown;
}

type Segment =
  | { kind: 'child'; name: string; recursive: boolean }
  | { kind: 'wildcard'; recursive: boolean }
  | { kind: 'index'; index: number; recursive: boolean }
  | { kind: 'filter'; field: string; op: 'exists' | '==' | '!='; literal?: unknown; recursive: boolean };

/**
 * Parse the supported JSONPath subset:
 *
 * - `$` root
 * - `.name` / `['name']` / `["name"]` — named child (quotes allow any chars)
 * - `.*` / `[*]` — wildcard over object values / array elements
 * - `[3]` — array index
 * - `[?(@.field)]` / `[?(@.field == 'v')]` / `[?(@.field != 42)]` — filters
 *   (literals: quoted strings, numbers, true/false)
 * - `..` before any of the above — recursive descent
 */
function parsePath(path: string): Segment[] {
  if (typeof path !== 'string' || !path.startsWith('$')) {
    throw new OverlayError(`Overlay target must be a JSONPath starting with '$'; received '${String(path)}'`, {
      target: path,
    });
  }

  const segments: Segment[] = [];
  let rest = path.slice(1);

  while (rest.length > 0) {
    let recursive = false;
    if (rest.startsWith('..')) {
      recursive = true;
      rest = rest.slice(2);
      // `..name` — recursive named child without brackets
      const bare = rest.match(/^([A-Za-z_][\w-]*)/);
      if (bare) {
        segments.push({ kind: 'child', name: bare[1], recursive });
        rest = rest.slice(bare[0].length);
        continue;
      }
    } else if (rest.startsWith('.')) {
      rest = rest.slice(1);
      if (rest.startsWith('*')) {
        segments.push({ kind: 'wildcard', recursive });
        rest = rest.slice(1);
        continue;
      }
      const bare = rest.match(/^([A-Za-z_][\w-]*)/);
      if (bare) {
        segments.push({ kind: 'child', name: bare[1], recursive });
        rest = rest.slice(bare[0].length);
        continue;
      }
      throw new OverlayError(`Invalid JSONPath segment after '.' in '${path}'`, { target: path });
    }

    if (!rest.startsWith('[')) {
      throw new OverlayError(`Invalid JSONPath segment at '${rest}' in '${path}'`, { target: path });
    }

    const bracket = matchBracket(rest, path);
    const inner = bracket.inner.trim();
    rest = bracket.rest;

    if (inner === '*') {
      segments.push({ kind: 'wildcard', recursive });
    } else if (/^-?\d+$/.test(inner)) {
      segments.push({ kind: 'index', index: parseInt(inner, 10), recursive });
    } else if (/^'.*'$/.test(inner) || /^".*"$/.test(inner)) {
      segments.push({ kind: 'child', name: inner.slice(1, -1), recursive });
    } else if (inner.startsWith('?(') && inner.endsWith(')')) {
      segments.push(parseFilter(inner.slice(2, -1).trim(), path, recursive));
    } else {
      throw new OverlayError(`Unsupported JSONPath selector '[${inner}]' in '${path}'`, { target: path });
    }
  }

  return segments;
}

/**
 * Extract a bracketed selector, respecting quotes (`['a[0]']`) AND nested
 * unquoted brackets (`[?(@['name'] == 'x')]`).
 */
function matchBracket(input: string, fullPath: string): { inner: string; rest: string } {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 1; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '[') {
      depth++;
    } else if (char === ']') {
      if (depth === 0) {
        return { inner: input.slice(1, i), rest: input.slice(i + 1) };
      }
      depth--;
    }
  }
  throw new OverlayError(`Unterminated '[' selector in '${fullPath}'`, { target: fullPath });
}

function parseFilter(expr: string, path: string, recursive: boolean): Segment {
  const match = expr.match(/^@(?:\.([A-Za-z_][\w-]*)|\['([^']*)'\]|\["([^"]*)"\])\s*(?:(==|!=)\s*(.+))?$/);
  if (!match) {
    throw new OverlayError(`Unsupported filter expression '?(${expr})' in '${path}'`, { target: path });
  }
  const field = match[1] ?? match[2] ?? match[3];
  const op = match[4] as '==' | '!=' | undefined;
  if (!op) {
    return { kind: 'filter', field, op: 'exists', recursive };
  }

  const raw = match[5].trim();
  let literal: unknown;
  if (/^'.*'$/.test(raw) || /^".*"$/.test(raw)) {
    literal = raw.slice(1, -1);
  } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
    literal = parseFloat(raw);
  } else if (raw === 'true' || raw === 'false') {
    literal = raw === 'true';
  } else {
    throw new OverlayError(`Unsupported filter literal '${raw}' in '${path}'`, { target: path });
  }
  return { kind: 'filter', field, op, literal, recursive };
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object';
}

/**
 * The matches and all their descendants, depth-first. Each container is
 * walked once, so nested matches (`$..a..b`) cost no more than the document,
 * and the walk keeps its own stack, so any depth is walked.
 */
function withDescendants(matches: Match[]): Match[] {
  const result: Match[] = [];
  const walked = new Set<object>();
  const stack = [...matches].reverse();
  while (stack.length > 0) {
    const match = stack.pop()!;
    result.push(match);
    const node = match.value;
    if (!isContainer(node) || walked.has(node)) continue;
    walked.add(node);
    const children: Match[] = Array.isArray(node)
      ? node.map((item, index) => ({ parent: node, key: index, value: item }))
      : Object.entries(node).map(([key, value]) => ({ parent: node, key, value }));
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  return result;
}

/**
 * Deduplicate matches by (parent, key) identity — consecutive recursive
 * segments (`$..a..b`) reach the same node through multiple scopes, and an
 * update must apply exactly once (a remove exactly one splice) per node.
 */
function dedupeMatches(matches: Match[]): Match[] {
  const seen = new Map<unknown, Set<unknown>>();
  const result: Match[] = [];
  for (const match of matches) {
    let keys = seen.get(match.parent);
    if (!keys) {
      keys = new Set();
      seen.set(match.parent, keys);
    }
    if (keys.has(match.key)) continue;
    keys.add(match.key);
    result.push(match);
  }
  return result;
}

function applySegment(matches: Match[], segment: Segment): Match[] {
  const scope: Match[] = segment.recursive ? withDescendants(matches) : matches;
  const next: Match[] = [];

  for (const match of scope) {
    const node = match.value;
    switch (segment.kind) {
      case 'child': {
        // Keys that reach Object.prototype are never matched. Literal
        // comparisons (not a shared Set) so static analysis recognizes the
        // prototype-pollution sanitizer (CodeQL js/prototype-polluting-assignment)
        const name = segment.name;
        if (
          isContainer(node) &&
          !Array.isArray(node) &&
          name !== '__proto__' &&
          name !== 'constructor' &&
          name !== 'prototype' &&
          Object.prototype.hasOwnProperty.call(node, name)
        ) {
          next.push({ parent: node, key: name, value: node[name] });
        }
        break;
      }
      case 'wildcard': {
        if (Array.isArray(node)) {
          node.forEach((item, index) => next.push({ parent: node, key: index, value: item }));
        } else if (isContainer(node)) {
          for (const [key, value] of Object.entries(node)) {
            next.push({ parent: node, key, value });
          }
        }
        break;
      }
      case 'index': {
        if (Array.isArray(node)) {
          const index = segment.index < 0 ? node.length + segment.index : segment.index;
          if (index >= 0 && index < node.length) {
            next.push({ parent: node, key: index, value: node[index] });
          }
        }
        break;
      }
      case 'filter': {
        // Filters select MEMBERS of the matched node (array elements or object values)
        const members: Match[] = Array.isArray(node)
          ? node.map((item, index) => ({ parent: node, key: index, value: item }))
          : isContainer(node)
            ? Object.entries(node).map(([key, value]) => ({ parent: node, key, value }))
            : [];
        for (const member of members) {
          if (!isContainer(member.value) || Array.isArray(member.value)) continue;
          const fieldValue = (member.value as Record<string, unknown>)[segment.field];
          const keep =
            segment.op === 'exists'
              ? fieldValue !== undefined
              : segment.op === '=='
                ? fieldValue === segment.literal
                : fieldValue !== segment.literal;
          if (keep) next.push(member);
        }
        break;
      }
    }
  }

  return next;
}

/** Structured merge per the Overlay spec: objects deep-merge, everything else replaces. */
function deepMerge(target: Record<string, unknown>, update: Record<string, unknown>): void {
  // Grows while it is read, one entry for each pair of objects to merge
  const pairs = [{ target, update }];
  for (const { target, update } of pairs) {
    for (const [key, value] of Object.entries(update)) {
      // Literal comparisons (not the shared Set) so static analysis recognizes
      // the prototype-pollution sanitizer (CodeQL js/prototype-polluting-function)
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const existing = target[key];
      if (isContainer(value) && !Array.isArray(value) && isContainer(existing) && !Array.isArray(existing)) {
        pairs.push({ target: existing as Record<string, unknown>, update: value as Record<string, unknown> });
      } else {
        target[key] = value;
      }
    }
  }
}

/**
 * Values the document given to `applyOverlay` may repeat through shared objects. Above the limit for a document to
 * load: in a dereferenced one each use of a component is the same object.
 */
const MAX_REPEATED_DOCUMENT_VALUES = 5_000_000;

/** The characters it may repeat: 40 for each of those values, where real descriptions have 15 to 25 */
const MAX_REPEATED_DOCUMENT_TEXT = 200_000_000;

/** The JSON text a copy of `value` is read from; `what` it is, for the error when there is none */
function copyText(value: unknown, what: string, maxRepeatedValues: number, maxRepeatedCharacters: number): string {
  try {
    assertBoundedExpansion(value, maxRepeatedValues, maxRepeatedCharacters);
  } catch (error: unknown) {
    const { context } = error as ParseError;
    const problem =
      context?.['maxRepeatedValues'] === undefined
        ? `its texts are repeated to more than ${maxRepeatedCharacters} characters`
        : `its shared objects expand to more than ${maxRepeatedValues} values`;
    throw new OverlayError(`${what} cannot be copied to apply the overlay: ${problem}`, context);
  }
  try {
    return JSON.stringify(value);
  } catch {
    throw new OverlayError(
      `${what} cannot be copied to apply the overlay: it holds a cycle, a value JSON cannot hold, or nesting too deep`,
      {},
    );
  }
}

/**
 * Apply an OpenAPI Overlay 1.0 document to a spec, returning a NEW document
 * (the input is never mutated). Actions run in order. An action whose target
 * matches nothing succeeds and changes nothing, per the Overlay
 * specification; for overlays given as `LoadOptions.overlays`, the generator
 * reports each such action in `getDiagnostics()`
 * (`OVERLAY_TARGET_UNMATCHED`).
 *
 * Update semantics: object targets deep-merge the update, array targets
 * append it, primitive targets are replaced. `remove: true` deletes matched
 * nodes (array elements are spliced, preserving order).
 *
 * Each target gets its own copy of the update. An overlay whose updates add
 * more than 2,000,000 values together is refused: an action can match what an
 * earlier one added, so a few of them can grow a document without end.
 *
 * @throws OverlayError when the overlay is malformed, a target uses syntax outside the supported subset, or the
 * document or an update cannot be copied
 */
export function applyOverlay<T extends object>(document: T, overlay: OverlayDocument): T {
  return applyOverlayActions(document, overlay).document;
}

/** An overlay action whose target matched nothing when its turn came. */
export interface UnmatchedAction {
  /** Its place in the overlay's `actions`, counted from 0 */
  index: number;
  target: string;
}

/**
 * `applyOverlay`, which also says which actions matched nothing. Internal
 * (not exported from the package): the generator turns them into diagnostics.
 */
export function applyOverlayActions<T extends object>(
  document: T,
  overlay: OverlayDocument,
): { document: T; unmatched: UnmatchedAction[] } {
  if (!overlay || typeof overlay !== 'object' || !Array.isArray(overlay.actions)) {
    throw new OverlayError('Overlay document must have an actions array', {});
  }

  // Overlays run before dereferencing, so the document is JSON-safe; one nested too deeply to copy is refused
  const result = JSON.parse(
    copyText(document, 'The document', MAX_REPEATED_DOCUMENT_VALUES, MAX_REPEATED_DOCUMENT_TEXT),
  ) as T;

  let added = 0;
  const unmatched: UnmatchedAction[] = [];
  for (const [index, action] of overlay.actions.entries()) {
    if (!action || typeof action !== 'object' || typeof action.target !== 'string') {
      throw new OverlayError(`Overlay action #${index} must have a string target`, { index });
    }
    if (action.update === undefined && action.remove !== true) {
      throw new OverlayError(`Overlay action #${index} needs 'update' or 'remove: true'`, {
        index,
        target: action.target,
      });
    }

    const segments = parsePath(action.target);
    let matches: Match[] = [{ parent: null, key: null, value: result }];
    for (const segment of segments) {
      matches = dedupeMatches(applySegment(matches, segment));
    }
    if (matches.length === 0) {
      unmatched.push({ index, target: action.target });
      continue;
    }

    if (action.remove === true) {
      // Group removals by parent: object keys delete directly; each array
      // parent's indices are spliced from the highest index down so earlier
      // splices never shift later ones. (A single global sort is NOT a total
      // order across mixed numeric/string keys and can splice wrong elements.)
      const arrayRemovals = new Map<unknown[], number[]>();
      for (const match of matches) {
        if (match.parent === null) {
          throw new OverlayError('Overlay cannot remove the document root', { target: action.target });
        }
        if (Array.isArray(match.parent)) {
          const indices = arrayRemovals.get(match.parent) ?? [];
          indices.push(match.key as number);
          arrayRemovals.set(match.parent, indices);
        } else {
          delete match.parent[match.key as string];
        }
      }
      for (const [parent, indices] of arrayRemovals) {
        for (const index of indices.sort((a, b) => b - a)) {
          parent.splice(index, 1);
        }
      }
      continue;
    }

    const what = `The update of overlay action #${index}`;
    const text = copyText(action.update, what, MAX_REPEATED_VALUES, MAX_REPEATED_TEXT);
    added += copySize(JSON.parse(text)) * matches.length;
    if (added > MAX_OVERLAY_VALUES) {
      throw new OverlayError(
        `The updates of the overlay add more than ${MAX_OVERLAY_VALUES} values to the document, up to action #${index} ` +
          `with ${matches.length} targets`,
        { index, target: action.target, maxOverlayValues: MAX_OVERLAY_VALUES },
      );
    }
    for (const match of matches) {
      const node = match.value;
      const update: unknown = JSON.parse(text);
      if (Array.isArray(node)) {
        node.push(update);
      } else if (isContainer(node) && isContainer(update) && !Array.isArray(update)) {
        deepMerge(node as Record<string, unknown>, update as Record<string, unknown>);
      } else {
        if (match.parent === null) {
          throw new OverlayError('Overlay cannot replace the document root with a non-object', {
            target: action.target,
          });
        }
        (match.parent as Record<string, unknown>)[match.key as string] = update;
      }
    }
  }

  return { document: result, unmatched };
}
