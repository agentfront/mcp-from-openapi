import type { JSONSchema } from 'zod/v4/core';
import { SchemaError } from './errors';
import { chargeBudget, copyJsonValue, mapSlots, measure, type CopyBudget } from './json-copy';
import { jsonLength } from './json-length';
import { MarkedValues, recordLostExamples } from './marked-values';
import { isExtensionKey, referenceAt } from './reference-sites';
import { setOwnProperty } from 'openapi-spec';
import { appliedSubschemas, DEFINITION_KEYWORDS, keepAccepting } from './types';

/** JSON Schema type from Zod v4 */
type JsonSchema = JSONSchema.JSONSchema;

/** Options for {@link SchemaBuilder.truncateDepth} */
export interface TruncateDepthOptions {
  /**
   * Maximum number of nodes in the truncated tree — every JSON value in it:
   * schema objects, each of their keywords' values, and everything inside
   * those (`default`, `examples`, `enum`, `required`, `x-*`, ...), a hole in
   * an array counting as the `null` it serializes as; a `SchemaError` is
   * thrown as soon as it would contain more. It allows 400 characters of text
   * for each node too, and 10 million in any case. 1,000,000 when omitted,
   * `Infinity` for no limit.
   */
  maxNodes?: number;
}

/**
 * Default `GenerateOptions.maxSchemaNodes`. Every tool of the full GitHub REST
 * description fits 22,232 nodes at the default depth, and every tool of
 * Discord's 19,225, so they keep their full depth. A schema over it is cut
 * shallower (`SCHEMA_DEPTH_REDUCED`): Stripe's expandable fields and
 * Microsoft Graph's navigation properties made tools of up to 3 MB and 20 MB
 * at 100,000 nodes, 0.9 MB and 5 MB at this budget.
 */
export const DEFAULT_MAX_SCHEMA_NODES = 25_000;

/** The `maxTotalSchemaNodes` of a generator loaded with `secureDefaults: true`, and the least of any other */
export const SECURE_MAX_TOTAL_SCHEMA_NODES = 10_000_000;

/**
 * Guard a depth bound: NaN/Infinity would disable truncation (`depth >= NaN`
 * is always false) and hang on circular graphs; fractional depths floor.
 * Non-finite input falls back to the documented default.
 */
function normalizeDepthBound(maxDepth: number): number {
  return Number.isFinite(maxDepth) ? Math.max(0, Math.floor(maxDepth)) : 10;
}

/**
 * The effective schema limits of a generation run: the depth `truncateDepth`
 * cuts at (clamped to at least 1 so the root keeps its properties) and the
 * node budget (`Infinity` disables it; absent or NaN uses the default).
 * Conversion and truncation must use the same depth, so both read it here.
 */
export function resolveSchemaLimits(options: { maxSchemaDepth?: number; maxSchemaNodes?: number }): {
  maxDepth: number;
  maxNodes: number;
} {
  const nodes = options.maxSchemaNodes;
  return {
    maxDepth: normalizeDepthBound(Math.max(1, options.maxSchemaDepth ?? 10)),
    maxNodes:
      typeof nodes !== 'number' || Number.isNaN(nodes)
        ? DEFAULT_MAX_SCHEMA_NODES
        : nodes === Infinity
          ? Infinity
          : Math.max(1, Math.floor(nodes)),
  };
}

/** `value` when it is a positive number, else `fallback` */
export function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && value > 0 ? value : fallback;
}

/** Whether `error` is a node-budget failure (`maxSchemaNodes`), which a smaller depth may avoid */
export function isNodeBudgetError(error: unknown): error is SchemaError {
  return error instanceof SchemaError && typeof error.context?.['maxNodes'] === 'number';
}

/** How a message says that a schema is past `maxNodes`, by nodes or by the text they hold, and why one can be. Internal */
export function budgetProblem(error: SchemaError, maxNodes: number): { is: string; because: string } {
  const maxText = error.context?.['maxText'];
  return maxText === undefined
    ? {
        is: `exceeds the node budget of ${maxNodes} (maxSchemaNodes)`,
        because: 'shared or recursive $refs expand into more schema nodes than allowed. Raise maxSchemaNodes.',
      }
    : {
        is: `has more than ${maxText} characters of text, the most a node budget of ${maxNodes} (maxSchemaNodes) allows,`,
        because: 'many of its schemas share a long text, and each holds it. Shorten the text or raise maxSchemaNodes.',
      };
}

