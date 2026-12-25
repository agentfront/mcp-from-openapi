/**
 * Where a `#` reference leads by the names JSON Schema 2020-12 gives a schema
 * (OpenAPI 3.1 and later).
 *
 * `$anchor` names a schema (`$ref: '#size'`), and an `$id` makes a schema and
 * what is in it a resource of its own: a `#` reference there starts from that
 * schema, not from the document (sections 8.2.1 and 8.2.2). Read from the root
 * of the document alone, as other `#` references are, both lead to nothing.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { isSpecObject, jsonPointer, ownProperty, setOwnProperty } from 'openapi-spec';
import type { ReferenceFollower } from './base-uri';
import { isExtensionKey, recordReferenceSite, referenceAt } from './reference-sites';
import { holdsSchemaNames } from './schema-names';
import { SCHEMA_MAP_KEYWORDS } from './types';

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

export function at(place: Place, key: string | number): Place {
  return { value: ownProperty(place.value, String(key)), within: place, key: String(key), depth: place.depth + 1 };
}

/** The JSON Pointer of `place`, for a message */
export function pointerOf(place: Place): string {
  const tokens: string[] = [];
  for (let from = place; from.within !== null; from = from.within) tokens.push(jsonPointer(from.key));
  return tokens.reverse().join('');
}

/** A schema with an `$id`, or the document */
interface Resource {
  readonly root: Place;
  readonly anchors: Map<string, Place>;
}

/** Keys whose value is a map by names its author chose: `default` in one is no keyword, but what it maps to can be a schema */
const NAME_MAPS: ReadonlySet<string> = new Set([
  ...['properties', ...SCHEMA_MAP_KEYWORDS],
  ...['paths', 'webhooks', 'responses', 'content', 'headers', 'encoding', 'callbacks', 'additionalOperations'],
  ...['schemas', 'parameters', 'requestBodies', 'pathItems', 'mediaTypes'],
]);
/** Keys whose value is data, in which `$id` and `$anchor` name nothing */
const DATA: ReadonlySet<string> = new Set(['default', 'const', 'enum', 'example', 'examples']);

/**
 * Where each `#` reference of `document` leads that is read by a name: one to
 * an anchor, or one in a schema with an `$id` that leads to a place there. Any
 * other is not in the map, and is read from the root of the document. So is
 * `#/components/...` in a schema with an `$id`: strictly it leads to nothing,
 * but documents have it, and it was always followed.
 *
 * Every object is read once. Two schemas with one name do not fail: the
 * outermost has it.
 */
export function schemaTargets(document: object, follow: ReferenceFollower): ReadonlyMap<object, Place> {
  const targets = new Map<object, Place>();
  if (!holdsSchemaNames(document)) return targets;

  const root = rootPlace(document);
  const references: { reference: object; ref: string; resource: Resource }[] = [];
  const seen = new Set<object>();
  const visits: { place: Place; resource: Resource; names: boolean }[] = [
    { place: root, resource: { root, anchors: new Map() }, names: false },
  ];
  for (const { place, resource: outer, names } of visits) {
    const { value } = place;
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    let resource = outer;
    // The document itself is no schema
    if (!names && place !== root && isSpecObject(value)) {
      const { $id, $anchor, $dynamicAnchor, $ref } = value;
      if (typeof $id === 'string' && !/^(#|$)/.test($id)) resource = { root: place, anchors: new Map() };
      for (const anchor of [$anchor, $dynamicAnchor]) {
        if (typeof anchor === 'string' && !resource.anchors.has(anchor)) resource.anchors.set(anchor, place);
      }
      if (typeof $ref === 'string' && $ref.startsWith('#')) references.push({ reference: value, ref: $ref, resource });
    }
    for (const key of Object.keys(value)) {
      if (!names && (DATA.has(key) || isExtensionKey(key))) continue;
      visits.push({ place: at(place, key), resource, names: !names && NAME_MAPS.has(key) });
    }
  }

  for (const { reference, ref, resource } of references) {
    const pointer = /^#(\/|$)/.test(ref);
    if (pointer && resource.root === root) continue;
    const found = pointer ? follow(ref)?.reduce(at, resource.root) : resource.anchors.get(ref.slice(1));
    if (found !== undefined && found.value !== undefined) targets.set(reference, found);
  }
  return targets;
}

/** The text of a `$ref`, if `value` is an object with one */
const refOf = (value: unknown): string | undefined => {
  const ref = isSpecObject(value) ? value['$ref'] : undefined;
  return typeof ref === 'string' ? ref : undefined;
};

/**
 * Keeps the references in `targets` from `$RefParser`, which replaces all
 * others in the document, and returns what puts the schemas in their places
 * afterwards. Written as references it can follow, they would go through its
 * reading of names and `$id`s as URLs, which can lead elsewhere or fail a
 * document that has always loaded.
 *
 * Each gets a text `$RefParser` leaves alone, as it does one that names an
 * anchor. The text finds the reference again, also in a copy: `$RefParser`
 * makes one where a `$ref` with a `description` leads to it. A pointer below
 * an `$id` is left to `$RefParser` when it reads it from there too
 * (`scopes`: `refParserScopesIds`). Else it would look in the document, find
 * nothing, and fail.
 */
export function setAside(targets: ReadonlyMap<object, Place>, scopes: boolean): (document: object) => void {
  const aside = new Map<string, { ref: string; target: Place }>();
  for (const [reference, target] of targets) {
    const ref = refOf(reference) as string;
    if (scopes && /^#(\/|$)/.test(ref)) continue;
    const text = `#-mcp-from-openapi-${aside.size}`;
    aside.set(text, { ref, target });
    (reference as { $ref: string }).$ref = text;
  }

  /** What each reference ends as: its target can be the next one, and a circle of them ends as `{}` */
  const ends = new Map<string | undefined, unknown>();
  const endOf = (text: string): unknown => {
    const passed: string[] = [];
    let next: string | undefined = text;
    let value: unknown;
    while (next !== undefined && aside.has(next) && !ends.has(next)) {
      const { within, key } = (aside.get(next) as { target: Place }).target;
      passed.push(next);
      ends.set(next, {});
      // Read again: `$RefParser` can have replaced it
      value = ownProperty((within as Place).value, key);
      next = refOf(value);
    }
    const end = ends.has(next) ? ends.get(next) : value;
    for (const one of passed) ends.set(one, end);
    return end;
  };

  return (document) => {
    if (aside.size === 0) return;
    // A set grows while it is read
    const seen = new Set<object>([document]);
    for (const holder of seen) {
      for (const [key, value] of Object.entries(holder)) {
        const text = refOf(value);
        const reference = text === undefined ? undefined : aside.get(text);
        const end = reference === undefined ? value : endOf(text as string);
        if (reference !== undefined) {
          setOwnProperty(holder as Record<string, unknown>, key, end);
          // `$RefParser` knows what stood here when a pointer led to the reference
          recordReferenceSite(holder, key, referenceAt(holder, key, value) ?? reference.ref, end);
        }
        if (end !== null && typeof end === 'object') seen.add(end);
      }
    }
  };
}
