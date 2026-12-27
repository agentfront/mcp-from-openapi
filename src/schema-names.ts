/**
 * The names a component carries into a tool (`$id`, `$anchor`,
 * `$dynamicAnchor`) and the dialect it was written in (`$schema`).
 *
 * In the document a name is given once. Dereferencing copies the component,
 * name included, to every place that refers to it, and JSON Schema 2020-12
 * (sections 8.2.2 and 9.1.2) lets a validator refuse a schema in which two
 * schemas have one name. The official SDK does, and then the whole tool list
 * is lost. Once references are resolved nothing uses the names, so they go.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { isSpecObject, setOwnProperty } from 'openapi-spec';
import { normalizeEscapes } from './base-uri';
import { once } from './once';
import type { JsonSchema } from './types';
import { SCHEMA_LIST_KEYWORDS, SCHEMA_MAP_KEYWORDS, SCHEMA_SINGLE_KEYWORDS } from './types';

type SchemaRecord = Record<string, unknown>;

const ANCHOR_KEYWORDS = ['$dynamicAnchor', '$anchor'] as const;
const DIALECT = ['$schema'] as const;
/** The keywords that give a schema a name or a dialect. */
const NAME_KEYWORDS = ['$id', ...ANCHOR_KEYWORDS, ...DIALECT] as const;
/** What `takeOut` can take out */
const REMOVABLE: ReadonlySet<string> = new Set([...NAME_KEYWORDS, '$dynamicRef']);

/**
 * Whether anything in `document` below its root has one of `NAME_KEYWORDS` as
 * a key. Hardly any document does, and then no tool made from it needs
 * `dropSchemaNames`, which reads every tool's schemas whole: on a document
 * whose tools share large components, a third of the time generation takes.
 * What is no schema counts too: that only costs the time.
 */
export function holdsSchemaNames(document: object): boolean {
  const seen = new Set<object>();
  const pending: unknown[] = Object.values(document);
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (NAME_KEYWORDS.some((keyword) => Object.hasOwn(value, keyword))) return true;
    for (const child of Object.values(value)) if (typeof child === 'object') pending.push(child);
  }
  return false;
}

/** A name that `$anchor` can give; the official SDK refuses a schema over any other */
const ANCHOR = /^[a-z_][-a-z0-9._]*$/i;

/** A schema with an `$id`, or the root: what the anchors in it belong to */
interface Resource {
  uri: string;
  anchors: Set<string>;
  /** Those there more than once */
  repeated: Set<string>;
}

/** An object of a tool's schema in which a validator looks for names, and the one that holds it */
export interface Holder {
  readonly schema: SchemaRecord;
  readonly within: Holder | undefined;
  /** No schema but a value (of an `x-` extension, `externalDocs`, ...): a name in it is none to anyone but a validator */
  readonly value: boolean;
  /** Where it is in `within`: under a keyword, or a key of the map or list under one (`in`) */
  readonly key?: string;
  readonly in?: object;
}

/** Keywords whose value is a map of subschemas */
const MAP_KEYWORDS: ReadonlySet<string> = new Set(['properties', ...SCHEMA_MAP_KEYWORDS]);
/** Keywords whose value is one subschema or a list of them */
const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  ...['items', 'additionalProperties', 'not'],
  ...SCHEMA_LIST_KEYWORDS,
  ...SCHEMA_SINGLE_KEYWORDS,
]);
/** Keywords whose value a validator takes as it is */
const LITERAL_KEYWORDS: ReadonlySet<string> = new Set(['default', 'const', 'enum']);

/**
 * What `holder` holds. A validator does not know an `x-` extension or
 * `externalDocs`, and reads an object under such a keyword like a subschema
 * (and in it, `properties` like a map of them), but no list. A property named
 * `$id` is not a name.
 */
export function heldBy(holder: Holder): Holder[] {
  const held: Holder[] = [];
  const add = (schema: unknown, value: boolean, key: string, container?: object): void => {
    if (isSpecObject(schema)) held.push({ schema, within: holder, value, key, in: container });
  };
  for (const [keyword, value] of Object.entries(holder.schema)) {
    if (value === null || typeof value !== 'object' || LITERAL_KEYWORDS.has(keyword)) continue;
    if (MAP_KEYWORDS.has(keyword) || (SCHEMA_KEYWORDS.has(keyword) && Array.isArray(value))) {
      for (const [key, member] of Object.entries(value)) add(member, holder.value, key, value);
    } else add(value, holder.value || !SCHEMA_KEYWORDS.has(keyword), keyword);
  }
  return held;
}

/** A longer name or reference is not read: relative ones add up, each under the `$id` above it */
export const LONGEST_READ = 1000;