/**
 * `build(maxDepth)`; when that exceeds the node budget, `build` at the deepest
 * smaller depth that fits, found by bisection: a schema cut shallower never
 * needs more nodes (conversion visits fewer, truncation keeps a subset), with
 * the budget error of `maxDepth` as `error`. When no depth from 1 fits,
 * `exhausted` throws with that error; any other error is thrown as it is.
 */
export function fitSchemaDepth<T>(
  maxDepth: number,
  build: (depth: number) => T,
  exhausted: (error: SchemaError) => never,
): { value: T; depth: number; error?: SchemaError } {
  try {
    return { value: build(maxDepth), depth: maxDepth };
  } catch (error: unknown) {
    if (!isNodeBudgetError(error)) throw error;
    let fitted: { value: T; depth: number; error: SchemaError } | undefined;
    let low = 1;
    let high = maxDepth - 1;
    while (low <= high) {
      const depth = Math.floor((low + high) / 2);
      try {
        fitted = { value: build(depth), depth, error };
        low = depth + 1;
      } catch (retryError: unknown) {
        if (!isNodeBudgetError(retryError)) throw retryError;
        high = depth - 1;
      }
    }
    return fitted ?? exhausted(error);
  }
}

/**
 * `step(schema)`; when that exceeds the node budget, `step` of the schema
 * `lighter` gives in its place. Without one, the error is thrown.
 */
export function stepWithinBudget<T>(
  schema: JsonSchema,
  step: (schema: JsonSchema) => T,
  lighter: () => JsonSchema | undefined,
): T {
  try {
    return step(schema);
  } catch (error: unknown) {
    const instead = isNodeBudgetError(error) ? lighter() : undefined;
    if (instead === undefined) throw error;
    return step(instead);
  }
}

/** An object or array (a JSON container) */
function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

/** Whether a node of the value graph `root` satisfies `test`; each object is looked at once, with its own stack */
function holdsNode(root: unknown, test: (node: Record<string, unknown>) => boolean): boolean {
  const pending = [root];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isObject(node) || seen.has(node)) continue;
    seen.add(node);
    if (test(node as Record<string, unknown>)) return true;
    for (const value of Object.values(node)) pending.push(value);
  }
  return false;
}

/** Keywords that refuse what a removed `properties` or `prefixItems` allowed, when `false` */
const CLOSING_KEYWORDS = ['additionalProperties', 'unevaluatedProperties', 'items', 'unevaluatedItems'] as const;

/** Ends the description of a schema cut at the depth limit. Internal: `score()` reads it as no description. */
export const TRUNCATION_NOTE = '[Truncated: nested schema exceeds maxSchemaDepth]';

/** Keywords whose subschema a value must not match (`not`) or only selects a branch (`if`) */
const NEGATED_OR_CONDITIONAL_KEYWORDS: ReadonlySet<string> = new Set(['not', 'if']);

/**
 * The characters of text a schema may hold for each node it may have: a long description that a thousand properties share
 * is a thousand nodes, and is written a thousand times. Microsoft Graph's tools have about 124.
 */
const TEXT_PER_NODE = 400;

/** The text a schema may hold whatever its node budget: a small one says how many values it has, not how long they are */
const MIN_SCHEMA_TEXT = DEFAULT_MAX_SCHEMA_NODES * TEXT_PER_NODE;

/** The characters a schema may have as JSON for `SchemaBuilder.clone` to write it, which takes about half a second */
const MAX_CLONE_LENGTH = 50_000_000;

/** The node budget of a function called on its own, without `maxNodes`: about a second of work */
const DEFAULT_MAX_NODES = 1_000_000;

/** A node budget that counts the text of the schema being made too: names, and values that are texts */
export interface SchemaBudget extends CopyBudget {
  readonly maxText: number;
  text: number;
  /** Throw: the schema holds more than `maxText` characters */
  readonly tooLong: () => never;
}

/** The budget for making one schema of at most `limit` nodes (`Infinity`: no limit), with the messages past its limits */
export function schemaBudget(
  limit: number | undefined,
  message: { nodes: (maxNodes: number) => string; text: string },
): SchemaBudget {
  const given = typeof limit !== 'number' || Number.isNaN(limit) ? DEFAULT_MAX_NODES : limit;
  const maxNodes = Math.max(1, Math.floor(given));
  const maxText = Math.max(MIN_SCHEMA_TEXT, maxNodes * TEXT_PER_NODE);
  return {
    maxNodes,
    nodes: 0,
    maxText,
    text: 0,
    exceeded: () => {
      throw new SchemaError(message.nodes(maxNodes), { maxNodes });
    },
    tooLong: () => {
      throw new SchemaError(
        `${message.text} gives it more than ${maxText} characters of text, the most a node budget of ${maxNodes} ` +
          `(maxSchemaNodes) allows: many of its schemas share a long text, and each holds it. Shorten the text, lower ` +
          `maxSchemaDepth or raise maxSchemaNodes.`,
        { maxNodes, maxText },
      );
    },
  };
}

