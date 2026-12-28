import type { OperationObject, ParameterObject } from './types';
import { isReferenceObject } from './types';
import { analyzeParameters, textOf } from './parameter-resolver';
import { isSuccessStatus, readStatusKey } from './response-builder';
import { LONGEST_KEY, once } from './once';
import { pathEntries } from './operation-fields';
import { undescribed } from './reference-sites';
import { messageText, operationLabel } from './validator';
import {
  MAX_CONVERSION_ENTRIES,
  detectSpecVersion,
  isSpecObject,
  isSwagger2,
  listOperations,
  ownProperty,
  readParameterName,
  resolveOperationLayout,
  upgradeSwagger2,
  wireMethod,
} from 'openapi-spec';

export type LintSeverity = 'error' | 'warning' | 'info';

/**
 * One agent-readiness finding. `path` names the operation (`GET /users`), or
 * is empty for a finding about the whole document;
 * `hint` says how to fix it — in the spec or via generate options/overlays.
 */
export interface LintFinding {
  severity: LintSeverity;
  /** Stable kebab-case finding code */
  code: string;
  message: string;
  path: string;
  hint?: string;
}

export interface LintResult {
  /** Sorted: errors first, then warnings, then infos; by path within each */
  findings: LintFinding[];
  counts: { error: number; warning: number; info: number };
}

/**
 * Query parameters that page a list, by their simplified name (`simplifiedName`),
 * so `pagesize` stands for `pageSize`, `page_size` and `page[size]`. The name
 * must be one of these as a whole: `created_after` is a filter, and `token` is
 * not here, as APIs use it for a credential.
 */
const PAGING_NAMES = new Set([
  // The page itself, also as JSON:API's `page[...]` family
  'page',
  'pagenumber',
  'pagetoken',
  'pageoffset',
  'pagecursor',
  'pageafter',
  'pagebefore',
  // How much of the list
  'pagesize',
  'pagelimit',
  'perpage',
  'limit',
  'top',
  'maxresults',
  // Where to go on
  'offset',
  'startindex',
  'startat',
  'cursor',
  'marker',
  'after',
  'before',
  'startingafter',
  'endingbefore',
  'nexttoken',
  'skiptoken',
  'continuationtoken',
]);

/**
 * Simplified names that page a list only beside another paging parameter, as
 * `skip` with `take` and `first` with `last` or `after` do. Alone they are as
 * likely to mean something else: `?last=7d`, `?first=Ada`.
 */
const PAIRED_PAGING_NAMES = new Set(['skip', 'take', 'first', 'last']);

/** A name in lower case with its letters and digits only, of any script: `$top` is `top`, and `limité` is not `limit` */
function simplifiedName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Whether a schema is that of a date, also as a member of a composition: OpenAPI 3.1 writes "or null" as an `anyOf` */
function isDate(schema: unknown, reads: Reads): boolean {
  return composedSchemas([schema], reads).some(({ format }) => format === 'date' || format === 'date-time');
}

/**
 * The names, as the document writes them, of the query parameters that page a
 * list. A `start_at` that is a date is a filter, not the index `startAt` is.
 * Shared with the response hints. Internal.
 */
export function paginationParameters(
  queryParameters: Array<{ name: string; schema: unknown }>,
  reads = UNLIMITED,
): string[] {
  const known = queryParameters
    .map(({ name, schema }) => ({ name, simplified: simplifiedName(name), schema }))
    .filter(({ simplified }) => PAGING_NAMES.has(simplified) || PAIRED_PAGING_NAMES.has(simplified))
    .filter(({ simplified, schema }) => simplified !== 'startat' || !isDate(schema, reads));
  const names = new Set(known.map(({ simplified }) => simplified));
  const paged = names.size > 1 || [...names].some((simplified) => PAGING_NAMES.has(simplified));
  return paged ? [...new Set(known.map(({ name }) => name))] : [];
}

/** Nesting depth beyond which schemas measurably hurt agent accuracy */
const DEEP_SCHEMA_THRESHOLD = 8;

/** Property count beyond which a single object bloats the context window */
const WIDE_SCHEMA_THRESHOLD = 30;

interface SchemaShape {
  depth: number;
  widestObject: number;
  /** Whether it has an `example` or `examples`, at any depth */
  hasExample: boolean;
  /** Whether it leads to a schema that holds itself */
  isCyclic: boolean;
}

