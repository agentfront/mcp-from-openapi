import type { ReferenceFollower } from './base-uri';

/**
 * Where dereferencing put a value in place of a `$ref`, and the `$ref` text it
 * replaced.
 *
 * Both dereferencers record here (`dereferenceInternal` and
 * `MergedReferences`), for the document copy they produce, so a value the
 * document wrote with a `$ref` can be given back as a `$ref`. That matters for
 * specification extensions: a `$ref` inside an `x-` value is not a Reference
 * Object in any OpenAPI version, yet a dereferencer resolves it anyway, and a
 * few such references (Stripe's `x-expansionResources`) expand into whole
 * schema graphs once copied into a tool.
 *
 * Two records, both `WeakMap`s, so the document gains no property, an object
 * nobody dereferenced has no entry, and a document the garbage collector frees
 * takes its entries with it:
 *
 * - by site, the container and key that held the `$ref`, with the value put
 *   there: the exact text, while that key still holds that value (a value a
 *   caller puts there later is not the reference);
 * - by value, for an object put in place of a `$ref`: what finds it again in a
 *   copy of its container, which `MergedReferences` makes for a `$ref` with
 *   siblings and the Swagger 2.0 conversion for a schema it rewrites. The
 *   first text recorded for the value is kept. For `dereferenceInternal` that
 *   object is a copy, which stands at such places only. `MergedReferences` puts the
 *   object itself there, so with several documents one written in an extension
 *   and referenced from elsewhere comes back as such a reference.
 *
 * The text is the one the dereferencer read: a reference to the document's
 * own URI in the local form `prepare` gave it, relative to the file it was
 * written in for a multi-file document, without the keywords written next to
 * it. Internal: not part of the barrel.
 */
const sites = new WeakMap<object, Map<string, { ref: string; value: unknown }>>();
const byValue = new WeakMap<object, string>();

/** Record that `container[key]` held `{ $ref: ref }`, replaced by `value` */
export function recordReferenceSite(container: object, key: string | number, ref: string, value: unknown): void {
  let byKey = sites.get(container);
  if (!byKey) {
    byKey = new Map();
    sites.set(container, byKey);
  }
  byKey.set(String(key), { ref, value });
}

/** Record the same for `value` wherever it stands, when it is an object */
export function recordReferenceValue(value: unknown, ref: string): void {
  if (value !== null && typeof value === 'object' && !byValue.has(value)) byValue.set(value, ref);
}

/** Give `to`, a copy of `from` made for the texts beside a `$ref`, the sites recorded for `from` */
export function copyReferenceSites(from: object, to: object): void {
  for (const [key, { ref, value }] of sites.get(from) ?? []) recordReferenceSite(to, key, ref, value);
}

/** The `$ref` text that `value` was put in place of at `container[key]`: `undefined` for a value written there itself */
export function referenceIn(container: object, key: string | number, value: unknown): string | undefined {
  const site = sites.get(container)?.get(String(key));
  return site && site.value === value ? site.ref : undefined;
}

/**
 * The `$ref` text that `value`, found at `container[key]`, was put in place
 * of: by its site while it holds the value put there, else, for an object, by
 * the value itself. `undefined` for a value no `$ref` became.
 */
export function referenceAt(container: object, key: string | number, value: unknown): string | undefined {
  const ref = referenceIn(container, key, value);
  if (ref !== undefined) return ref;
  return value !== null && typeof value === 'object' ? byValue.get(value) : undefined;
}

/** What a reference says about what it leads to */
export type Texts = Readonly<Record<string, string>>;

/** The texts beside the `$ref` of `reference`, which count where it stands (OpenAPI 3.1 and later) */
export function textsBeside(reference: object): Texts {
  const { title, summary, description } = reference as Record<string, unknown>;
  const texts = Object.entries({ title, summary, description }).filter(([, text]) => typeof text === 'string');
  return Object.fromEntries(texts) as Texts;
}

const described = new WeakMap<object, { readonly schema: object; readonly texts: Texts }>();

/** Record that `copy` is `schema` but for `texts`, which stood beside the `$ref` that led to it */
export function recordDescribed(copy: object, schema: object, { summary: _, ...texts }: Texts): void {
  // `summary` is no keyword of a schema
  described.set(copy, { schema: undescribed(schema), texts: { ...textsOf(schema), ...texts } });
}

/**
 * The schema that `schema` is, whatever texts stood beside the `$ref` that led to it. A schema that contains itself
 * also does where a reference to it has texts of its own.
 */
export function undescribed<T>(schema: T): T {
  return (described.get(schema as object)?.schema as T | undefined) ?? schema;
}

/** The texts that stood beside the `$ref` that `schema` was put in place of, when it is another schema but for them */
export function textsOf(schema: unknown): Texts | undefined {
  return described.get(schema as object)?.texts;
}

/** A document as its author wrote it, and how the references in it are followed */
export interface WrittenDocument {
  readonly document: object;
  readonly follow: ReferenceFollower;
  /** The references it holds are not resolved any more: a tool has those of its schemas as written */
  readonly keepsReferences?: boolean;
}

const written = new WeakMap<object, WrittenDocument>();

/**
 * Record that `copy` is `original`, with its local references resolved or as
 * written, and nothing read from elsewhere. The record is on the copy, which
 * one generator made for itself: two generators can load one document and
 * follow its references differently.
 */
export function recordWrittenDocument(copy: object, original: WrittenDocument): void {
  written.set(copy, original);
}

/**
 * The document `copy` was made from, whose places are the ones its
 * author knows: a component stays in `components`, not copied to each `$ref`.
 * `undefined` when references to other documents were resolved, since only the
 * copy holds what they lead to.
 */
export function writtenDocument(copy: object): WrittenDocument | undefined {
  return written.get(copy);
}

/** Whether `key` names a specification extension (`x-...`), whose value OpenAPI never reads */
export function isExtensionKey(key: string): boolean {
  return key.startsWith('x-');
}