/** Charge `length` characters against `budget` */
export function chargeText(budget: SchemaBudget, length: number): void {
  if ((budget.text += length) > budget.maxText) budget.tooLong();
}

/** Charge the text of a copied keyword value against `budget`: its nodes are charged, so it is no longer than those allow */
export function chargeTextOf(budget: SchemaBudget, value: unknown): void {
  if (typeof value === 'string') chargeText(budget, value.length);
  else if (isObject(value)) chargeText(budget, measure([value]).text);
}

/** The budget of one `SchemaBuilder.truncateDepth`. Internal: with `truncateWithin`, its caller knows what a cut copied */
export function truncationBudget(limit: number | undefined): SchemaBudget {
  return schemaBudget(limit, {
    nodes: (maxNodes) =>
      `Schema exceeds the node budget of ${maxNodes} (maxSchemaNodes) after depth truncation: shared or ` +
      `recursive $refs expand into more schema nodes than allowed. Lower maxSchemaDepth or raise maxSchemaNodes.`,
    text: 'Depth truncation of a schema',
  });
}

/** `step()`; a schema nested too deeply for it is a `SchemaError` with `message`, not one about the call stack. Internal */
export function withinCallStack<T>(message: string, step: () => T): T {
  try {
    return step();
  } catch (error: unknown) {
    if (!(error instanceof RangeError) || !/call stack/i.test(error.message)) throw error;
    throw new SchemaError(`${message} (maximum call stack size exceeded).`);
  }
}

/** `SchemaBuilder.truncateDepth` within `budget`. Internal */
export function truncateWithin(schema: JsonSchema, maxDepth: number, budget: SchemaBudget): JsonSchema {
  const known: TruncationNotes = { loosened: new WeakSet(), held: new WeakMap() };
  return SchemaBuilder['truncateDepthRecursive'](schema, 0, normalizeDepthBound(maxDepth), budget, known);
}

/** What one truncation remembers */
interface TruncationNotes {
  /** The copies that accept more than their node: a cut removed a constraint, or they hold such a copy (`keepAccepting`) */
  loosened: WeakSet<object>;
  /** What the values a cut can remove hold */
  held: WeakMap<object, { nothing: boolean; listsOnly: boolean }>;
}

/** Whether `value` is a schema with keywords, or a map of schemas */
function isSchemaNode(value: unknown): value is object {
  return isObject(value) && !Array.isArray(value);
}

/** A copy of a schema below which nothing is copied. A boolean schema is no object */
function rootCopy(schema: JsonSchema): JsonSchema {
  return isSchemaNode(schema) ? { ...schema } : schema;
}

/**
 * The members of a `key` list, each with a `key` list of its own replaced by those of that list, `levels` deep: below
 * that a list is taken as it is. The members to flatten on their own are added to `pending`.
 */
function flattenList(
  members: unknown[],
  key: string,
  levels: number,
  pending: { node: unknown; levels: number }[],
): unknown[] {
  const flat: unknown[] = [];
  const open = members.map((node) => ({ node, levels })).reverse();
  for (let next = open.pop(); next; next = open.pop()) {
    const { node, levels: below } = next;
    const nested = isSchemaNode(node) ? (node as Record<string, unknown>)[key] : undefined;
    if (Array.isArray(nested) && !(below < 0)) {
      for (let index = nested.length - 1; index >= 0; index--) open.push({ node: nested[index], levels: below - 1 });
    } else {
      flat.push(node);
      if (!(below <= 0)) pending.push(next);
    }
  }
  return flat;
}

/** `keepAccepting` for every one of `schemas` above one of `loosened`, which accept more than they did */
function keepAcceptingAbove(loosened: JsonSchema[], schemas: Iterable<JsonSchema>): void {
  if (loosened.length === 0) return;
  const holders = new Map<unknown, JsonSchema[]>();
  for (const schema of schemas) {
    for (const subschema of appliedSubschemas(schema)) {
      const known = holders.get(subschema);
      if (known) known.push(schema);
      else holders.set(subschema, [schema]);
    }
  }
  const above = new Set<unknown>(loosened);
  // A set goes on to what is added to it meanwhile
  for (const schema of above) for (const holder of holders.get(schema) ?? []) above.add(holder);
  for (const schema of above) keepAccepting(schema as Record<string, unknown>, (value) => above.has(value));
}