/** The most entries a `Map` can hold */
const MAX_MAP_SIZE = 2 ** 24;

const NO_SHAPE: SchemaShape = { depth: 0, widestObject: 0, hasExample: false, isCyclic: false };
const A_CYCLE: SchemaShape = { ...NO_SHAPE, isCyclic: true };

/** The shape of schemas side by side: the larger of each */
function largerShape(a: SchemaShape, b: SchemaShape): SchemaShape {
  return {
    depth: Math.max(a.depth, b.depth),
    widestObject: Math.max(a.widestObject, b.widestObject),
    hasExample: a.hasExample || b.hasExample,
    isCyclic: a.isCyclic || b.isCyclic,
  };
}

/**
 * The child schemas the lint walks visit, in order: property VALUES (a
 * property merely NAMED 'example' is not one), single or tuple schemas, and
 * composition members. Holes are skipped, as with `forEach`. Each list is
 * counted before it is kept, as many schemas can hold the same endless one.
 */
function schemaChildren(record: Record<string, unknown>, reads: Reads): unknown[] {
  const children: unknown[] = [];
  const add = (list: unknown[]): void => {
    reads.left -= list.length;
    if (reads.left >= 0) list.forEach((child) => children.push(child));
  };
  const properties = record['properties'];
  if (properties && typeof properties === 'object') add(Object.values(properties));
  for (const key of ['items', 'additionalProperties', 'not', 'contentSchema']) {
    const value = record[key];
    if (value && typeof value === 'object') add(Array.isArray(value) ? value : [value]);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const value = record[key];
    if (Array.isArray(value)) add(value);
  }
  return children;
}

/** Whether a schema or a media type has an example of its own */
const showsExample = (record: Record<string, unknown>): boolean =>
  record['example'] !== undefined || record['examples'] !== undefined;

/** A schema being measured, or measured: its shape starts with what it says itself, then takes in each child as it finishes */
interface MeasuredSchema extends SchemaShape {
  children: unknown[];
  /** The child to measure next */
  next: number;
  /** The last walk that entered it, and whether that walk is done with it */
  walk: object;
  isMeasured: boolean;
}

/**
 * Measure a schema's nesting depth and widest object, and look for an example
 * in it — cycle-safe AND shared-node-correct: dereferenced documents reuse ONE
 * object per component, so repeat visits return the memoized shape instead of
 * zeros (only a true cycle — an in-progress ancestor — measures as empty).
 * Walks with an explicit stack, depth-first, so a schema of any depth can be
 * measured (issue #50).
 *
 * `known` keeps what was read for the other schemas of a document, which can
 * wrap the same huge one in every operation. A schema that leads to a cycle is
 * measured again by each walk, without reading it again: its depth depends on
 * where the walk enters the cycle, the rest of its shape does not.
 */
function measureSchema(root: unknown, known: Map<object, MeasuredSchema>, reads: Reads): SchemaShape {
  const walk = {};
  // What `known` has no room for
  const others = new Map<object, MeasuredSchema>();
  const open: MeasuredSchema[] = [];
  // A node's shape when known right away, else `undefined` with the schema in `open`
  const enter = (value: unknown): SchemaShape | undefined => {
    if (value === null || typeof value !== 'object') return NO_SHAPE;
    // The shape does not depend on the texts beside a reference
    const node = undescribed(value);
    let schema = known.get(node) ?? others.get(node);
    if (schema === undefined) {
      const record = node as Record<string, unknown>;
      const properties = record['properties'];
      schema = {
        depth: 0,
        widestObject: properties && typeof properties === 'object' ? Object.keys(properties).length : 0,
        hasExample: showsExample(record),
        isCyclic: false,
        children: schemaChildren(record, reads),
        next: 0,
        walk,
        isMeasured: false,
      };
      (known.size === MAX_MAP_SIZE ? others : known).set(node, schema);
    } else {
      if (schema.isMeasured && (schema.walk === walk || !schema.isCyclic)) return schema;
      // Still being measured: a real cycle
      if (schema.walk === walk) return A_CYCLE;
      reads.left -= schema.children.length;
      schema.depth = 0;
      schema.next = 0;
      schema.walk = walk;
      schema.isMeasured = false;
    }
    open.push(schema);
    return undefined;
  };

  if (--reads.left < 0) return NO_SHAPE;
  let shape = enter(root);
  while (open.length > 0 && reads.left >= 0) {
    const schema = open[open.length - 1];
    // The child before `next` is measured
    if (shape) Object.assign(schema, largerShape(schema, shape));
    if (schema.next < schema.children.length) {
      shape = enter(schema.children[schema.next++]);
      continue;
    }
    open.pop();
    schema.depth++;
    schema.isMeasured = true;
    shape = schema;
  }
  // None when the limit ended the walk. A copy, as another walk can measure the schema again.
  return largerShape(shape ?? NO_SHAPE, NO_SHAPE);
}

