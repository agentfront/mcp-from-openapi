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
import { isSpecObject } from 'openapi-spec';
import { scopesIds, type ReferenceFollower } from './base-uri';
import { at, rootPlace, type Place } from './places';
import { PointerTargets, type Route } from './pointer-targets';
import { isRead, keysBelow, type Keys } from './reference-places';
import { holdsSchemaNames } from './schema-names';

/** A schema with an `$id`, or the document */
interface Resource {
  readonly root: Place;
  readonly anchors: Map<string, Place>;
}

/**
 * Where each `#` reference of `document` leads that is read by a name: one to
 * an anchor, or one in a schema with an `$id` that leads to a place there. Any
 * other is not in the map, and is read from the root of the document. So is
 * `#/components/...` in a schema with an `$id`: strictly it leads to nothing,
 * but documents have it, and it was always followed.
 *
 * Every object is read once. Two schemas with one name do not fail: the
 * outermost has it.
 *
 * A pointer that finds nothing in a value goes on in what the `$ref` object
 * that `through` gives for it leads to (`PointerTargets`); without `through`,
 * no pointer does.
 */
export function schemaTargets(
  document: object,
  follow: ReferenceFollower,
  through: (value: unknown) => object | undefined = () => undefined,
): ReadonlyMap<object, Place> {
  const targets = new Map<object, Place>();
  if (!holdsSchemaNames(document)) return targets;

  const root = rootPlace(document);
  const references: { reference: object; ref: string; resource: Resource }[] = [];
  const seen = new Set<object>();
  const visits: { place: Place; resource: Resource; keys: Keys }[] = [
    { place: root, resource: { root, anchors: new Map() }, keys: 'fields' },
  ];
  for (const { place, resource: outer, keys } of visits) {
    const { value } = place;
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    let resource = outer;
    // The document itself is no schema
    if (keys === 'fields' && place !== root && isSpecObject(value)) {
      const { $id, $anchor, $dynamicAnchor, $ref } = value;
      if (typeof $id === 'string' && !/^(#|$)/.test($id)) resource = { root: place, anchors: new Map() };
      for (const anchor of [$anchor, $dynamicAnchor]) {
        if (typeof anchor === 'string' && !resource.anchors.has(anchor)) resource.anchors.set(anchor, place);
      }
      if (typeof $ref === 'string' && $ref.startsWith('#')) references.push({ reference: value, ref: $ref, resource });
    }
    for (const key of Object.keys(value)) {
      const child = at(place, key);
      const below = keysBelow(keys, key, child.value);
      if (isRead(below)) visits.push({ place: child, resource, keys: below });
    }
  }

  /** The way to read a reference by a name, if there is one */
  const byName = new Map<object, Route>();
  for (const { reference, ref, resource } of references) {
    if (!/^#(\/|$)/.test(ref)) {
      const anchored = resource.anchors.get(ref.slice(1));
      if (anchored !== undefined) byName.set(reference, { from: anchored, tokens: [] });
    } else if (resource.root !== root) {
      const tokens = follow(ref, resource.root.value);
      if (tokens !== undefined) byName.set(reference, { from: resource.root, tokens });
    }
  }
  // One stands for each of them that is followed by its name alone: a pointer goes through the others in both ways
  const alone = new Map([...byName].map(([reference, route]) => [{}, { reference, route }]));
  const pointers = new PointerTargets((node) => {
    const one = alone.get(node);
    if (one !== undefined) return [one.route];
    const named = byName.get(node);
    const tokens = follow((node as { $ref: string }).$ref, document);
    return [...(named ? [named] : []), ...(tokens ? [{ from: root, tokens }] : [])];
  }, through);
  for (const [node, { reference }] of alone) {
    const found = pointers.of(node);
    if (found.value !== undefined) targets.set(reference, found);
  }
  return targets;
}

/**
 * Those of `targets` that are read by their name in an API over several documents. A pointer below an `$id` is not
 * among them where the references of `document` are relative to those (`scopesIds`), as it is read from there
 * then.
 */
export function namedReferences(document: object, targets: ReadonlyMap<object, Place>): Map<object, Place> {
  const hasIds = scopesIds(document);
  const isPointer = (reference: object): boolean => /^#(\/|$)/.test((reference as { $ref: string }).$ref);
  return new Map([...targets].filter(([reference]) => !(hasIds && isPointer(reference))));
}
