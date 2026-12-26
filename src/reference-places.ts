/**
 * Where the references of a document stand, and what the keys there are: the
 * same `$ref` with a `description` beside it names a schema in `items`, one
 * more schema in `properties`, and nothing at all in an example.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { isExtensionKey } from './reference-sites';
import { SCHEMA_MAP_KEYWORDS } from './types';

/** Keys whose value is a map by names its author chose: `default` in one is no keyword, but what it maps to can be a schema */
const NAME_MAPS: ReadonlySet<string> = new Set([
  ...['properties', 'dependentRequired', 'mapping', ...SCHEMA_MAP_KEYWORDS],
  ...['paths', 'webhooks', 'responses', 'content', 'headers', 'encoding', 'links', 'variables', 'additionalOperations'],
  ...['schemas', 'parameters', 'requestBodies', 'pathItems', 'mediaTypes'],
  ...['securitySchemes', 'securityDefinitions', 'scopes'],
]);
/** Keys whose value holds such maps: a list of Security Requirements, a map of Callback Objects */
const HOLD_NAME_MAPS: ReadonlySet<string> = new Set(['security', 'callbacks']);
/** Keys whose value is data, in which `$id` and `$anchor` name nothing: the last two are of an Example Object */
const DATA: ReadonlySet<string> = new Set(['default', 'const', 'enum', 'example', 'examples', 'value', 'dataValue']);

/**
 * What the keys of a value are: the fields of an object (or the places of a
 * list of objects), names its author chose (`maps`: those of maps by such
 * names), or nothing that OpenAPI reads, in data and in an extension.
 */
export type Keys = 'fields' | 'names' | 'maps' | 'data' | 'extension';

/** What the keys of `value` are, which stands at `key` of one whose keys are `within` */
export function keysBelow(within: Keys, key: string, value: unknown): Keys {
  if (!isRead(within)) return within;
  if (within !== 'fields') return within === 'maps' ? 'names' : 'fields';
  if (isExtensionKey(key)) return 'extension';
  if (HOLD_NAME_MAPS.has(key)) return 'maps';
  // A schema has a list of them, everything else a map of Example Objects
  if (NAME_MAPS.has(key) || (key === 'examples' && !Array.isArray(value))) return 'names';
  return DATA.has(key) ? 'data' : 'fields';
}

/** Whether OpenAPI reads what stands below such keys */
export function isRead(keys: Keys): boolean {
  return keys !== 'data' && keys !== 'extension';
}

/** What a `$ref` leads to, which can be a `$ref` too, and what the keys of that are where it is used */
export interface Reference {
  readonly target: unknown;
  readonly keys: Keys;
}

/** `container[key]` is `node`, the object of the `$ref` that says `ref` */
export interface ReferencePlace {
  readonly container: object;
  readonly key: string;
  readonly keys: Keys;
  readonly node: object;
  readonly ref: string;
}

/**
 * Every `$ref` of the document that is the one value of `top` (it can be a
 * `$ref` itself), by its object, and every place of one.
 *
 * An object is what it is where it stands. What a `$ref` leads to is read
 * after that, for what stands nowhere that OpenAPI reads: some bundlers keep
 * whole schemas in an extension (`#/x-ext/...`), and their keys are those of a
 * schema. One that is used as an object with fields and as a map by names is
 * the former: the other is a common mistake (`properties: { $ref }` to a
 * schema). What is in an extension or in data comes last, so a `$ref` there
 * never decides what the keys of a schema are.
 *
 * `usedAs` has the places in an object that a `$ref` uses as something else
 * than it is, once more and with the keys they have there, as it is read in
 * both ways.
 */
export function referencesOf(
  top: object,
  targetOf: (node: object, ref: string) => unknown,
): { references: Map<unknown, Reference>; places: ReferencePlace[]; usedAs: ReferencePlace[] } {
  const references = new Map<unknown, Reference>();
  const places: ReferencePlace[] = [];
  const usedAs: ReferencePlace[] = [];
  const seen = new SeenByKeys();
  type Visit = readonly [container: object, within: Keys];
  const read: Visit[] = [];
  const objects: Visit[] = [];
  const maps: Visit[] = [];
  const extensions: Visit[] = [];
  const data: Visit[] = [];
  const later = (value: unknown, keys: Keys, among: Visit[]): void => {
    if (value === null || typeof value !== 'object') return;
    (keys === 'extension' ? extensions : keys === 'data' ? data : among).push([value, keys]);
  };

  later(top, 'names', read);
  const next = (): Visit | undefined => read.pop() ?? objects.pop() ?? maps.pop() ?? extensions.pop() ?? data.pop();
  for (let visit = next(); visit !== undefined; visit = next()) {
    const [container, within] = visit;
    const isFirst = !seen.has(container);
    if (!isFirst && !isRead(within)) continue;
    if (!seen.add(container, within)) continue;
    const own = refOf(container);
    if (own !== undefined) {
      const { target } = references.get(container) ?? { target: targetOf(container, own) };
      if (isFirst) references.set(container, { target, keys: within });
      later(target, within, within === 'fields' ? objects : maps);
    }
    // Also what stands beside a `$ref`: it is dropped, but a pointer can lead to it
    for (const [key, value] of Object.entries(container)) {
      const keys = keysBelow(within, key, value);
      later(value, keys, read);
      const ref = refOf(value);
      if (ref !== undefined) (isFirst ? places : usedAs).push({ container, key, keys, node: value as object, ref });
    }
  }
  return { references, places, usedAs };
}

/** The objects and lists that were read, each by what its keys were */
export class SeenByKeys {
  private readonly seen: Record<Keys, Set<object>> = {
    fields: new Set(),
    names: new Set(),
    maps: new Set(),
    data: new Set(),
    extension: new Set(),
  };

  /** Whether `value` was read, as whatever */
  has(value: object): boolean {
    return Object.values(this.seen).some((values) => values.has(value));
  }

  /** Remembers that `value` is read with such keys; `false` when it was before */
  add(value: object, keys: Keys): boolean {
    if (this.seen[keys].has(value)) return false;
    this.seen[keys].add(value);
    return true;
  }
}

/** The text of the `$ref` that `value` is, if it is one */
function refOf(value: unknown): string | undefined {
  const ref = value !== null && typeof value === 'object' ? (value as { $ref?: unknown }).$ref : undefined;
  return typeof ref === 'string' ? ref : undefined;
}