type SchemaRecord = Record<string, unknown>;

/** `read` once for each schema, whatever texts stand beside the `$ref`s to it: they do not change the result. Internal. */
export function onceBySchema<T>(read: (schema: unknown) => T): (schema: unknown) => T {
  const known = once(read);
  return (schema) => known(undescribed(schema));
}

/** How many schemas, properties and parameters may still be read. Below 0 reading ends, and what was found means nothing. Internal. */
export interface Reads {
  left: number;
}

export const UNLIMITED: Reads = { left: Infinity };

/** Whether a schema has an `example` or `examples`, at any depth. Shared with the score. Internal. */
export const hasExample = (schema: unknown): boolean => measureSchema(schema, new Map(), UNLIMITED).hasExample;

/** `schemas` and the members of their `allOf`, `anyOf` and `oneOf`, at any depth: all that describes one value */
function composedSchemas(schemas: unknown[], reads = UNLIMITED): SchemaRecord[] {
  const composed = new Set<SchemaRecord>();
  const pending = [...schemas];
  reads.left -= schemas.length;
  while (pending.length > 0 && reads.left >= 0) {
    const schema = pending.pop();
    if (!isSpecObject(schema) || composed.has(schema)) continue;
    composed.add(schema);
    // A list of types is read too, and can be endless
    if (Array.isArray(schema['type'])) reads.left -= schema['type'].length;
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      const members = schema[key];
      if (!Array.isArray(members)) continue;
      reads.left -= members.length;
      if (reads.left >= 0) members.forEach((member) => pending.push(member));
    }
  }
  return [...composed];
}

/** Whether one of the schemas of a value has the type `name`, alone or in a list of types */
function hasType(schemas: SchemaRecord[], name: string): boolean {
  return schemas.some(({ type }) => type === name || (Array.isArray(type) && type.includes(name)));
}

/** Whether a value is an array with no limit to its length */
function isUnboundedArray(schemas: SchemaRecord[]): boolean {
  return hasType(schemas, 'array') && schemas.every((schema) => schema['maxItems'] === undefined);
}

/**
 * Whether a value is an array of objects with no limit to its length. Items
 * still a `$ref` (`lintDocument` can get a document as written) count as
 * objects: what a document gives a name to mostly is one.
 */
function isUnboundedArrayOfObjects(schemas: SchemaRecord[], reads: Reads): boolean {
  if (!isUnboundedArray(schemas)) return false;
  const items = composedSchemas(
    schemas.map((schema) => schema['items']),
    reads,
  );
  return hasType(items, 'object') || items.some((item) => isSpecObject(item['properties']) || isReferenceObject(item));
}

/** Properties that hold a list beside the data, not the data; JSON:API has the related objects in `included` */
const NOT_THE_DATA = new Set(['errors', 'messages', 'included']);

/**
 * Whether a response is a list, which needs paging: an array without
 * `maxItems`, or a page of one. A page is an object without an `id` in which
 * exactly one property is an array of objects without `maxItems`. An object
 * with an `id`, or with several such lists, is one thing with its parts: a pet
 * with its tags has nothing to page. Shared with the score, which reads all
 * responses of a document within one limit. Internal.
 */
export function returnsList(response: unknown, reads = UNLIMITED, known: KnownPages = new Map()): boolean {
  const schemas = composedSchemas([response], reads);
  if (isUnboundedArray(schemas)) return true;

  const described = [...new Set(schemas.map(({ properties }) => properties).filter(isSpecObject))];
  // Many operations can wrap one large object, each in a schema of its own
  const alone = described.length === 1 ? described[0] : undefined;
  const isKnownPage = alone && known.get(alone);
  if (isKnownPage !== undefined) return isKnownPage;
  const isPage = describesPage(described, reads);
  if (alone) known.set(alone, isPage);
  return isPage;
}