/**
 * Helper class for building and manipulating JSON schemas
 */
export class SchemaBuilder {
  /**
   * Merge multiple schemas into one
   */
  static merge(schemas: JsonSchema[]): JsonSchema {
    if (schemas.length === 0) {
      return { type: 'object' };
    }

    if (schemas.length === 1) {
      return rootCopy(schemas[0]);
    }

    const properties: Record<string, JsonSchema> = {};
    const allRequired = new Set<string>();

    // A schema or a keyword of another type than JSON Schema gives it has nothing to merge
    for (const schema of schemas.filter(isObject) as JsonSchema[]) {
      if (isObject(schema.properties)) {
        for (const [name, property] of Object.entries(schema.properties)) {
          setOwnProperty(properties, name, property);
        }
      }

      if (Array.isArray(schema.required)) {
        schema.required.forEach((field) => allRequired.add(field));
      }
    }

    return { type: 'object', properties, required: Array.from(allRequired) };
  }

  /**
   * Create a union schema (oneOf)
   */
  static union(schemas: JsonSchema[]): JsonSchema {
    if (schemas.length === 0) {
      return {};
    }

    if (schemas.length === 1) {
      return rootCopy(schemas[0]);
    }

    return {
      oneOf: schemas,
    };
  }

  /**
   * Deep clone a schema, as JSON. A `SchemaError` for one that has more than
   * 50 million characters as JSON, where each part counts as often as it is
   * there, that contains itself, or that is nested too deeply for JSON
   */
  static clone(schema: JsonSchema): JsonSchema {
    return withinCallStack('The schema is nested too deeply to copy', () => {
      let length: number;
      try {
        length = jsonLength(schema, (text) => text.length + 2);
      } catch (error: unknown) {
        throw new SchemaError(`The schema cannot be copied: ${(error as Error).message}.`);
      }
      if (length > MAX_CLONE_LENGTH) {
        throw new SchemaError(
          `The schema cannot be copied: it has more than ${MAX_CLONE_LENGTH} characters as JSON, as the schemas that ` +
            `several others share are written for each of them.`,
          { maxLength: MAX_CLONE_LENGTH },
        );
      }
      return JSON.parse(JSON.stringify(schema));
    });
  }

  /**
   * Remove $ref from schema (assumes already dereferenced)
   */
  static removeRefs(schema: JsonSchema): JsonSchema {
    const cloned = this.clone(schema);
    const pending: unknown[] = [cloned];
    for (let next = pending.pop(); next; next = pending.pop()) {
      const node = next as Record<string, unknown>;
      if (node['$ref']) delete node['$ref'];
      for (const value of Object.values(node)) if (isObject(value)) pending.push(value);
    }
    return cloned;
  }

  /**
   * Add description to schema
   */
  static withDescription(schema: JsonSchema, description: string): JsonSchema {
    return {
      ...schema,
      description,
    };
  }

  /**
   * Add example to schema
   */
  static withExample(schema: JsonSchema, example: any): JsonSchema {
    const existingExamples = Array.isArray(schema.examples) ? schema.examples : [];
    return {
      ...schema,
      examples: [...existingExamples, example],
    };
  }

  /**
   * Add default value to schema
   */
  static withDefault(schema: JsonSchema, defaultValue: any): JsonSchema {
    return {
      ...schema,
      default: defaultValue,
    };
  }

  /**
   * Add format to schema
   */
  static withFormat(schema: JsonSchema, format: string): JsonSchema {
    return {
      ...schema,
      format,
    };
  }

  /**
   * Add pattern to schema
   */
  static withPattern(schema: JsonSchema, pattern: string): JsonSchema {
    return {
      ...schema,
      pattern,
    };
  }

  /**
   * Add enum to schema
   */
  static withEnum(schema: JsonSchema, values: any[]): JsonSchema {
    return {
      ...schema,
      enum: values,
    };
  }

  /**
   * Add minimum/maximum constraints
   */
  static withRange(schema: JsonSchema, min?: number, max?: number, options: { exclusive?: boolean } = {}): JsonSchema {
    const result = { ...schema };

    if (min !== undefined) {
      if (options.exclusive) {
        result.exclusiveMinimum = min;
      } else {
        result.minimum = min;
      }
    }

    if (max !== undefined) {
      if (options.exclusive) {
        result.exclusiveMaximum = max;
      } else {
        result.maximum = max;
      }
    }

    return result;
  }

