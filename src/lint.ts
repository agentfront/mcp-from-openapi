import type { ParameterObject } from './types';
import { isReferenceObject } from './types';
import { analyzeParameters, textOf } from './parameter-resolver';
import { isSuccessStatus, readStatusKey } from './response-builder';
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
  withTextName,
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
function isDate(schema: unknown): boolean {
  return composedSchemas([schema]).some(({ format }) => format === 'date' || format === 'date-time');
}

/**
 * The names, as the document writes them, of the query parameters that page a
 * list. A `start_at` that is a date is a filter, not the index `startAt` is.
 * Shared with the response hints. Internal.
 */
export function paginationParameters(queryParameters: Array<{ name: string; schema: unknown }>): string[] {
  const known = queryParameters
    .map(({ name, schema }) => ({ name, simplified: simplifiedName(name), schema }))
    .filter(({ simplified }) => PAGING_NAMES.has(simplified) || PAIRED_PAGING_NAMES.has(simplified))
    .filter(({ simplified, schema }) => simplified !== 'startat' || !isDate(schema));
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
}

/**
 * The child schemas the lint walks visit, in order: property VALUES (a
 * property merely NAMED 'example' is not one), single or tuple schemas, and
 * composition members. Holes are skipped, as with `forEach`.
 */
function schemaChildren(record: Record<string, unknown>): unknown[] {
  const children: unknown[] = [];
  const properties = record['properties'];
  if (properties && typeof properties === 'object') {
    for (const child of Object.values(properties)) children.push(child);
  }
  for (const key of ['items', 'additionalProperties', 'not', 'contentSchema']) {
    const value = record[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) children.push(value);
    if (Array.isArray(value)) value.forEach((item) => children.push(item));
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const value = record[key];
    if (Array.isArray(value)) value.forEach((member) => children.push(member));
  }
  return children;
}

/** A schema being measured: its own counts, then each child's merged in as it finishes. */
interface MeasureFrame {
  node: object;
  children: unknown[];
  next: number;
  childDepth: number;
  widestObject: number;
}

/**
 * Measure a schema's nesting depth and widest object — cycle-safe AND
 * shared-node-correct: dereferenced documents reuse ONE object per component,
 * so repeat visits return the memoized shape instead of zeros (only a true
 * cycle — an in-progress ancestor — measures as empty). Walks with an explicit
 * stack, depth-first, so a schema of any depth can be measured (issue #50).
 */
function measureSchema(root: unknown): SchemaShape {
  const seen = new Map<unknown, SchemaShape | null>();
  const frames: MeasureFrame[] = [];
  // A node's shape when known right away, else `undefined` with a frame pushed
  const enter = (node: unknown): SchemaShape | undefined => {
    if (node === null || typeof node !== 'object') {
      return { depth: 0, widestObject: 0 };
    }
    if (seen.has(node)) {
      // null marks an in-progress ancestor (a real cycle); a value is a memo hit
      return seen.get(node) ?? { depth: 0, widestObject: 0 };
    }
    seen.set(node, null);
    const record = node as Record<string, unknown>;
    const properties = record['properties'];
    frames.push({
      node,
      children: schemaChildren(record),
      next: 0,
      childDepth: 0,
      widestObject: properties && typeof properties === 'object' ? Object.keys(properties).length : 0,
    });
    return undefined;
  };

  let shape = enter(root);
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (shape) {
      // The child before `next` is measured
      frame.childDepth = Math.max(frame.childDepth, shape.depth);
      frame.widestObject = Math.max(frame.widestObject, shape.widestObject);
    }
    if (frame.next < frame.children.length) {
      shape = enter(frame.children[frame.next++]);
      continue;
    }
    frames.pop();
    shape = { depth: frame.childDepth + 1, widestObject: frame.widestObject };
    seen.set(frame.node, shape);
  }
  return shape!;
}

type SchemaRecord = Record<string, unknown>;

/** How many schemas and properties may still be read. Below 0 reading ends, and what was found means nothing. Internal. */
export interface Reads {
  left: number;
}

export const UNLIMITED: Reads = { left: Infinity };