/** Whether the `properties` of an object, in one or several parts, are those of a page */
type KnownPages = Map<SchemaRecord, boolean>;

function describesPage(parts: SchemaRecord[], reads: Reads): boolean {
  // By name, as several members of a composition can describe one property
  const properties = new Map<string, unknown[]>();
  for (const described of parts) {
    if (reads.left < 0) break;
    const entries = Object.entries(described);
    reads.left -= entries.length;
    for (const [name, property] of entries) {
      const known = properties.get(name);
      if (known) known.push(property);
      else properties.set(name, [property]);
    }
  }
  if (properties.has('id')) return false;
  const lists = [...properties].filter(
    ([name, property]) => !NOT_THE_DATA.has(name) && isUnboundedArrayOfObjects(composedSchemas(property, reads), reads),
  );
  return lists.length === 1;
}

/** What lint reads from the parameters that apply to an operation, for the path item list it was merged with */
interface ParameterSummary {
  /** The path item's `parameters` value */
  pathLevel: unknown;
  /** The names of the parameters without a description, as a message lists them */
  undescribed: string;
  /** Whether a query parameter names pagination */
  paginated: boolean;
}

/** At most this many names are listed in a message */
const LISTED_NAMES = 10;

/** `names` for a message, at most `LISTED_NAMES` of them, each cut to `maxLength`: `a, b, c and 7 more`. Internal. */
export function listNames(names: string[], maxLength?: number): string {
  const listed = names
    .slice(0, LISTED_NAMES)
    // Cut again once it is escaped, which can make it six times as long
    .map((name) => messageText(messageText(name, maxLength), maxLength))
    .join(', ');
  return names.length > LISTED_NAMES ? `${listed} and ${names.length - LISTED_NAMES} more` : listed;
}

/** Reading a parameter takes about as long as this many schemas, and a letter of its name, which is read to its end */
const PARAMETER_READS = 5;
const LETTER_READS = 0.2;

/**
 * What lint reads of the Parameter Objects of a `parameters` value. A document
 * being linted may be imperfect, so anything that is not an array of objects
 * is skipped, as is each entry that is not an object, is a Reference Object or
 * has no name. A number or boolean name is read as its text, as generation
 * reads it. All entries are counted first, as skipping one takes time too.
 */
function readParameters(value: unknown, reads: Reads): ParameterObject[] {
  const list = Array.isArray(value) ? value : [];
  reads.left -= PARAMETER_READS * list.length;
  if (reads.left < 0) return [];
  return list.filter(isSpecObject).flatMap((param) => {
    const name = readParameterName(param['name']);
    if (isReferenceObject(param) || name.kind === 'invalid') return [];
    const { in: location, description, schema } = param;
    reads.left -= LETTER_READS * (name.name.length + (textOf(location)?.length ?? 0));
    return [{ name: name.name, in: location, description, schema } as ParameterObject];
  });
}

/** A map of the document. Any other value has no entries: a text would give its letters. */
const mapOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** The media types of a `content` map: what is none in it is skipped */
const mediaTypes = (content: unknown): SchemaRecord[] => Object.values(mapOf(content)).filter(isSpecObject);

/**
 * What the document says an operation does, or `undefined` when a text is too
 * long to read for each of the operations that can share it: one that long
 * says something, whatever it starts with.
 */
function proseOf({ summary, description }: OperationObject): string | undefined {
  const texts = [textOf(summary) ?? '', textOf(description) ?? ''];
  return texts.some((text) => text.length > LONGEST_KEY) ? undefined : texts.join(' ').trim();
}

/**
 * How often a schema, a property or a parameter is read in a document, and how
 * much more often for each of its operations. The largest real API we tried
 * needs 5% of that, and one that wraps one of 158 resources, which all lead to
 * one another, in each operation 68%. Reading large schemas again for each of
 * many operations can take minutes, even in a small document.
 */
const READS = 20_000_000;
const READS_PER_OPERATION = 100;

/**
 * What each further path or method of an operation counts as: little is read
 * again, but it can have findings of its own, and they take memory
 */
const REPEATED_OPERATION_READS = 200;