  /**
   * Add minLength/maxLength constraints
   */
  static withLength(schema: JsonSchema, minLength?: number, maxLength?: number): JsonSchema {
    const result = { ...schema };

    if (minLength !== undefined) {
      result.minLength = minLength;
    }

    if (maxLength !== undefined) {
      result.maxLength = maxLength;
    }

    return result;
  }

  /**
   * Create object schema
   */
  static object(properties: Record<string, JsonSchema>, required?: string[]): JsonSchema {
    return {
      type: 'object',
      properties,
      ...(required && required.length > 0 && { required }),
      additionalProperties: false,
    };
  }

  /**
   * Create array schema
   */
  static array(
    items: JsonSchema,
    constraints?: {
      minItems?: number;
      maxItems?: number;
      uniqueItems?: boolean;
    },
  ): JsonSchema {
    return {
      type: 'array',
      items,
      ...constraints,
    };
  }

  /**
   * Create string schema
   */
  static string(constraints?: {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    format?: string;
    enum?: string[];
  }): JsonSchema {
    return {
      type: 'string',
      ...constraints,
    };
  }

  /**
   * Create number schema
   */
  static number(constraints?: {
    minimum?: number;
    maximum?: number;
    exclusiveMinimum?: number;
    exclusiveMaximum?: number;
    multipleOf?: number;
  }): JsonSchema {
    return {
      type: 'number',
      ...constraints,
    };
  }

  /**
   * Create integer schema
   */
  static integer(constraints?: {
    minimum?: number;
    maximum?: number;
    exclusiveMinimum?: number;
    exclusiveMaximum?: number;
    multipleOf?: number;
  }): JsonSchema {
    return {
      type: 'integer',
      ...constraints,
    };
  }

  /**
   * Create boolean schema
   */
  static boolean(): JsonSchema {
    return {
      type: 'boolean',
    };
  }

  /**
   * Create null schema
   */
  static null(): JsonSchema {
    return {
      type: 'null',
    };
  }

  /**
   * Flatten nested oneOf/anyOf/allOf schemas
   */
  static flatten(schema: JsonSchema, maxDepth = 10): JsonSchema {
    if (maxDepth <= 0) return schema;

    const cloned = this.clone(schema);
    // The schemas with lists still to flatten, and how many levels of each
    const pending: { node: unknown; levels: number }[] = [{ node: cloned, levels: maxDepth }];
    for (let next = pending.pop(); next; next = pending.pop()) {
      if (!isObject(next.node)) continue;
      const node = next.node as Record<string, unknown>;
      for (const key of ['oneOf', 'anyOf', 'allOf']) {
        if (Array.isArray(node[key])) node[key] = flattenList(node[key], key, next.levels - 1, pending);
      }
    }
    return cloned;
  }

  /**
   * Truncate a schema tree to a maximum nesting depth.
   *
   * The root sits at depth 0; descending into `properties` values, `items`,
   * `additionalProperties`, composition members (`allOf`/`anyOf`/`oneOf`), or
   * `not` increments the depth. Nodes at `maxDepth` keep their scalar keywords
   * (type, description, format, ...) but have their child schemas stripped and
   * a truncation note appended to the description.
   *
   * The result is a fresh tree: it shares no object with the input or with
   * itself, even when the input reuses one subschema — or one value, such as a
   * `default` that a `$ref` resolved — in several places. `options.maxNodes`
   * caps the size of that tree — a `SchemaError` is thrown as soon as it would
   * contain more nodes (1,000,000 when omitted) or text. A value nested more
   * than 1000 levels deep, or circular, cannot be a JSON value: it throws, or
   * (a cycle) loses the reference back. So does a schema whose first
   * `maxDepth` levels are too many for the call stack.
   */
  static truncateDepth(schema: JsonSchema, maxDepth: number, options: TruncateDepthOptions = {}): JsonSchema {
    const budget = truncationBudget(options.maxNodes);
    return withinCallStack(`The schema is nested too deeply to cut it at depth ${maxDepth}`, () =>
      truncateWithin(schema, maxDepth, budget),
    );
  }

  /** Keys whose value is a map of schemas (JSON Schema 2020-12) */
  private static readonly TRUNCATE_MAP_KEYS = [
    'properties',
    'patternProperties',
    '$defs',
    'definitions',
    'dependentSchemas',
    'dependencies',
  ] as const;

  /** Keys whose value is a single schema (or, for `items`, a tuple array) */
  private static readonly TRUNCATE_SCHEMA_KEYS = [
    'items',
    'additionalProperties',
    'not',
    'if',
    'then',
    'else',
    'propertyNames',
    'contains',
    'contentSchema',
    'unevaluatedProperties',
    'unevaluatedItems',
  ] as const;

