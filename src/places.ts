/**
 * A value of a document with where it stands.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { jsonPointer, ownProperty } from 'openapi-spec';

/** A value of the document, linked to the one that holds it, so a pointer is built only when it is needed */
export interface Place {
  readonly value: unknown;
  readonly within: Place | null;
  readonly key: string;
  readonly depth: number;
}

export function rootPlace(document: object): Place {
  return { value: document, within: null, key: '', depth: 0 };
}

/** What a step of a pointer leads to in `value`: an own property, or a member of a list, which has no other names */
export function memberOf(value: unknown, step: string): unknown {
  return Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(step) ? undefined : ownProperty(value, step);
}

export function at(place: Place, key: string | number): Place {
  const { value: within } = place;
  const value = typeof key === 'number' ? ownProperty(within, String(key)) : memberOf(within, key);
  return { value, within: place, key: String(key), depth: place.depth + 1 };
}

/** The JSON Pointer of `place`, for a message */
export function pointerOf(place: Place): string {
  const tokens: string[] = [];
  for (let from = place; from.within !== null; from = from.within) tokens.push(jsonPointer(from.key));
  return tokens.reverse().join('');
}
