/**
 * The references in an example that name an object of that example.
 *
 * .NET can write an object with an `$id`, and `{ "$ref": "1" }` where the same
 * object comes again (`ReferenceHandler.Preserve` of System.Text.Json,
 * `PreserveReferencesHandling` of Json.NET). In the example of a response such
 * a `$ref` names no document, and it stays as it is written.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { setOwnProperty } from 'openapi-spec';
import { refParserScopesIds } from './base-uri';
import { keysBelow, type Keys } from './reference-places';

/** What can be the name of an object, and is hardly that of a file */
const WORD = /^[\w-]+$/;
/** What .NET calls an object, and nobody a schema or a file */
const NUMBER = /^\d+$/;

/** Gives a key of `object` another name, in its place */
function rename(object: object, from: string, to: string): void {
  const entries = Object.entries(object);
  for (const [key] of entries) delete (object as Record<string, unknown>)[key];
  for (const [key, value] of entries) setOwnProperty(object, key === from ? to : key, value);
}

/**
 * What the keys of a value are. A file can be an example itself, or hold some, which nothing in it says: an object
 * there that has a number as its `$id` is one, with all it holds.
 */
type Place = Keys | 'object';

/** Whether a file can be an example. In one of schemas `$RefParser` finds an `$id` itself, also when it is a number. */
function canBeExample(file: unknown): boolean {
  const { $id } = Object(file) as { $id?: unknown };
  return NUMBER.test(String($id)) || !refParserScopesIds(file);
}

function placeBelow(within: Place, key: string, value: unknown): Place {
  if (within === 'object') return within;
  // An example often stands where an Example Object should be, and in Swagger 2.0 under its media type
  return within === 'fields' && key === 'examples' ? 'data' : keysBelow(within, key, value);
}

/** What stands in places of one kind: the names of the objects, and the `$ref`s that can be one of them */
class Found {
  private readonly names = new Set<unknown>();
  private readonly references: { $ref?: unknown }[] = [];

  constructor(private readonly name: RegExp) {}

  add(value: { $id?: unknown; $ref?: unknown }): void {
    const isName = (text: unknown) => typeof text === 'string' && this.name.test(text);
    if (isName(value.$id)) this.names.add(value.$id);
    if (isName(value.$ref)) this.references.push(value);
  }

  /** What has a `$ref` that names an object, here or in one of `others` */
  named(...others: Found[]): object[] {
    return this.references.filter(({ $ref }) => [this, ...others].some(({ names }) => names.has($ref)));
  }
}

/** Whether `value` is an object or a list. The bytes of an image, which a file can be, are not read one by one. */
const holdsValues = (value: unknown): value is object =>
  value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);

/** Keeps them from being followed */
export class ExampleReferences {
  private isAny = false;
  /**
   * What a `$ref` is called while it is taken out: to whoever follows references it is a key like any other, and it is
   * in every copy that is made meanwhile. No document can know it, and give another `$ref` that name.
   */
  private readonly takenOut = `$ref of an example ${Math.random()}`;

  /**
   * Takes those of `document` out.
   *
   * The object has to stand in the same kind of place as the `$ref`: one in a schema is followed, whatever an example
   * holds. In an extension and in a file only a number counts: both can hold schemas, whose names are words, also below
   * a key such as `value` or `default`. In a file that can be an example, what is there can name an object anywhere.
   */
  takeOut(document: unknown, isFile = false): void {
    const isUnknown = isFile && canBeExample(document);
    const data = new Found(isFile ? NUMBER : WORD);
    const extension = new Found(NUMBER);
    const file = new Found(NUMBER);
    const seen: Record<Place, Set<object>> = {
      fields: new Set(),
      names: new Set(),
      maps: new Set(),
      data: new Set(),
      extension: new Set(),
      object: new Set(),
    };
    const visits: (readonly [value: object, place: Place])[] = [];
    const visit = (value: unknown, place: Place): void => {
      if (!holdsValues(value) || seen[place].has(value)) return;
      seen[place].add(value);
      visits.push([value, place]);
    };
    visit(document, 'fields');
    for (let next = visits.pop(); next !== undefined; next = visits.pop()) {
      const [value, at] = next;
      const { $id } = value as { $id?: unknown };
      let place = at;
      if (at === 'data') data.add(value);
      else if (at === 'extension') extension.add(value);
      else if (isUnknown) {
        file.add(value);
        if (typeof $id === 'string' && NUMBER.test($id)) place = 'object';
      }
      if (Array.isArray(value)) for (const child of value) visit(child, placeBelow(place, '', child));
      else for (const [key, child] of Object.entries(value)) visit(child, placeBelow(place, key, child));
    }
    // The same one can stand in places of two kinds
    const named = new Set([...data.named(file), ...extension.named(), ...file.named()]);
    for (const reference of named) rename(reference, '$ref', this.takenOut);
    this.isAny ||= named.size > 0;
  }

  /** Puts each back in `document` */
  putBack(document: object): void {
    if (!this.isAny) return;
    // A set grows while it is read
    const seen = new Set<object>([document]);
    for (const value of seen) {
      if (Object.hasOwn(value, this.takenOut)) rename(value, this.takenOut, '$ref');
      for (const child of Object.values(value)) if (holdsValues(child)) seen.add(child);
    }
  }
}