  /** Keys whose value is an array of schemas */
  private static readonly TRUNCATE_LIST_KEYS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const;

  /** The keys that hold child schemas, by the shape of their value */
  private static readonly TRUNCATE_KEY_KINDS = new Map<string, 'map' | 'schema' | 'list'>([
    ...SchemaBuilder.TRUNCATE_MAP_KEYS.map((key) => [key, 'map'] as const),
    ...SchemaBuilder.TRUNCATE_SCHEMA_KEYS.map((key) => [key, 'schema'] as const),
    ...SchemaBuilder.TRUNCATE_LIST_KEYS.map((key) => [key, 'list'] as const),
  ]);

  // Copy-on-walk: never mutates the input and copies every node it keeps, so
  // shared subschemas come out as independent copies. Because the walk is
  // depth-bounded it terminates even on circular schema graphs (which
  // `clone()`'s JSON round-trip would reject), and its work is bounded by the
  // size of the tree it returns — which `budget.maxNodes` caps.
  private static truncateDepthRecursive(
    node: JsonSchema,
    depth: number,
    maxDepth: number,
    budget: SchemaBudget,
    known: TruncationNotes,
  ): JsonSchema {
    if (!node || typeof node !== 'object') {
      // A boolean schema (`properties: { a: true }`) is one value
      chargeBudget(budget);
      return node;
    }
    // A tuple-of-tuples `items` element is an array, not a schema: a value
    if (Array.isArray(node)) {
      const list = copyJsonValue(node, budget, { label: 'An array in place of a schema' });
      chargeTextOf(budget, list);
      return list as JsonSchema;
    }

    chargeBudget(budget);
    const copy = { ...node } as JsonSchema;
    const copyRecord = copy as Record<string, unknown>;
    const kinds = this.TRUNCATE_KEY_KINDS;

    // Whether a removed keyword allowed something a closing keyword would then refuse: not an empty map or list
    let opened = false;
    // Whether the cut removed `required`, which accepts more too
    let requiredRemoved = false;
    if (depth >= maxDepth) {
      let stripped = false;
      for (const key of Object.keys(copyRecord)) {
        const value = copyRecord[key];
        if (!kinds.has(key) || !isObject(value)) continue;
        // Listed once, however many schemas hold it
        let held = known.held.get(value);
        if (!held) {
          const members = Object.values(value);
          known.held.set(value, (held = { nothing: members.length === 0, listsOnly: members.every(Array.isArray) }));
        }
        // `dependencies` holds schemas, lists of property names, or both: only schemas are cut
        if (key === 'dependencies' && held.listsOnly) continue;
        delete copyRecord[key];
        stripped = true;
        opened ||= !DEFINITION_KEYWORDS.has(key) && (kinds.get(key) === 'schema' || !held.nothing);
      }
      if (stripped) {
        // `required` refers to stripped properties, and a closing keyword would refuse what they allowed
        requiredRemoved = copyRecord['required'] !== undefined;
        delete copyRecord['required'];
        if (opened) for (const key of CLOSING_KEYWORDS) if (copyRecord[key] === false) delete copyRecord[key];
        copy.description = copy.description ? `${copy.description} ${TRUNCATION_NOTE}` : TRUNCATION_NOTE;
      }
    }

    // Every keyword value counts: a schema with thousands of keywords, shared
    // by many parents, is copied once per occurrence like any other
    const childDepth = depth + 1;
    for (const key of Object.keys(copyRecord)) {
      const value = copyRecord[key];
      chargeText(budget, key.length);
      const extension = isExtensionKey(key);
      // A specification extension the document wrote as a `$ref` is given back
      // as written (src/reference-sites.ts); `toJsonSchema` already did so for
      // the schemas it converts, so this is for a dereferenced schema passed as is
      const ref = extension ? referenceAt(node, key, value) : undefined;
      if (ref !== undefined) {
        chargeBudget(budget, 2);
        copyRecord[key] = { $ref: ref };
        continue;
      }
      if (!isObject(value)) {
        chargeBudget(budget);
        chargeTextOf(budget, value);
        continue;
      }
      const kind = depth < maxDepth ? kinds.get(key) : undefined;
      if (kind === 'map' && !Array.isArray(value)) {
        chargeBudget(budget);
        const mapped: Record<string, JsonSchema> = {};
        const entries = Object.entries(value as Record<string, JsonSchema>);
        // One with more entries than fit has been listed: that work counts too
        if (budget.nodes + entries.length > budget.maxNodes) chargeBudget(budget, entries.length);
        for (const [name, sub] of entries) {
          chargeText(budget, name.length);
          setOwnProperty(mapped, name, this.truncateDepthRecursive(sub, childDepth, maxDepth, budget, known));
        }
        copyRecord[key] = mapped;
      } else if (kind === 'schema' && !Array.isArray(value)) {
        copyRecord[key] = this.truncateDepthRecursive(value as JsonSchema, childDepth, maxDepth, budget, known);
      } else if (kind === 'schema' || (kind === 'list' && Array.isArray(value))) {
        // A list of schemas — or `items` as a tuple array (pre-2020-12 style)
        copyRecord[key] = mapSlots(value as JsonSchema[], budget, (member) =>
          this.truncateDepthRecursive(member, childDepth, maxDepth, budget, known),
        );
      } else {
        // Any other object value (`default`, `examples`, `enum`, `x-*`, ...)
        // is copied too, so the tree shares nothing — and counted, as a `$ref`
        // resolved inside a value can expand like a schema can. Inside an
        // extension, each `$ref` the document wrote is given back as written
        copyRecord[key] = copyJsonValue(value, budget, {
          label: `The \`${key}\` value of a schema`,
          asWritten: extension,
        });
        chargeTextOf(budget, copyRecord[key]);
      }
    }
    const isLoosened = (value: unknown): boolean => known.loosened.has(value as object);
    if (opened || requiredRemoved || keepAccepting(copyRecord, isLoosened)) known.loosened.add(copy);
    return copy;
  }