/**
 * Lint an OpenAPI document for agent-readiness: the spec-quality gaps that
 * measurably degrade tool-calling accuracy (missing operationIds, absent or
 * vague descriptions, unpaginated list endpoints, oversized schemas, missing
 * examples). Small spec fixes routinely take tool-call success rates from
 * mediocre to near-perfect — each finding carries a concrete hint.
 *
 * Meant for imperfect documents: a value that cannot be read (a path item, a
 * `parameters` list, a parameter that is not an object, ...) is skipped
 * rather than failing. It lints the operations the generator generates: the
 * ones the declared version has (`query` and `additionalOperations` from
 * OpenAPI 3.2; the eight historical methods when the version is older,
 * missing or malformed).
 *
 * A Swagger 2.0 document is converted to OpenAPI 3.0 first (`upgradeSwagger2`,
 * whose diagnostics are not reported here), so its findings are those of the
 * tools it generates; pass it dereferenced, as `generator.lint()` does: a
 * `$ref` left in it is not followed. A conversion abandoned at
 * `MAX_CONVERSION_ENTRIES` leaves no operation to lint: the result is one
 * `swagger-conversion-too-large` error about the whole document (path `''`),
 * so it never reads as a clean document (`generator.lint()` throws the
 * `ParseError` generation throws instead).
 *
 * What operations share is read once, or, where that is not possible, up to a
 * limit no real API we know reaches (`READS`). Past it, one `unread-schemas`
 * warning (path `''`) says how many operations are linted without their
 * parameters and schemas, and which is the first. Additional operations that
 * an earlier path has too are then only counted.
 */
