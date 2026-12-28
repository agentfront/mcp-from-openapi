import { OverlayError, type ParseError } from './errors';
import { MAX_REPEATED_TEXT, MAX_REPEATED_VALUES, assertBoundedExpansion, copySize } from './json-copy';
import { TargetSearch, isContainer, parseTarget, shownTarget } from './overlay-target';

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

/**
 * Structured merge per the Overlay spec: objects deep-merge, everything else replaces.
 * Returns whether a list or map was replaced.
 */
function deepMerge(target: Record<string, unknown>, update: Record<string, unknown>): boolean {
  let hasReplaced = false;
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
        hasReplaced ||= isContainer(existing);
        target[key] = value;
      }
    }
  }
  return hasReplaced;
}

/**
 * Values the document given to `applyOverlay` may repeat through shared objects. Above the limit for a document to
 * load: in a dereferenced one each use of a component is the same object.
 */
const MAX_REPEATED_DOCUMENT_VALUES = 5_000_000;

/** The characters it may repeat: 40 for each of those values, where real descriptions have 15 to 25 */
const MAX_REPEATED_DOCUMENT_TEXT = 200_000_000;

/** The values of a document that the actions of an overlay may look at together, a list or map as five: some seconds of work */
const MAX_LOOKS = 200_000_000;

/** And as many more for each character of the document as JSON: about a hundred searches of all of it */
const LOOKS_PER_CHARACTER = 20;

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
  let text: string | undefined;
  try {
    // `undefined` for a function or a symbol, whatever the type says
    text = JSON.stringify(value);
  } catch {
    // As below
  }
  if (text !== undefined) return text;
  throw new OverlayError(
    `${what} cannot be copied to apply the overlay: it holds a cycle, a value JSON cannot hold, or nesting too deep`,
    {},
  );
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
 * earlier one added, so a few of them can grow a document without end. So is
 * one whose actions look at more than 200,000,000 values of the document
 * together (a list or map counts as five), and 20 more for each of its
 * characters as JSON.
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
  const documentText = copyText(document, 'The document', MAX_REPEATED_DOCUMENT_VALUES, MAX_REPEATED_DOCUMENT_TEXT);
  const result = JSON.parse(documentText) as T;
  const search = new TargetSearch(result, MAX_LOOKS + documentText.length * LOOKS_PER_CHARACTER);

  let addedValues = 0;
  const unmatched: UnmatchedAction[] = [];
  for (const [index, action] of overlay.actions.entries()) {
    if (!action || typeof action !== 'object' || typeof action.target !== 'string') {
      throw new OverlayError(`Overlay action #${index} must have a string target`, { index });
    }
    if (action.update === undefined && action.remove !== true) {
      throw new OverlayError(`Overlay action #${index} needs 'update' or 'remove: true'`, {
        index,
        target: shownTarget(action.target),
      });
    }

    const matches = search.find(parseTarget(action.target));
    if (matches.length === 0) {
      unmatched.push({ index, target: action.target });
      continue;
    }

    if (action.remove === true) {
      // Object keys delete directly. The members of a list are removed together, in one pass over it
      const listRemovals = new Map<unknown[], Set<unknown>>();
      for (const { parent, key } of matches) {
        if (parent === null) {
          throw new OverlayError('Overlay cannot remove the document root', { target: shownTarget(action.target) });
        }
        if (Array.isArray(parent)) {
          const removed = listRemovals.get(parent) ?? new Set();
          listRemovals.set(parent, removed.add(key));
        } else {
          delete parent[key as string];
        }
      }
      for (const [list, removed] of listRemovals) {
        search.look(list.length);
        const kept = list.filter((_, position) => !removed.has(position));
        // Its parent holds this list, so it is changed in place
        kept.forEach((member, position) => (list[position] = member));
        list.length = kept.length;
      }
      search.removed(matches);
      continue;
    }

    const what = `The update of overlay action #${index}`;
    const text = copyText(action.update, what, MAX_REPEATED_VALUES, MAX_REPEATED_TEXT);
    const added: unknown = JSON.parse(text);
    addedValues += copySize(added) * matches.length;
    if (addedValues > MAX_OVERLAY_VALUES) {
      throw new OverlayError(
        `The updates of the overlay add more than ${MAX_OVERLAY_VALUES} values to the document, up to action #${index} ` +
          `with ${matches.length} targets`,
        { index, target: shownTarget(action.target), maxOverlayValues: MAX_OVERLAY_VALUES },
      );
    }
    search.updating(matches, added, text);
    for (const match of matches) {
      const node = match.value;
      const update: unknown = JSON.parse(text);
      if (Array.isArray(node)) {
        node.push(update);
      } else if (isContainer(node) && isContainer(update) && !Array.isArray(update)) {
        if (deepMerge(node as Record<string, unknown>, update as Record<string, unknown>)) search.forget();
      } else {
        if (match.parent === null) {
          throw new OverlayError('Overlay cannot replace the document root with a non-object', {
            target: shownTarget(action.target),
          });
        }
        if (isContainer(node)) search.forget();
        (match.parent as Record<string, unknown>)[match.key as string] = update;
      }
    }
  }

  return { document: result, unmatched };
}