  // Copy-on-walk over every structural keyword (same key groups as
  // truncateDepth): `visit` transforms each node top-down and must return a
  // new node when it changes anything. The subschema of a `kept` keyword (of
  // TRUNCATE_SCHEMA_KEYS) is left as it is. A node that is there several
  // times has one copy, in `copies` by the node: a dereferenced document
  // shares its schemas, and they can contain themselves.
  private static walkCopy(
    root: JsonSchema,
    visit: (node: JsonSchema) => JsonSchema,
    { kept = new Set(), copies = new Map() }: { kept?: ReadonlySet<string>; copies?: Map<unknown, JsonSchema> } = {},
  ): JsonSchema {
    // The schemas still to copy, each where its copy goes. The last one is next
    const places: { container: Record<string, unknown>; key: string }[] = [];
    const result: Record<string, unknown> = { root };
    places.push({ container: result, key: 'root' });
    for (let place = places.pop(); place; place = places.pop()) {
      const node = place.container[place.key];
      // Anything else is no schema and stays: a boolean, a list of names in `dependencies`
      if (!isSchemaNode(node)) continue;
      const known = copies.get(node);
      const copy = (known ?? visit({ ...node })) as Record<string, unknown>;
      setOwnProperty(place.container, place.key, copy);
      if (known) continue;
      copies.set(node, copy as JsonSchema);

      const below: typeof places = [];
      for (const [key, kind] of this.TRUNCATE_KEY_KINDS) {
        const value = copy[key];
        if (!isObject(value) || kept.has(key)) continue;
        if (Array.isArray(value) ? kind !== 'map' : kind === 'map') {
          const container = (Array.isArray(value) ? value.slice() : { ...value }) as Record<string, unknown>;
          copy[key] = container;
          for (const name of Object.keys(container)) below.push({ container, key: name });
        } else if (kind === 'schema') below.push({ container: copy, key });
      }
      for (const next of below.reverse()) places.push(next);
    }
    return result['root'] as JsonSchema;
  }

  /**
   * Limit every object node to its first `max` properties (declaration
   * order). Dropped properties are pruned from `required` and counted in a
   * note appended to the node's description. The result accepts every value
   * `schema` accepts: with the properties of a node goes what would refuse
   * them, an `additionalProperties` or `unevaluatedProperties` that is `false`
   * or a schema, and above it what would refuse more once it accepts more, as
   * when a depth is cut: a `not`, an `if`, a `maxContains`, `unevaluated*`, and
   * a `oneOf` is read as `anyOf`.
   */
  static limitProperties(schema: JsonSchema, max: number): JsonSchema {
    const bound = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : Number.MAX_SAFE_INTEGER;
    const limited: JsonSchema[] = [];
    const copies = new Map<unknown, JsonSchema>();
    const limit = (node: JsonSchema): JsonSchema => {
      const properties = node.properties;
      if (!properties || typeof properties !== 'object') return node;
      const entries = Object.entries(properties);
      if (entries.length <= bound) return node;

      const kept = entries.slice(0, bound);
      const keptNames = new Set(kept.map(([name]) => name));
      const dropped = entries.length - bound;
      const note = `[${dropped} additional propert${dropped === 1 ? 'y' : 'ies'} omitted: exceeds maxProperties]`;

      const next: JsonSchema = { ...node, properties: Object.fromEntries(kept) };
      if (Array.isArray(node.required)) {
        const required = node.required.filter((name) => keptNames.has(String(name)));
        if (required.length > 0) {
          next.required = required;
        } else {
          delete next.required;
        }
      }
      next.description = node.description ? `${node.description} ${note}` : note;
      // The omitted properties stay allowed, whatever their values
      for (const key of ['additionalProperties', 'unevaluatedProperties'] as const) {
        const rest = next[key];
        if (rest === false || (isObject(rest) && Object.keys(rest).length > 0)) delete next[key];
      }
      limited.push(next);
      return next;
    };
    const result = this.walkCopy(schema, limit, { copies });
    keepAcceptingAbove(limited, copies.values());
    return result;
  }