/** The same for one with a letter outside ASCII: a host of 1,000 of them takes milliseconds to read. No host has more than 253. */
const LONGEST_INTERNATIONAL = 255;

/**
 * The URI an `$id` or a `#name` gives a schema, or a `$ref` names, below the
 * URI `base` (`''` for none); `undefined` when it is too long. `#%73ize` is
 * `#size`, as in Ajv.
 */
function resolveName(name: string, base: string): string | undefined {
  if (name.length > (/[^\0-\x7f]/.test(name.slice(0, LONGEST_READ)) ? LONGEST_INTERNATIONAL : LONGEST_READ)) return undefined;
  const against = base === '' ? undefined : base;
  // Not every URI is a base for relative ones: `urn:pet`
  const uri = (URL.canParse(name, against) ? new URL(name, against).href : name).replace(/#$/, '');
  return uri.length > LONGEST_READ ? undefined : normalizeEscapes(uri);
}

/** `resolveName` that reads each name once: a few that are slow to read can be in many places */
export function nameReader(): (name: string, base: string) => string | undefined {
  const under = once((base: string) => once((name: string) => resolveName(name, base)));
  return (name, base) => under(base)(name);
}

/** Whether a validator that reads `schema` has to follow a reference */
function refers(schema: SchemaRecord): boolean {
  return typeof schema['$ref'] === 'string' || typeof schema['$dynamicRef'] === 'string';
}

/**
 * Whether `root` or a schema in it is a reference or has a name (an `$id`, an
 * anchor, a `$schema`): a validator that cannot follow the reference, or finds
 * the name twice, refuses the schema. A reference in an `x-` value is data,
 * which no validator follows, but a name there counts to it.
 */
export function holdsReferenceOrName(root: JsonSchema): boolean {
  return holdsSome(
    root,
    ({ schema, value }) => (!value && refers(schema)) || NAME_KEYWORDS.some((keyword) => schema[keyword] !== undefined),
  );
}

/**
 * Whether a validator that reads `root` as JSON Schema draft-07, as that of
 * SDK v1 does, can refuse a value that is right in 2020-12. It does not know
 * `prefixItems`, and holds the first items to `items` too; nor `minContains`,
 * and wants one item that `contains` describes where 0 are enough.
 */
export function isNarrowerInDraft07(root: JsonSchema): boolean {
  return holdsSome(
    root,
    ({ schema, value }) =>
      !value &&
      ((schema['prefixItems'] !== undefined && schema['items'] !== undefined) ||
        (schema['contains'] !== undefined && schema['minContains'] === 0)),
  );
}

/** Whether `test` holds for `root` or anything a validator finds in it */
function holdsSome(root: JsonSchema, test: (holder: Holder) => boolean): boolean {
  const holders: Holder[] = [{ schema: root as SchemaRecord, within: undefined, value: false }];
  for (const holder of holders) {
    if (test(holder)) return true;
    for (const held of heldBy(holder)) holders.push(held);
  }
  return false;
}

/**
 * Takes the names and `$schema` out of `root`, a tree of its own (as
 * `SchemaBuilder.truncateDepth` makes it), which is changed in place: every
 * tool schema is JSON Schema 2020-12, whatever a component was written in.
 *
 * A tool can still refer by name: a recursive component that names itself by
 * its `$id` keeps that `$ref`, and `$dynamicRef` is never resolved. Then the
 * names stay, and only a second use is changed (`keepOneOfEach`).
 *
 * An `$id` in an `x-` extension is data, which the tool keeps as written,
 * unless a client would refuse the tool over it (`dropRefusedValues`). One
 * that is too long to read names nothing, and always goes.
 */
export function dropSchemaNames(root: JsonSchema): void {
  // The outermost come first, and those are cut the least
  const holders: Holder[] = [{ schema: root as SchemaRecord, within: undefined, value: false }];
  let named = false;
  let referred = false;
  for (const holder of holders) {
    const { schema, value } = holder;
    named ||= NAME_KEYWORDS.some((keyword) => schema[keyword] !== undefined);
    referred ||= !value && refers(schema);
    for (const held of heldBy(holder)) holders.push(held);
  }
  if (!named) return;

  const uriOf = nameReader();
  const schemas = holders.filter(({ value }) => !value);
  for (const { schema } of schemas) takeOut(schema, referred ? DIALECT : NAME_KEYWORDS);
  if (referred) keepOneOfEach(schemas, uriOf);
  dropRefusedValues(holders, uriOf);
  leaveOutTaken(holders);
}

/** Makes `keywords` of `schema` read as absent, until `leaveOutTaken` leaves them out */
function takeOut(schema: SchemaRecord, keywords: readonly string[]): void {
  for (const keyword of keywords) if (schema[keyword] !== undefined) schema[keyword] = undefined;
}

/**
 * Leaves out what `takeOut` took out. Each schema but the root becomes a new object in its place, those it holds first:
 * `delete` leaves an object of three to five times the size, and the tools of a run can hold millions of them.
 */
function leaveOutTaken(holders: readonly Holder[]): void {
  for (let index = holders.length - 1; index >= 0; index--) {
    const { schema, within, key, in: container = within?.schema } = holders[index];
    // What was the value of a name stays out with it
    if (container !== undefined && (container as SchemaRecord)[key!] !== schema) continue;
    const isTaken = (keyword: string): boolean => schema[keyword] === undefined && REMOVABLE.has(keyword);
    const taken = Object.keys(schema).filter(isTaken);
    if (taken.length === 0) continue;
    if (container === undefined) for (const keyword of taken) delete schema[keyword];
    else {
      const kept = Object.entries(schema).filter(([keyword]) => !isTaken(keyword));
      setOwnProperty(container as SchemaRecord, key!, Object.fromEntries(kept));
    }
  }
}

/**
 * Makes the names of `schemas` unique: a further use of an `$id` becomes one
 * of its own (`?copy=2`), which leaves the references in that copy as they
 * are, and a further anchor goes, since the first one is on the same
 * component. A `$dynamicRef` to such an anchor becomes a `$ref`: the two mean
 * the same inside one `$id`, but Ajv finds a `$dynamicAnchor` only on the way
 * it came, and checks a value it reaches through the copy against the root
 * instead.
 */
function keepOneOfEach(schemas: readonly Holder[], uriOf: ReturnType<typeof nameReader>): void {
  const resources = new Map<Holder | undefined, Resource>();
  const uses = new Map<string, number>();
  for (const holder of schemas) {
    const { schema, within } = holder;
    let resource = resources.get(within) ?? { uri: '', anchors: new Set(), repeated: new Set() };
    const id = schema['$id'];
    const uri = typeof id === 'string' ? uriOf(id, resource.uri) : undefined;
    if (uri === undefined) takeOut(schema, ['$id']);
    else {
      resource = { uri, anchors: new Set(), repeated: new Set() };
      const use = (uses.get(uri) ?? 0) + 1;
      uses.set(uri, use);
      const name = id as string;
      if (use > 1) schema['$id'] = `${name.replace(/#$/, '')}${name.includes('?') ? '&' : '?'}copy=${use}`;
    }
    resources.set(holder, resource);
    for (const keyword of ANCHOR_KEYWORDS) {
      const anchor = schema[keyword];
      if (typeof anchor !== 'string') continue;
      if (resource.anchors.has(anchor)) {
        takeOut(schema, [keyword]);
        resource.repeated.add(anchor);
      } else resource.anchors.add(anchor);
    }
  }
  for (const holder of schemas) {
    const { schema } = holder;
    const reference = schema['$dynamicRef'];
    if (typeof reference !== 'string' || schema['$ref'] !== undefined) continue;
    if (!resources.get(holder)!.repeated.has(reference.slice(1))) continue;
    takeOut(schema, ['$dynamicRef']);
    schema['$ref'] = reference;
  }
}

/**
 * Takes `$id` and the anchors out of the values of a tool that are no schemas
 * if one of them is there twice (or in a schema as well), or is no name at
 * all. All of them, so that every copy of a component looks the same.
 */
function dropRefusedValues(holders: readonly Holder[], uriOf: ReturnType<typeof nameReader>): void {
  const uris = new Map<Holder | undefined, string>();
  const names = new Set<string>();
  let refused = false;
  for (const holder of holders) {
    const { schema, within } = holder;
    let uri = uris.get(within) ?? '';
    const given: string[] = [];
    const id = schema['$id'];
    if (typeof id === 'string') {
      const own = uriOf(id, uri);
      refused ||= own === undefined;
      uri = own ?? uri;
      given.push(uri);
    }
    uris.set(holder, uri);
    for (const keyword of ANCHOR_KEYWORDS) {
      const anchor = schema[keyword];
      if (typeof anchor !== 'string') continue;
      refused ||= !ANCHOR.test(anchor);
      given.push(`${uri}#${anchor}`);
    }
    for (const name of given) {
      refused ||= names.has(name);
      names.add(name);
    }
  }
  if (!refused) return;
  for (const { schema, value } of holders) if (value) takeOut(schema, ['$id', ...ANCHOR_KEYWORDS]);
}
