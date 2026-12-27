import { isReferenceObject, ownProperty, toStandardMethod } from 'openapi-spec';
import type { ReferenceFollower } from './base-uri';

/** An operation of a document by where it is: a fixed field of a path item, or a key of its `additionalOperations` */
export interface OperationPlace {
  path: string;
  method: string;
}

/** The most keys to go from one place to another: a reference into itself (`x: { $ref: '#/x/y' }`) adds some each time */
const MAX_KEYS = 100;

/** The method of the operation at `keys` in a path item; `undefined` when no operation is there */
function methodAt(keys: readonly string[]): string | undefined {
  const [first, second] = keys;
  if (keys.length === 1) return toStandardMethod(first) === first ? first : undefined;
  if (keys.length !== 2 || first !== 'additionalOperations') return undefined;
  return toStandardMethod(second) === undefined ? second : undefined;
}

/**
 * Reads which operations of a document repeat that of another path: those
 * whose references (of the path item, of its `additionalOperations` or of
 * the operation) lead through the place of an operation in `paths`, be it
 * written there or a reference itself. The first such place is the answer.
 * An operation written in a component is no other path's, however many paths
 * refer to it.
 *
 * `root` is the document as loaded, with its references, and `paths` its
 * Paths Object (which `root.paths` can refer to). Every reference passed is
 * remembered, so many paths that share a long chain cost one walk of it.
 * Internal: not part of the barrel.
 */
export function operationOrigins(
  root: unknown,
  paths: unknown,
  follow: ReferenceFollower,
): (path: string, keys: readonly string[]) => OperationPlace | undefined {
  // By reference, then by the keys still to go from what it names
  const known = new WeakMap<object, Map<string, OperationPlace | undefined>>();
  return (path, keys) => {
    const passed: Array<[Map<string, OperationPlace | undefined>, string]> = [];
    let found: OperationPlace | undefined;
    let at = ownProperty(paths, path);
    let left = keys;
    while (at !== undefined && left.length <= MAX_KEYS) {
      if (isReferenceObject(at)) {
        const answers = known.get(at) ?? new Map<string, OperationPlace | undefined>();
        known.set(at, answers);
        const toGo = JSON.stringify(left);
        if (answers.has(toGo)) {
          found = answers.get(toGo);
          break;
        }
        // What a chain that comes back here finds
        answers.set(toGo, undefined);
        passed.push([answers, toGo]);
        const tokens = follow(at.$ref, root);
        // It names another document
        if (tokens === undefined) break;
        at = root;
        left = [...tokens, ...left];
        continue;
      }
      if (left.length === 0) break;
      const [next, ...rest] = left;
      const method = at === paths ? methodAt(rest) : undefined;
      if (method !== undefined) {
        found = { path: next, method };
        break;
      }
      at = ownProperty(at, next);
      left = rest;
    }
    for (const [answers, toGo] of passed) answers.set(toGo, found);
    return found?.path === path && found.method === methodAt(keys) ? undefined : found;
  };
}

/**
 * Compares values of one document, which can contain themselves and share
 * parts: `true` when they are one object, or hold the same (dereferencing
 * makes a copy of what a reference names). A pair of objects is compared
 * once, however often it is asked for, so the document must not change
 * between the calls.
 */
export function valueComparer(): (one: unknown, other: unknown) => boolean {
  const answers = new WeakMap<object, WeakMap<object, boolean>>();
  return (one, other) => {
    if (Object.is(one, other)) return true;
    if (!isObject(one) || !isObject(other)) return false;
    const known = answers.get(one) ?? new WeakMap<object, boolean>();
    answers.set(one, known);
    const answer = known.get(other) ?? holdsTheSame(one, other);
    known.set(other, answer);
    return answer;
  };
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

function holdsTheSame(one: object, other: object): boolean {
  // The pairs met so far: one met again, through a cycle or a shared part, needs no second look
  const met = new WeakMap<object, WeakSet<object>>();
  const pairs: Array<[unknown, unknown]> = [[one, other]];
  for (let pair = pairs.pop(); pair !== undefined; pair = pairs.pop()) {
    const [a, b] = pair;
    if (Object.is(a, b)) continue;
    if (!isObject(a) || !isObject(b) || Array.isArray(a) !== Array.isArray(b)) return false;
    const others = met.get(a) ?? new WeakSet<object>();
    if (others.has(b)) continue;
    met.set(a, others.add(b));
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) pairs.push([ownProperty(a, key), ownProperty(b, key)]);
  }
  return true;
}