export function lintDocument(document: object): LintResult {
  if (isSwagger2(document)) {
    const upgraded = upgradeSwagger2(document);
    if (upgraded.tooLarge) return lintResult([conversionTooLarge()]);
    return lintDocument(upgraded.document);
  }
  const findings: LintFinding[] = [];
  const operationIds = new Map<string, string[]>();
  const reads: Reads = { left: READS };
  let operations = 0;
  // Those with their parameters and schemas read, and the first without
  let read = 0;
  let firstUnread = '';

  // What operations share (a path item, a response, a schema) is read once
  const shapes = new Map<object, MeasuredSchema>();
  const measure = onceBySchema((schema) => measureSchema(schema, shapes, reads));
  const pages: KnownPages = new Map();
  const isList = onceBySchema((schema) => returnsList(schema, reads, pages));
  const shapeOf = once((content: unknown) =>
    mediaTypes(content)
      .map((media) => largerShape(measure(media['schema']), { ...NO_SHAPE, hasExample: showsExample(media) }))
      .reduce(largerShape, NO_SHAPE),
  );
  const holdsList = once((content: unknown) => mediaTypes(content).some((media) => isList(media['schema'])));
  const readResponses = once((value: unknown) => {
    const responses = mapOf(value);
    // Read as generation reads them: `2XX`, or a code from 200 to 299
    const successCodes = Object.keys(responses).filter((key) => isSuccessStatus(readStatusKey(key)));
    const contentsOf = (codes: string[]): unknown[] =>
      codes
        .map((code) => responses[code])
        .filter((response): response is SchemaRecord => isSpecObject(response) && !isReferenceObject(response))
        .map((response) => response['content']);
    return {
      describesSuccess: successCodes.length > 0 || Boolean(responses['default']),
      shape: contentsOf([...successCodes, 'default']).map(shapeOf).reduce(largerShape, NO_SHAPE),
      // Beside a described success, `default` is the errors
      isList: contentsOf(successCodes.length > 0 ? successCodes : ['default']).some(holdsList),
    };
  });
  const parameterSummaries = new WeakMap<object, ParameterSummary>();
  const summarizeParameters = (operation: object, pathLevel: unknown): ParameterSummary => {
    const known = parameterSummaries.get(operation);
    if (known !== undefined && known.pathLevel === pathLevel) return known;
    const [onPath, own] = [pathLevel, ownProperty(operation, 'parameters')].map((list) => readParameters(list, reads));
    if (reads.left < 0) return { pathLevel, undescribed: '', paginated: false };
    // The parameters that apply, merged exactly as generation merges them (an operation parameter
    // overrides the path-level one with the same name and location)
    const parameters = analyzeParameters(onPath, own).effective.map((slot) => slot.parameter as ParameterObject);
    const summary: ParameterSummary = {
      pathLevel,
      undescribed: listNames(parameters.filter((param) => !param.description).map((param) => param.name)),
      paginated:
        paginationParameters(
          parameters.filter((param) => param.in === 'query').map(({ name, schema }) => ({ name, schema })),
          reads,
        ).length > 0,
    };
    parameterSummaries.set(operation, summary);
    return summary;
  };

  const layout = resolveOperationLayout(detectSpecVersion(document));
  const fixedMethods = { ...layout, additionalOperations: false };
  // Paths can share a map of additional operations of any size, so each is listed once
  const additionalOperations = once((map: unknown) => listOperations({ additionalOperations: map }, { layout }).operations);
  // The operations, and the lists of additional ones, of the paths so far
  const seen = new WeakSet<object>();
  const paths = ownProperty(document, 'paths');
  for (const [pathStr, pathItem] of pathEntries(isSpecObject(paths) ? paths : {}).sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    if (!isSpecObject(pathItem) || isReferenceObject(pathItem)) continue;
    // Escaped once for all its operations, and cut again in their labels
    const pathText = messageText(pathStr);

    // Path-item-level parameters apply to every operation (the generator
    // merges them the same way) — lint must see them too.
    const pathLevelParameters = ownProperty(pathItem, 'parameters');

    const fixed = listOperations(pathItem, { layout: fixedMethods }).operations;
    const additional = additionalOperations(ownProperty(pathItem, 'additionalOperations'));
    operations += fixed.length + additional.length;
    // Past the limit, additional operations an earlier path has too are only counted
    const linted = reads.left < 0 && seen.has(additional) ? fixed : [...fixed, ...additional];
    seen.add(additional);

    for (const { method, operation } of linted) {
      const wire = wireMethod(method);
      // Bounded and escaped, as every finding quotes the document's text
      const label = operationLabel(method, pathText);

      // Read first, as what was found means nothing once the limit is reached
      if (seen.has(operation)) reads.left -= REPEATED_OPERATION_READS + LETTER_READS * method.length;
      else if (reads.left >= 0) reads.left += READS_PER_OPERATION;
      seen.add(operation);
      const parameters = summarizeParameters(operation, pathLevelParameters);
      const responses = readResponses(operation.responses);
      const body = operation.requestBody;
      const bodyContent = body && !isReferenceObject(body) ? body.content : undefined;
      const bodyShape = shapeOf(bodyContent);
      const { depth, widestObject } = largerShape(responses.shape, bodyShape);
      const isRead = reads.left >= 0;
      if (isRead) read++;
      else firstUnread ||= label;

      // operationId presence + duplicates
      const operationId = typeof operation.operationId === 'string' ? operation.operationId : '';
      if (!operationId) {
        findings.push({
          severity: 'warning',
          code: 'missing-operation-id',
          message: 'Operation has no operationId; the tool name will be generated from the method and path.',
          path: label,
          hint: 'Add a short, action-oriented operationId (it becomes the tool name).',
        });
      } else {
        if (operationId.length <= LONGEST_KEY) {
          const existing = operationIds.get(operationId) ?? [];
          existing.push(label);
          operationIds.set(operationId, existing);
        }
        if (operationId.length > 64) {
          findings.push({
            severity: 'info',
            code: 'long-operation-id',
            message: `operationId '${messageText(operationId, 40)}' exceeds 64 characters and will be truncated with a hash suffix.`,
            path: label,
            hint: 'Shorten the operationId below 64 characters to keep tool names readable.',
          });
        }
      }

      // description quality
      const prose = proseOf(operation);
      if (prose === '') {
        findings.push({
          severity: 'warning',
          code: 'missing-description',
          message: 'Operation has neither summary nor description; the model only sees the method and path.',
          path: label,
          hint: 'Describe WHEN to use this operation and what it returns (or patch it in with an overlay).',
        });
      } else if (prose !== undefined && prose.length < 20) {
        findings.push({
          severity: 'info',
          code: 'vague-description',
          message: `Operation description is only ${prose.length} characters — likely too vague for reliable tool selection.`,
          path: label,
          hint: 'Expand the description with the use case and key parameters.',
        });
      }

      // parameter descriptions
      if (isRead && parameters.undescribed) {
        findings.push({
          severity: 'info',
          code: 'missing-parameter-description',
          message: `Parameter(s) without description: ${parameters.undescribed}.`,
          path: label,
          hint: 'Describe each parameter — models mis-fill undocumented arguments.',
        });
      }

      // success response presence + list-endpoint pagination
      if (!responses.describesSuccess) {
        findings.push({
          severity: 'warning',
          code: 'missing-success-response',
          message: 'Operation declares no 2xx or default response; no output schema can be generated.',
          path: label,
          hint: 'Add the success response with its schema.',
        });
      }

      if (!isRead) continue;

      // GET and QUERY are the safe reads
      if ((method === 'get' || method === 'query') && responses.isList) {
        if (!parameters.paginated) {
          findings.push({
            severity: 'warning',
            code: 'unpaginated-list',
            message: `${wire} returns an array but declares no pagination parameter — responses can blow past client result limits (Claude Code caps tool results at 25K tokens).`,
            path: label,
            hint: 'Add limit/cursor/page parameters, or shape responses at the server.',
          });
        }
      }

      // schema size (request + response)
      if (depth > DEEP_SCHEMA_THRESHOLD) {
        findings.push({
          severity: 'warning',
          code: 'deep-schema',
          message: `Schema nesting reaches depth ${depth} (threshold ${DEEP_SCHEMA_THRESHOLD}) — deep schemas cost tokens and reduce accuracy.`,
          path: label,
          hint: 'Flatten the schema, or bound generation with maxSchemaDepth.',
        });
      }
      if (widestObject > WIDE_SCHEMA_THRESHOLD) {
        findings.push({
          severity: 'info',
          code: 'wide-schema',
          message: `An object schema declares ${widestObject} properties (threshold ${WIDE_SCHEMA_THRESHOLD}).`,
          path: label,
          hint: 'Split the payload, or bound generation with maxProperties.',
        });
      }

      // request-body examples
      if (bodyContent && !bodyShape.hasExample) {
        findings.push({
          severity: 'info',
          code: 'missing-request-example',
          message: 'Request body has no example — examples measurably improve complex-parameter accuracy.',
          path: label,
          hint: 'Add a media-type example (and enable includeExamples), or patch one in with an overlay.',
        });
      }
    }
  }

  if (read < operations) {
    findings.push({
      severity: 'warning',
      code: 'unread-schemas',
      message:
        `The parameters and schemas of ${operations - read} of ${operations} operations were not checked, ` +
        `as reading them all could take minutes. The first is ${firstUnread} (paths are read in alphabetical order).`,
      path: '',
      hint: 'Make large schemas and parameter lists smaller, above all those many operations use, or lint the document in parts.',
    });
  }

  for (const [operationId, labels] of operationIds) {
    if (labels.length > 1) {
      findings.push({
        severity: 'error',
        code: 'duplicate-operation-id',
        message: `operationId '${messageText(operationId)}' is used by ${labels.length} operations: ${listNames(labels)}.`,
        path: labels[0],
        hint: 'Make operationIds unique — duplicates force hash-suffixed tool names.',
      });
    }
  }

  return lintResult(findings);
}

