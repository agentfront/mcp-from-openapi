/**
 * Where the references within one document lead.
 *
 * A pointer reads the document as it was written. Where it finds nothing in a
 * `$ref` object, it goes on in what that leads to:
 * `#/components/schemas/Alias/properties/id`, where `Alias` is a `$ref`
 * itself. RFC 6901 knows no such pointers, but some programs that make one
 * document of several files write them.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { isReferenceObject, wrapReferenceSiblings } from 'openapi-spec';
import { at, type Place } from './places';

/**
 * How many references the pointers of a document may go through together, so that a few megabytes of references that
 * lead through one another cannot take minutes. A pointer in a real document goes through one or two.
 */
export const MAX_PASSED_REFERENCES = 1_000_000;

/** One way to read a reference: the keys `tokens`, from the place `from` */
export interface Route {
  readonly from: Place;
  readonly tokens: readonly string[];
}

/** A reference that is followed: the token `next` of its route `route` is looked for at `place` */
interface Pointer {
  readonly reference: object;
  readonly routes: readonly Route[];
  route: number;
  next: number;
  place: Place;
  /** The references gone through since the last token was found: one that comes again leads round in a circle */
  readonly passed: Set<object>;
}

const NOWHERE: Place = { value: undefined, within: null, key: '', depth: 0 };

/** Follows references, each once. No recursion: references that lead through one another can be a chain of any length. */
export class PointerTargets {
  /** Where each reference leads; nowhere while it is followed, as one that goes through itself leads nowhere */
  private readonly places = new Map<object, Place>();
  private passed = 0;

  /**
   * `routesOf` gives the ways to read a `$ref` object, of which the first that leads somewhere counts, and `through`
   * the `$ref` object that a pointer goes on in when it finds nothing in a value.
   */
  constructor(
    private readonly routesOf: (reference: object) => readonly Route[],
    private readonly through: (value: unknown) => object | undefined,
  ) {}

  /** Whether the references go through more of them than `MAX_PASSED_REFERENCES`: all that did later lead nowhere */
  get isTooMany(): boolean {
    return this.passed > MAX_PASSED_REFERENCES;
  }

  /** Where the `$ref` object `reference` leads, which can be another one: a place without a value when to nothing */
  of(reference: object): Place {
    const pointers: Pointer[] = [];
    let found = this.places.get(reference);
    if (found === undefined) pointers.push(this.start(reference));
    for (let pointer = pointers.at(-1); pointer !== undefined; pointer = pointers.at(-1)) {
      const first = this.advance(pointer);
      if (first !== undefined) {
        pointers.push(this.start(first));
        continue;
      }
      found = pointer.place;
      this.places.set(pointer.reference, found);
      pointers.pop();
    }
    return found as Place;
  }

  private start(reference: object): Pointer {
    this.places.set(reference, NOWHERE);
    const routes = this.routesOf(reference);
    return { reference, routes, route: 0, next: 0, place: routes[0]?.from ?? NOWHERE, passed: new Set() };
  }

  /** Follows `pointer` to its end, or to a reference that has to be followed first, which is returned */
  private advance(pointer: Pointer): object | undefined {
    for (let route = pointer.routes[pointer.route]; route !== undefined; route = pointer.routes[pointer.route]) {
      while (pointer.next < route.tokens.length) {
        const found = at(pointer.place, route.tokens[pointer.next]);
        if (found.value !== undefined) {
          pointer.place = found;
          pointer.next++;
          pointer.passed.clear();
          continue;
        }
        const reference = this.through(pointer.place.value);
        if (reference === undefined || pointer.passed.has(reference) || this.isTooMany) break;
        const target = this.places.get(reference);
        if (target === undefined) return reference;
        pointer.passed.add(reference);
        this.passed++;
        pointer.place = target;
      }
      if (pointer.next === route.tokens.length && pointer.place.value !== undefined) return undefined;
      pointer.route++;
      pointer.next = 0;
      pointer.passed.clear();
      pointer.place = pointer.routes[pointer.route]?.from ?? NOWHERE;
    }
    return undefined;
  }
}

/** What `PointerTargets` goes through: a `$ref` object, and one whose `$ref` was `moved` (`moveReferences`) */
export function throughReferences(
  moved: ReadonlyMap<unknown, object> = new Map(),
): (value: unknown) => object | undefined {
  return (value) => moved.get(value) ?? (isReferenceObject(value) ? value : undefined);
}

/**
 * Makes the keywords beside the `$ref` of a schema in `document` apply together with what that leads to
 * (`wrapReferenceSiblings`). Gives, for each object whose `$ref` was moved into its `allOf`, the object that has it
 * now: a pointer that goes through the former goes on there.
 */
export function moveReferences(document: object): ReadonlyMap<unknown, object> {
  const references: object[] = [];
  // A set grows while it is read
  const seen = new Set<object>([document]);
  for (const node of seen) {
    const values = Object.values(node);
    if (values.length > 1 && isReferenceObject(node)) references.push(node);
    for (const value of values) if (value !== null && typeof value === 'object') seen.add(value);
  }
  wrapReferenceSiblings(document);
  const moved = new Map<unknown, object>();
  for (const node of references) {
    if (!isReferenceObject(node)) moved.set(node, (node as { allOf: object[] }).allOf.at(-1) as object);
  }
  return moved;
}