  /**
   * `schema` without the properties whose own schema says `keyword: true`, at
   * every depth, and without their `required` entries and their values in
   * `examples`: `readOnly` ones in a request, `writeOnly` ones in a response
   * (OpenAPI Schema Object). Comes back unchanged, not copied, when no
   * property is marked. A `not` or `if` subschema is left as it is: leaving a
   * property out of it would change which values the schema accepts the other
   * way. `examples` that take too long to read (`MarkedValues`) are left out,
   * which `hasLostExamples` says of the result.
   */
  static omitMarkedProperties(schema: JsonSchema, keyword: 'readOnly' | 'writeOnly'): JsonSchema {
    const isMarked = (property: unknown): boolean => isObject(property) && (property as Record<string, unknown>)[keyword] === true;
    if (!holdsNode(schema, (node) => isObject(node['properties']) && Object.values(node['properties']).some(isMarked))) {
      return schema;
    }
    const marks = new MarkedValues(keyword);
    const omitMarked = (described: JsonSchema): JsonSchema => {
      const node = { ...described };
      if (Array.isArray(node.examples)) {
        // Before the properties below it lose their marks
        const examples = marks.omit(node.examples, described);
        if (examples) node.examples = examples as JsonSchema['examples'];
        else delete node.examples;
      }
      const properties = node.properties;
      if (!isObject(properties) || !Object.values(properties).some(isMarked)) return node;
      const omitted = new Set(Object.keys(properties).filter((name) => isMarked((properties as Record<string, unknown>)[name])));
      const next: JsonSchema = {
        ...node,
        properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !omitted.has(name))),
      };
      const required = Array.isArray(node.required) ? node.required.filter((name) => !omitted.has(String(name))) : [];
      if (required.length > 0) next.required = required;
      else delete next.required;
      return next;
    };
    const result = this.walkCopy(schema, omitMarked, { kept: NEGATED_OR_CONDITIONAL_KEYWORDS });
    if (marks.lost) recordLostExamples(result);
    return result;
  }

  /**
   * Cap every description in the schema tree to `maxLength` characters,
   * truncating with an ellipsis.
   */
  static capDescriptions(schema: JsonSchema, maxLength: number): JsonSchema {
    const bound = Number.isFinite(maxLength) ? Math.max(1, Math.floor(maxLength)) : Number.MAX_SAFE_INTEGER;
    return this.walkCopy(schema, (node) => {
      if (typeof node.description === 'string' && node.description.length > bound) {
        // reserve one character for the ellipsis so the RESULT is <= bound
        return { ...node, description: `${node.description.slice(0, bound - 1)}…` };
      }
      return node;
    });
  }

  /**
   * Remove every `examples` array from the schema tree (a token-budget
   * trimming step — validation keywords are untouched).
   */
  static stripExamples(schema: JsonSchema): JsonSchema {
    return this.walkCopy(schema, (node) => {
      if ('examples' in node) {
        const { examples: _examples, ...rest } = node;
        return rest as JsonSchema;
      }
      return node;
    });
  }

  /**
   * Simplify schema by removing unnecessary fields
   */
  static simplify(schema: JsonSchema): JsonSchema {
    const cloned = this.clone(schema);

    // Remove empty arrays/objects
    if (Array.isArray(cloned.required) && cloned.required.length === 0) {
      delete cloned.required;
    }

    if (cloned.properties && Object.keys(cloned.properties).length === 0) {
      delete cloned.properties;
    }

    if (Array.isArray(cloned.examples) && cloned.examples.length === 0) {
      delete cloned.examples;
    }

    // Remove title if it matches description
    if (cloned.title && cloned.description && cloned.title === cloned.description) {
      delete cloned.title;
    }

    return cloned;
  }
}