/** The finding for a Swagger 2.0 document whose conversion was abandoned: nothing of it could be linted. */
function conversionTooLarge(): LintFinding {
  return {
    severity: 'error',
    code: 'swagger-conversion-too-large',
    message:
      `The Swagger 2.0 document cannot be converted to OpenAPI 3.0: it needs more than ${MAX_CONVERSION_ENTRIES} media ` +
      'type, encoding, header and form property entries (MAX_CONVERSION_ENTRIES), as its `consumes`, `produces` and ' +
      'path-level parameters apply to every operation, and an object counts in every place that shares it. ' +
      'No operation was linted, and no tool can be generated from it.',
    path: '',
    hint: 'Shorten the root `consumes`/`produces` lists (or give the operations their own), or convert the document to OpenAPI 3 first.',
  };
}

/** Sorts the findings (errors first, then warnings, then infos; by path, then code) and counts them. */
function lintResult(findings: LintFinding[]): LintResult {
  const rank: Record<LintSeverity, number> = { error: 0, warning: 1, info: 2 };
  findings.sort(
    (a, b) => rank[a.severity] - rank[b.severity] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || (a.code < b.code ? -1 : 1),
  );

  return {
    findings,
    counts: {
      error: findings.filter((f) => f.severity === 'error').length,
      warning: findings.filter((f) => f.severity === 'warning').length,
      info: findings.filter((f) => f.severity === 'info').length,
    },
  };
}