/** `schemas` and the members of their `allOf`, `anyOf` and `oneOf`, at any depth: all that describes one value */
function composedSchemas(schemas: unknown[], reads = UNLIMITED): SchemaRecord[] {
  const composed = new Set<SchemaRecord>();
  const pending = [...schemas];
  while (pending.length > 0 && reads.left >= 0) {
    const schema = pending.pop();
    reads.left--;
    if (!isSpecObject(schema) || composed.has(schema)) continue;
    composed.add(schema);
    // A list of types is read too, and can be endless
    if (Array.isArray(schema['type'])) reads.left -= schema['type'].length;
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      const members = schema[key];
      if (Array.isArray(members)) members.forEach((member) => pending.push(member));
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
export function returnsList(response: unknown, reads = UNLIMITED): boolean {
  const schemas = composedSchemas([response], reads);
  if (isUnboundedArray(schemas)) return true;

  // By name, as several members of a composition can describe one property
  const properties = new Map<string, unknown[]>();
  for (const { properties: described } of schemas) {
    if (!isSpecObject(described)) continue;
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

/** Does a schema tree carry an `example`/`examples` keyword anywhere? Cycle-safe, any depth. */
export function schemaHasExample(root: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (record['example'] !== undefined || record['examples'] !== undefined) return true;
    // Reversed, so children are searched in order
    const children = schemaChildren(record);
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return false;
}

/** Does any media type in the map carry an example (media- or schema-level)? */
function hasAnyExample(content: Record<string, unknown> | undefined): boolean {
  /* c8 ignore next -- defensive: the only caller guards with `bodyContent &&` */
  if (!content) return false;
  return Object.values(content).some((media) => {
    if (!media || typeof media !== 'object') return false;
    const record = media as Record<string, unknown>;
    if (record['example'] !== undefined || record['examples'] !== undefined) return true;
    return schemaHasExample(record['schema']);
  });
}

/** What lint reads from the parameters that apply to an operation, for the path item list it was merged with */
interface ParameterSummary {
  /** The path item's `parameters` value */
  pathLevel: unknown;
  /** The names of the parameters without a description */
  undescribed: string[];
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

/**
 * The Parameter Objects of a `parameters` value. A document being linted may
 * be imperfect, so anything that is not an array of objects is skipped, as is
 * each entry that is not an object, is a Reference Object or has no name. A
 * number or boolean name is read as its text, as generation reads it.
 */
function readParameters(value: unknown): ParameterObject[] {
  return Array.isArray(value)
    ? value
        .filter((param): param is ParameterObject => isSpecObject(param) && !isReferenceObject(param))
        .filter((param) => readParameterName(param.name).kind !== 'invalid')
        .map((param) => withTextName(param) as ParameterObject)
    : [];
}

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
 */
export function lintDocument(document: object): LintResult {
  if (isSwagger2(document)) {
    const upgraded = upgradeSwagger2(document);
    if (upgraded.tooLarge) return lintResult([conversionTooLarge()]);
    return lintDocument(upgraded.document);
  }
  const findings: LintFinding[] = [];
  const operationIds = new Map<string, string[]>();
  // What paths sharing a path item (a `$ref`) share is measured once: its operations' parameters, and schemas
  const oncePerSchema = <T>(read: (schema: unknown) => T): ((schema: unknown) => T) => {
    const known = new WeakMap<object, T>();
    return (schema) => {
      if (schema === null || typeof schema !== 'object') return read(schema);
      const result = known.get(schema) ?? read(schema);
      known.set(schema, result);
      return result;
    };
  };
  const measure = oncePerSchema(measureSchema);
  const isList = oncePerSchema(returnsList);
  const parameterSummaries = new WeakMap<object, ParameterSummary>();
  const summarizeParameters = (operation: object, pathLevel: unknown): ParameterSummary => {
    const known = parameterSummaries.get(operation);
    if (known !== undefined && known.pathLevel === pathLevel) return known;
    // The parameters that apply, merged exactly as generation merges them (an operation parameter
    // overrides the path-level one with the same name and location)
    const parameters = readParameters(
      analyzeParameters(readParameters(pathLevel), readParameters(ownProperty(operation, 'parameters'))).effective.map(
        (slot) => slot.parameter,
      ),
    );
    const summary: ParameterSummary = {
      pathLevel,
      undescribed: parameters.filter((param) => !param.description).map((param) => param.name),
      paginated:
        paginationParameters(
          parameters.filter((param) => param.in === 'query').map(({ name, schema }) => ({ name, schema })),
        ).length > 0,
    };
    parameterSummaries.set(operation, summary);
    return summary;
  };

  const layout = resolveOperationLayout(detectSpecVersion(document));
  const paths = ownProperty(document, 'paths');
  for (const [pathStr, pathItem] of Object.entries(isSpecObject(paths) ? paths : {}).sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    if (!isSpecObject(pathItem) || isReferenceObject(pathItem)) continue;

    // Path-item-level parameters apply to every operation (the generator
    // merges them the same way) — lint must see them too.
    const pathLevelParameters = ownProperty(pathItem, 'parameters');

    for (const { method, operation } of listOperations(pathItem, { layout }).operations) {
      const wire = wireMethod(method);
      // Bounded and escaped, as every finding quotes the document's text
      const label = operationLabel(method, pathStr);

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
        const existing = operationIds.get(operationId) ?? [];
        existing.push(label);
        operationIds.set(operationId, existing);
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
      const prose = `${textOf(operation.summary) ?? ''} ${textOf(operation.description) ?? ''}`.trim();
      if (prose.length === 0) {
        findings.push({
          severity: 'warning',
          code: 'missing-description',
          message: 'Operation has neither summary nor description; the model only sees the method and path.',
          path: label,
          hint: 'Describe WHEN to use this operation and what it returns (or patch it in with an overlay).',
        });
      } else if (prose.length < 20) {
        findings.push({
          severity: 'info',
          code: 'vague-description',
          message: `Operation description is only ${prose.length} characters — likely too vague for reliable tool selection.`,
          path: label,
          hint: 'Expand the description with the use case and key parameters.',
        });
      }

      // parameter descriptions
      const parameters = summarizeParameters(operation, pathLevelParameters);
      if (parameters.undescribed.length > 0) {
        findings.push({
          severity: 'info',
          code: 'missing-parameter-description',
          message: `Parameter(s) without description: ${listNames(parameters.undescribed)}.`,
          path: label,
          hint: 'Describe each parameter — models mis-fill undocumented arguments.',
        });
      }

      // success response presence + list-endpoint pagination
      const responses = (operation.responses ?? {}) as Record<string, unknown>;
      // Read as generation reads them: `2XX`, or a code from 200 to 299
      const successCodes = Object.keys(responses).filter((key) => isSuccessStatus(readStatusKey(key)));
      if (successCodes.length === 0 && !responses['default']) {
        findings.push({
          severity: 'warning',
          code: 'missing-success-response',
          message: 'Operation declares no 2xx or default response; no output schema can be generated.',
          path: label,
          hint: 'Add the success response with its schema.',
        });
      }

      let responseShape: SchemaShape = { depth: 0, widestObject: 0 };
      let listReturned = false;
      for (const code of [...successCodes, 'default']) {
        const response = responses[code];
        if (!response || typeof response !== 'object' || isReferenceObject(response)) continue;
        const content = (response as Record<string, unknown>)['content'] as Record<string, unknown> | undefined;
        if (!content) continue;
        for (const media of Object.values(content)) {
          const schema = media && typeof media === 'object' ? (media as Record<string, unknown>)['schema'] : undefined;
          const shape = measure(schema);
          responseShape = {
            depth: Math.max(responseShape.depth, shape.depth),
            widestObject: Math.max(responseShape.widestObject, shape.widestObject),
          };
          // Beside a described success, `default` is the errors
          if (code !== 'default' || successCodes.length === 0) listReturned ||= isList(schema);
        }
      }

      // GET and QUERY are the safe reads
      if ((method === 'get' || method === 'query') && listReturned) {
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
      const body = operation.requestBody;
      const bodyContent =
        body && !isReferenceObject(body) ? (body.content as Record<string, unknown> | undefined) : undefined;
      let requestShape: SchemaShape = { depth: 0, widestObject: 0 };
      for (const media of Object.values(bodyContent ?? {})) {
        const schema = media && typeof media === 'object' ? (media as Record<string, unknown>)['schema'] : undefined;
        const shape = measure(schema);
        requestShape = {
          depth: Math.max(requestShape.depth, shape.depth),
          widestObject: Math.max(requestShape.widestObject, shape.widestObject),
        };
      }

      const maxDepth = Math.max(requestShape.depth, responseShape.depth);
      if (maxDepth > DEEP_SCHEMA_THRESHOLD) {
        findings.push({
          severity: 'warning',
          code: 'deep-schema',
          message: `Schema nesting reaches depth ${maxDepth} (threshold ${DEEP_SCHEMA_THRESHOLD}) — deep schemas cost tokens and reduce accuracy.`,
          path: label,
          hint: 'Flatten the schema, or bound generation with maxSchemaDepth.',
        });
      }
      const maxWidth = Math.max(requestShape.widestObject, responseShape.widestObject);
      if (maxWidth > WIDE_SCHEMA_THRESHOLD) {
        findings.push({
          severity: 'info',
          code: 'wide-schema',
          message: `An object schema declares ${maxWidth} properties (threshold ${WIDE_SCHEMA_THRESHOLD}).`,
          path: label,
          hint: 'Split the payload, or bound generation with maxProperties.',
        });
      }

      // request-body examples
      if (bodyContent && !hasAnyExample(bodyContent)) {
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
      'path-level parameters apply to every operation. No operation was linted, and no tool can be generated from it.',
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
