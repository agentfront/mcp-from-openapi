/**
 * The `$ref`s of a tool's schema that lead out of it.
 *
 * A client has the schema and nothing else, so it cannot follow a `$ref` to a
 * component or to another file. The official SDK refuses the whole tool list
 * over one in an output schema, and the API of a model a tool whose input
 * schema has one. Generation puts the target in place of every `$ref` it can
 * read, so such a one stays only with `dereference: false`, or where another
 * document was not read (`secureDefaults`). One that stays and leads to a
 * place in the schema is fine: a recursive component that names itself by its
 * `$id` keeps it (see `dropSchemaNames`).
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { ownProperty } from 'openapi-spec';
import { normalizeEscapes } from './base-uri';
import { once } from './once';
import { heldBy, type Holder } from './schema-names';

/** The URI of a schema without an `$id` */
const ROOT = 'schema://tool/';

/**
 * A longer name or reference is not read, and counts as one that leads
 * somewhere: relative ones add up, each under the `$id` above it.
 */
const LONGEST_READ = 1000;

/** The same for one with a letter outside ASCII: a host of 1,000 of them takes milliseconds to read. No host has more than 253. */
const LONGEST_INTERNATIONAL = 255;

/**
 * The URI an `$id` or a `#name` gives a schema, or a `$ref` names;
 * `undefined` when it is too long. `#%73ize` is `#size`, as in Ajv.
 */
function resolveName(name: string, base: string): string | undefined {
  if (name.length > (/[^\0-\x7f]/.test(name.slice(0, LONGEST_READ)) ? LONGEST_INTERNATIONAL : LONGEST_READ)) return undefined;
  // Not every URI is a base for relative ones: `urn:pet`
  const uri = URL.canParse(name, base) ? new URL(name, base).href.replace(/#$/, '') : name;
  return uri.length > LONGEST_READ ? undefined : normalizeEscapes(uri);
}

/** What a segment of a pointer names. A `%` that starts no escape stays as it is. */
function propertyOf(segment: string): string {
  let name = segment;
  try {
    name = decodeURIComponent(segment);
  } catch {
    // Read as written
  }
  return name.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** The properties a JSON Pointer in a fragment goes through. Ajv decodes each segment on its own too. */
const segmentsOf = (pointer: string): string[] =>
  Array.from(pointer.matchAll(/\/([^/]*)/g), ([, segment]) => propertyOf(segment));

/** What a pointer leads to. The first segment that finds nothing ends it, however many follow. */
function follow(segments: string[], schema: unknown): unknown {
  let target = schema;
  for (const segment of segments) {
    target = ownProperty(target, segment);
    if (target === undefined) break;
  }
  return target;
}

/** What names and pointers say */
export interface ReferenceTexts {
  uriOf: (name: string, base: string) => string | undefined;
  segmentsOf: (pointer: string) => string[];
}

/** Reads each name and pointer once: a document can use a few that are slow to read in every tool */
export function referenceTexts(): ReferenceTexts {
  const under = once((base: string) => once((name: string) => resolveName(name, base)));
  return { uriOf: (name, base) => under(base)(name), segmentsOf: once(segmentsOf) };
}

/** Whether `ref` leads to one of the schemas in `names`, or to a place in one */
function isFound(ref: string, base: string, names: ReadonlyMap<string, unknown>, texts: ReferenceTexts): boolean {
  if (ref.length > LONGEST_READ) return true;
  const hash = `${ref}#`.indexOf('#');
  const uri = hash === 0 ? base : texts.uriOf(ref.slice(0, hash), base);
  if (uri === undefined) return true;
  const fragment = ref.slice(hash + 1);
  if (fragment !== '' && !fragment.startsWith('/')) {
    const name = texts.uriOf(`#${fragment}`, uri);
    return name === undefined || names.has(name);
  }
  const target = follow(texts.segmentsOf(fragment), names.get(uri));
  return target !== undefined && target !== null; // Validators take any other value for a schema
}

/**
 * The `$ref`s in the schema `root` of a tool that lead out of it, each once
 * and as written. Pass the same `texts` for all tools of a document.
 */
export function outsideReferences(root: object | undefined, texts = referenceTexts()): string[] {
  if (root === undefined) return [];
  const names = new Map<string, unknown>([[ROOT, root]]);
  const references: Array<[ref: string, base: string]> = [];
  const bases = new Map<Holder | undefined, string>([[undefined, ROOT]]);
  let unread = 0;
  const holders: Holder[] = [{ schema: root as Record<string, unknown>, within: undefined, value: false }];
  // Grows while it is read
  for (const holder of holders) {
    const { $id, $anchor, $dynamicAnchor, $ref } = holder.schema;
    let base = bases.get(holder.within)!;
    if (typeof $id === 'string') {
      // What is in a schema with a name too long to read is in no other one
      base = texts.uriOf($id, base) ?? `${ROOT}${++unread}/`;
      names.set(base, holder.schema);
    }
    bases.set(holder, base);
    for (const anchor of [$anchor, $dynamicAnchor]) {
      const name = typeof anchor === 'string' ? texts.uriOf(`#${anchor}`, base) : undefined;
      if (name !== undefined) names.set(name, holder.schema);
    }
    if (typeof $ref === 'string' && !holder.value) references.push([$ref, base]);
    for (const held of heldBy(holder)) holders.push(held);
  }
  // One can be in thousands of places
  const isFoundUnder = once((base: string) => once((ref: string) => isFound(ref, base, names, texts)));
  return [...new Set(references.filter(([ref, base]) => !isFoundUnder(base)(ref)).map(([ref]) => ref))];
}
