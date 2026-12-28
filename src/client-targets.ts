import type { JsonSchema } from './types';
import { isNeverSchema } from './types';
import { SchemaError } from './errors';
import { MAX_VALUE_DEPTH, chargeBudget, chargeText, copyJsonValue, ensureBudget, type TextBudget } from './json-copy';
import { MCP_HEADER_KEYWORD } from './mcp-header';
import { isSuccessStatus } from './response-builder';
import { schemaBudget } from './schema-builder';
import { ownProperty, setOwnProperty } from 'openapi-spec';

/**
 * Client dialect targets. Every MCP client accepts a different JSON Schema
 * subset; a target applies the transforms that make schemas valid for it:
 *
 * - `strict`  — the safe baseline for all clients: local `$ref`/`$defs`
 *   inlined, arrays always carry `items`, root-level compositions collapsed
 * - `claude`  — `strict` (Claude additionally rejects top-level unions on
 *   `input_schema` and caps tool names at 64 chars — both already covered by
 *   the generator's defaults)
 * - `openai`  — `strict` + every object closed (`additionalProperties: false`,
 *   required by OpenAI strict function calling)
 * - `gemini`  — `strict` + unions collapsed at every level and unsupported
 *   `format` values demoted to descriptions (Gemini rejects `$ref`/`$defs`,
 *   union-heavy schemas, and most string formats)
 */
export type ClientTarget = 'claude' | 'openai' | 'gemini' | 'strict';

/** Options for {@link applyClientTarget} and {@link inlineLocalRefs} */
export interface ClientTargetOptions {
  /**
   * Node budget for inlining local `$ref`s: every JSON value of the inlined
   * schema counts. A definition is inlined once per `$ref` to it, so
   * definitions that reference each other twice expand exponentially; past
   * the budget a `SchemaError` is thrown. It allows 400 characters of text for
   * each node too, and 10 million in any case. 1,000,000 when omitted,
   * `Infinity` for no limit; `OpenAPIToolGenerator` passes `maxSchemaNodes`.
   */
  maxNodes?: number;
}

type SchemaRecord = Record<string, unknown>;

/** Keys whose value is a map of schemas */
const MAP_KEYS = ['properties', 'patternProperties', 'dependentSchemas'] as const;
/** Keys whose value is a single schema (or a tuple array for `items`) */
const SCHEMA_KEYS = [
  'items',
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'contains',
  'contentSchema',
  'unevaluatedItems',
  'unevaluatedProperties',
] as const;
/** Keys whose value is an array of schemas */
const LIST_KEYS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const;

/** The keys that hold child schemas, by the shape of their value */
const KEY_KINDS = new Map<string, 'map' | 'schema' | 'list'>([
  ...MAP_KEYS.map((key) => [key, 'map'] as const),
  ...SCHEMA_KEYS.map((key) => [key, 'schema'] as const),
  ...LIST_KEYS.map((key) => [key, 'list'] as const),
]);

function isSchemaObject(value: unknown): value is SchemaRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Generic copy-on-write walk: `visit` transforms each node top-down, then
 * children are walked. The visitor must return a new node when it changes
 * anything. A schema that is there several times is walked once and shared the
 * same way in the result, also by one that contains itself.
 */
function walkSchema(schema: JsonSchema, visit: (node: SchemaRecord) => SchemaRecord): JsonSchema {
  const walked = new Map<object, SchemaRecord>();
  // The nodes whose children are still those of the input
  const pending: SchemaRecord[] = [];
  const enter = (node: unknown): unknown => {
    if (!isSchemaObject(node)) return node;
    let visited = walked.get(node);
    if (!visited) {
      visited = visit({ ...node });
      walked.set(node, visited);
      pending.push(visited);
    }
    return visited;
  };

  const result = enter(schema) as JsonSchema;
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const key of MAP_KEYS) {
      const value = node[key];
      if (!isSchemaObject(value)) continue;
      const mapped: SchemaRecord = {};
      for (const [name, sub] of Object.entries(value)) setOwnProperty(mapped, name, enter(sub));
      node[key] = mapped;
    }
    for (const key of SCHEMA_KEYS) {
      const value = node[key];
      if (value !== undefined) node[key] = Array.isArray(value) ? value.map(enter) : enter(value);
    }
    for (const key of LIST_KEYS) {
      const value = node[key];
      if (Array.isArray(value)) node[key] = value.map(enter);
    }
  }
  return result;
}

/**
 * Resolve local `$ref` pointers against the schema's own `$defs`/`definitions`
 * and strip the definition blocks. Cycles and unresolvable pointers become
 * permissive `{}` nodes with an explanatory description. (Generated schemas
 * are usually fully dereferenced already — this covers `dereference: false`
 * flows and hand-fed schemas.)
 *
 * A definition is inlined once per `$ref` to it, values included, so the
 * result shares no object — and `options.maxNodes` caps it. Inlining nests
 * at most 1000 levels (`$ref` hops included); past that a `SchemaError` is
 * thrown, as the result could not be walked safely.
 */
export function inlineLocalRefs(schema: JsonSchema, options: ClientTargetOptions = {}): JsonSchema {
  return inlineWithin(schema, inliningBudget(options.maxNodes));
}

/** The budget of one `inlineLocalRefs`. Internal: with `inlineWithin`, its caller knows what it copied */
export function inliningBudget(limit: number | undefined): TextBudget {
  return schemaBudget(limit, {
    nodes: (maxNodes) =>
      `Inlining the local $refs of a schema exceeds the node budget of ${maxNodes} (maxSchemaNodes): a ` +
      `definition is inlined once per $ref to it, so definitions that reference each other expand into more ` +
      `nodes than allowed.`,
    text: 'Inlining the local $refs of a schema',
  });
}

/** The `$ref`s followed on the way to a schema: what the last one refers to, and those before it */
interface Followed {
  readonly target: object;
  readonly before: Followed | undefined;
}

/** A schema to inline, and where the result goes */
interface InlineTask {
  readonly container: object;
  readonly key: string;
  readonly node: unknown;
  readonly followed: Followed | undefined;
  readonly depth: number;
}

/** `inlineLocalRefs` within `budget`. Internal */
export function inlineWithin(schema: JsonSchema, budget: TextBudget): JsonSchema {
  /* c8 ignore next -- guard for degenerate root schemas */
  if (!isSchemaObject(schema)) return schema;

  // A value not walked as a schema: copied, so occurrences share nothing, and counted
  const copyValue = (value: unknown, key: string): unknown =>
    copyJsonValue(value, budget, { label: `The \`${key}\` value of a schema` });

  const targets = new Map<string, unknown>();
  const resolvePointer = (pointer: string): unknown => {
    if (targets.has(pointer)) return targets.get(pointer);
    const parts = pointer
      .replace(/^#\/?/, '')
      .split('/')
      .filter((part) => part.length > 0)
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let current: unknown = schema;
    for (const part of parts) {
      if (!isSchemaObject(current)) break;
      current = ownProperty(current, part);
    }
    targets.set(pointer, current);
    return current;
  };

  // The schemas still to inline. Each costs a node at least, so no more wait than the budget has left
  const tasks: InlineTask[] = [];
  const queue = (members: object, container: object, followed: Followed | undefined, depth: number): void => {
    const names = Object.keys(members);
    ensureBudget(budget, tasks.length + names.length);
    for (const key of names) {
      tasks.push({ container, key, node: (members as SchemaRecord)[key], followed, depth });
    }
  };

  /** The copy of one schema; the schemas in it are queued, and take their places in it when they are inlined */
  const inline = ({ node: start, followed: before, depth: startDepth }: Omit<InlineTask, 'container' | 'key'>): unknown => {
    // A boolean schema, or a tuple-of-tuples `items` element (an array): a value
    if (!isSchemaObject(start)) return copyValue(start, 'items');
    let node = start;
    let followed = before;
    let depth = startDepth;
    // The keywords beside each `$ref` followed from here win over those of its target. The target leaves such a key
    // as an `undefined` placeholder, which keeps its position: neither copied nor charged, so the budget measures
    // only what the result keeps
    const replaced = new Set<string>();
    const siblingsOf: SchemaRecord[] = [];
    /** A copy of `record` with those placeholders */
    const withoutReplaced = (record: SchemaRecord): SchemaRecord => {
      const copy = { ...record };
      for (const key of Object.keys(copy)) if (replaced.has(key)) copy[key] = undefined;
      return copy;
    };
    /** Copies the values of `keys` in `copy`, which is made of a schema of the document */
    const copyValues = (copy: SchemaRecord): SchemaRecord => {
      for (const key of Object.keys(copy)) {
        if (copy[key] === undefined) continue;
        chargeText(budget, key.length);
        copy[key] = copyValue(copy[key], key);
      }
      return copy;
    };

    let copy: SchemaRecord | undefined;
    while (!copy) {
      if (depth > MAX_VALUE_DEPTH) {
        throw new SchemaError(
          `Inlining the local $refs of a schema nests it more than ${MAX_VALUE_DEPTH} levels deep.`,
          { maxDepth: MAX_VALUE_DEPTH },
        );
      }
      const { $ref: ref, ...siblings } = node;
      if (typeof ref !== 'string') {
        copy = withoutReplaced(node);
        chargeBudget(budget);
        inlineChildren(copy, followed, depth);
      } else if (!ref.startsWith('#')) {
        // Non-local refs (URLs, relative files) cannot be resolved here — with
        // secureDefaults external resolution is off, so they must not survive
        // into schemas shipped to clients that reject $ref. The replacement is
        // walked so LOCAL refs inside sibling keywords still resolve.
        node = { description: `[External $ref ${ref} removed for client compatibility]`, ...siblings };
      } else {
        const target = resolvePointer(ref);
        if (!isSchemaObject(target) || isFollowed(followed, target)) {
          const problem = isSchemaObject(target) ? 'Circular $ref' : `Unresolvable $ref ${ref}`;
          chargeBudget(budget);
          copy = copyValues(withoutReplaced({ description: `[${problem} removed for client compatibility]`, ...siblings }));
        } else {
          // 2020-12 allows keywords alongside $ref; siblings win over the target. A `$ref` hop nests the walk one
          // level deeper
          siblingsOf.push(withoutReplaced(siblings));
          for (const key of Object.keys(siblings)) replaced.add(key);
          followed = { target, before: followed };
          depth++;
          node = target;
        }
      }
    }
    for (const siblings of siblingsOf.reverse()) assignOwn(copy, copyValues(siblings));
    return copy;
  };

  /** Copies the values of `copy`, a copy of a schema of the document, and queues the schemas in it */
  const inlineChildren = (copy: SchemaRecord, followed: Followed | undefined, depth: number): void => {
    delete copy['$defs'];
    delete copy['definitions'];
    for (const key of Object.keys(copy)) {
      const value = copy[key];
      const kind = KEY_KINDS.get(key);
      if (value === undefined) continue;
      chargeText(budget, key.length);
      if (kind === 'schema' && isSchemaObject(value)) {
        queue({ [key]: value }, copy, followed, depth + 1);
      } else if (kind === 'map' && isSchemaObject(value)) {
        chargeBudget(budget);
        // The entries stay in their order while they are replaced
        const mapped = { ...value };
        for (const name of Object.keys(mapped)) chargeText(budget, name.length);
        queue(value, mapped, followed, depth + 1);
        copy[key] = mapped;
      } else if ((kind === 'schema' || kind === 'list') && Array.isArray(value)) {
        // Every slot counts, a hole as the `null` it serializes as; holes stay holes
        ensureBudget(budget, 1 + value.length);
        const members: unknown[] = new Array(value.length);
        const present = Object.keys(value).length;
        chargeBudget(budget, 1 + value.length - present);
        queue(value, members, followed, depth + 1);
        copy[key] = members;
      } else {
        copy[key] = copyValue(value, key);
      }
    }
  };

  const result = inline({ node: schema, followed: undefined, depth: 0 });
  for (let task = tasks.pop(); task; task = tasks.pop()) setOwnProperty(task.container, task.key, inline(task));
  return result as JsonSchema;
}

/** Whether a `$ref` to `target` was followed on the way: another one would lead there again without end */
function isFollowed(followed: Followed | undefined, target: object): boolean {
  for (let hop = followed; hop; hop = hop.before) if (hop.target === target) return true;
  return false;
}

/** Ensure every array schema carries an `items` schema (permissive when absent). */
export function ensureArrayItems(schema: JsonSchema): JsonSchema {
  return walkSchema(schema, (node) => {
    const type = node['type'];
    const isArray = type === 'array' || (Array.isArray(type) && type.includes('array'));
    if (isArray && node['items'] === undefined) {
      return { ...node, items: {} };
    }
    return node;
  });
}

/** `Object.assign` that defines a key `__proto__` instead of setting the target's prototype */
function assignOwn(target: SchemaRecord, source: SchemaRecord): void {
  for (const [key, value] of Object.entries(source)) setOwnProperty(target, key, value);
}

/**
 * `node` and the members of its `allOf`, at every level, in the order their
 * keywords apply: a schema after its members, as its own keywords win. One
 * that is there several times, or contains itself, counts where it is last:
 * what wins is the same.
 */
function appliedSchemas(node: SchemaRecord): SchemaRecord[] {
  const applied = new Set<SchemaRecord>();
  const pending = [node];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (applied.has(next)) continue;
    applied.add(next);
    for (const member of Array.isArray(next['allOf']) ? next['allOf'] : []) if (isSchemaObject(member)) pending.push(member);
  }
  return [...applied].reverse();
}

/** Keywords that say nothing without another one beside them */
const NEEDS: ReadonlyArray<readonly [keyword: string, needed: string]> = [
  ['then', 'if'],
  ['else', 'if'],
  ['minContains', 'contains'],
  ['maxContains', 'contains'],
];

/** Keywords that say something of what others beside them leave over, or decide */
const READ_WITH: ReadonlyArray<readonly [keyword: string, others: readonly string[]]> = [
  ['then', ['if']],
  ['else', ['if']],
  ['minContains', ['contains']],
  ['maxContains', ['contains']],
  ['items', ['prefixItems']],
  ['additionalProperties', ['patternProperties']],
  ['unevaluatedItems', ['items', 'prefixItems', 'contains', 'anyOf', 'oneOf', 'if']],
  ['unevaluatedProperties', ['patternProperties', 'additionalProperties', 'anyOf', 'oneOf', 'if', 'dependentSchemas']],
];

/**
 * Leaves out of `merged` what no longer holds once the keywords of `later` take the place of its own: the `else` of one
 * condition says nothing of another one. The result accepts more, never less.
 */
function dropReplaced(merged: SchemaRecord, later: SchemaRecord): void {
  for (const [keyword, needed] of NEEDS) if (!Object.hasOwn(later, needed)) delete later[keyword];
  const isReplaced = (other: string): boolean => Object.hasOwn(later, other) && Object.hasOwn(merged, other);
  for (const keyword of READ_WITH.filter(([, others]) => others.some(isReplaced)).map(([name]) => name)) {
    delete merged[keyword];
  }
}

/**
 * Merge `allOf` members into one node (properties/required union, later
 * scalar keywords win), those of a member's own `allOf` with them, so nested
 * compositions cannot leak into the result and their properties are not lost.
 */
function mergeAllOf(node: SchemaRecord): SchemaRecord {
  const merged: SchemaRecord = {};
  const properties: SchemaRecord = {};
  const required = new Set<string>();
  for (const applied of appliedSchemas(node)) {
    const { allOf, properties: ownProps, required: ownRequired, ...rest } = applied;
    // One that is no list is no composition, and stays as it is
    if (allOf !== undefined && !Array.isArray(allOf)) rest['allOf'] = allOf;
    dropReplaced(merged, rest);
    assignOwn(merged, rest);
    if (isSchemaObject(ownProps)) assignOwn(properties, ownProps);
    if (Array.isArray(ownRequired)) for (const field of ownRequired) required.add(String(field));
  }
  if (Object.keys(properties).length > 0) merged['properties'] = properties;
  if (required.size > 0) merged['required'] = [...required];
  return merged;
}

/**
 * Is this the `anyOf: [X, { type: 'null' }]` wrapper toJsonSchema emits for
 * nullable schemas? Not when X accepts no value (`{ not: {} }`: a `false`, or
 * OpenAPI 3.0's `not: {}` with `nullable: true`): then only `null` is valid,
 * and unwrapping to X would reject `null` too, so the union is left to the
 * union rules. Nor when X is the response of another status than a success
 * (`x-status-code`): the union is then two responses, such as a 204 without a
 * body beside a 404, and unwrapping to X would refuse the result of every call
 * that succeeds.
 */
function nullableWrapperMember(node: SchemaRecord): SchemaRecord | undefined {
  const anyOf = node['anyOf'];
  if (!Array.isArray(anyOf) || anyOf.length !== 2) return undefined;
  const nullIndex = anyOf.findIndex((m) => isSchemaObject(m) && (m as SchemaRecord)['type'] === 'null');
  if (nullIndex === -1) return undefined;
  const other = anyOf[1 - nullIndex];
  if (!isSchemaObject(other) || isNeverSchema(other)) return undefined;
  return other['x-status-code'] === undefined || isSuccessStatus(other['x-status-code']) ? other : undefined;
}

/**
 * The index of the union member to keep when only one can stay: the first
 * that accepts a value. In a union of responses, the first success that does:
 * the document can list an error before it (`404` comes before `2XX`), and a
 * schema of the error alone would refuse the result of every call that
 * succeeds. The first member when none accepts a value.
 */
function keptVariant(members: unknown[]): number {
  const accepting = members.map((member) => !isNeverSchema(member));
  const success = members.findIndex(
    (member, index) => accepting[index] && isSchemaObject(member) && isSuccessStatus(member['x-status-code']),
  );
  return Math.max(0, success === -1 ? accepting.indexOf(true) : success);
}

/**
 * The characters the notes about variants may repeat, in all of one schema. Those of real APIs repeat a few hundred: it
 * is for a long description that thousands of variants share
 */
const MAX_NOTE_TEXT = 1_000_000;

/** What the notes of one schema may still repeat */
interface NoteText {
  left: number;
}

/** What each variant is: its title, description or type, the first that the notes still have room for */
function describeVariants(members: unknown[], notes: NoteText): string {
  return members
    .map((member, index) => {
      /* c8 ignore next -- boolean union members are degenerate and rare */
      if (!isSchemaObject(member)) return `variant ${index + 1}`;
      const { title, description, type } = member;
      const text = [title, description, typeof type === 'string' && type !== '' && `type ${type}`].find(
        (value): value is string => typeof value === 'string' && value !== '' && value.length <= notes.left,
      );
      if (text === undefined) return `variant ${index + 1}`;
      notes.left -= text.length;
      return text;
    })
    .join('; ');
}

/**
 * Collapse ROOT-level compositions only: `allOf` merges; `oneOf`/`anyOf`
 * become a permissive node that documents the variants and preserves them
 * under `x-variants`. The nullable wrapper unwraps to its non-null member (a
 * response without a body beside an error is no such wrapper).
 */
export function collapseRootCompositions(schema: JsonSchema): JsonSchema {
  /* c8 ignore next -- guard for degenerate root schemas */
  if (!isSchemaObject(schema)) return schema;
  // A member may have contributed a union that now sits at the root
  const node = Array.isArray(schema['allOf']) ? mergeAllOf(schema) : { ...(schema as SchemaRecord) };

  const nullableMember = nullableWrapperMember(node);
  if (nullableMember) {
    const { anyOf: _anyOf, ...rest } = node;
    const merged = { ...nullableMember, ...rest };
    const note = 'May be null.';
    merged['description'] = merged['description'] ? `${merged['description']} ${note}` : note;
    return merged as JsonSchema;
  }

  for (const key of ['oneOf', 'anyOf'] as const) {
    const members = node[key];
    if (Array.isArray(members)) {
      const { [key]: _members, ...rest } = node;
      return {
        ...rest,
        description: `${
          typeof rest['description'] === 'string' ? `${rest['description']} ` : ''
        }Accepts one of ${members.length} variants: ${describeVariants(members, { left: MAX_NOTE_TEXT })}.`,
        'x-variants': members,
      } as JsonSchema;
    }
  }

  return node as JsonSchema;
}

/**
 * Collapse unions at EVERY level (Gemini): nullable wrappers unwrap with a
 * note; other `oneOf`/`anyOf` keep their first variant that accepts some
 * value (a `{ not: {} }` variant, a `false` in the document, accepts none, so
 * leaving it out changes nothing), of several responses the first success,
 * and document the other omitted alternatives; `allOf` merges. A union whose
 * kept variant leads back to the union says nothing about a value there, and
 * is left out.
 */
export function collapseNestedUnions(schema: JsonSchema): JsonSchema {
  const notes: NoteText = { left: MAX_NOTE_TEXT };
  return walkSchema(schema, (node) => {
    // Fixpoint: unwrapping one union can expose another (a nullable wrapper
    // whose member is itself a union, a kept variant carrying its own anyOf).
    // Each pass strictly removes one composition layer, and takes the place of
    // each variant once, so this terminates.
    let current = node;
    const unwrapped = new Set<SchemaRecord>();
    /** `rest`, a schema without its union, with the keywords of the `variant` that was kept of it */
    const unwrap = (variant: SchemaRecord, rest: SchemaRecord): SchemaRecord => {
      if (unwrapped.has(variant)) return { ...rest };
      unwrapped.add(variant);
      return { ...variant, ...rest };
    };
    for (;;) {
      if (Array.isArray(current['allOf'])) {
        current = mergeAllOf(current);
        continue;
      }

      // Type ARRAYS are unions too (`type: ['string', 'null']` from OpenAPI
      // 3.0 nullable): keep the first non-null type, document the rest.
      const type = current['type'];
      if (Array.isArray(type)) {
        const nonNull = type.filter((t) => t !== 'null');
        const notes: string[] = [];
        if (nonNull.length > 1) notes.push(`Alternative types accepted: ${nonNull.slice(1).join(', ')}.`);
        if (nonNull.length !== type.length) notes.push('May be null.');
        current = { ...current, type: nonNull[0] ?? 'null' };
        if (notes.length > 0) {
          const joined = notes.join(' ');
          current['description'] = current['description'] ? `${current['description']} ${joined}` : joined;
        }
        continue;
      }

      const nullableMember = nullableWrapperMember(current);
      if (nullableMember) {
        const { anyOf: _anyOf, ...rest } = current;
        const merged = unwrap(nullableMember, rest);
        const note = 'May be null.';
        merged['description'] = merged['description'] ? `${merged['description']} ${note}` : note;
        current = merged;
        continue;
      }

      let collapsedUnion = false;
      for (const key of ['oneOf', 'anyOf'] as const) {
        const members = current[key];
        const kept = Array.isArray(members) ? keptVariant(members) : 0;
        if (Array.isArray(members) && members.length > 0 && isSchemaObject(members[kept])) {
          const { [key]: _members, ...rest } = current;
          const omitted = members.filter((member, index) => index !== kept && !isNeverSchema(member));
          const note =
            omitted.length > 0
              ? `${omitted.length} alternative schema variant(s) omitted for client compatibility: ${describeVariants(
                  omitted,
                  notes,
                )}.`
              : undefined;
          const merged = unwrap(members[kept] as SchemaRecord, rest);
          if (note) {
            merged['description'] = merged['description'] ? `${merged['description']} ${note}` : note;
          }
          current = merged;
          collapsedUnion = true;
          break;
        }
      }
      if (collapsedUnion) continue;

      return current;
    }
  });
}

/** Formats Gemini accepts on string schemas; everything else is demoted to the description. */
const GEMINI_SUPPORTED_FORMATS = new Set(['date-time', 'enum']);

/** Formats Gemini accepts on NUMERIC schemas (integer/number nodes only). */
const GEMINI_NUMERIC_FORMATS = new Set(['int32', 'int64', 'float', 'double']);

function isNumericNode(node: SchemaRecord): boolean {
  const type = node['type'];
  return (
    type === 'integer' ||
    type === 'number' ||
    (Array.isArray(type) && (type.includes('integer') || type.includes('number')))
  );
}

/** Demote unsupported `format` values into descriptions (Gemini). */
export function demoteFormats(schema: JsonSchema, supported: Set<string> = GEMINI_SUPPORTED_FORMATS): JsonSchema {
  return walkSchema(schema, (node) => {
    const format = node['format'];
    if (typeof format !== 'string' || supported.has(format)) return node;
    // int32/int64/float/double are valid ONLY on numeric nodes — a string
    // schema carrying `format: int64` still gets demoted.
    if (GEMINI_NUMERIC_FORMATS.has(format) && isNumericNode(node)) return node;
    const { format: _format, ...rest } = node;
    const note = `(format: ${format})`;
    rest['description'] = rest['description'] ? `${rest['description']} ${note}` : note;
    return rest;
  });
}

function isObjectNode(node: SchemaRecord): boolean {
  const type = node['type'];
  return (
    type === 'object' ||
    (Array.isArray(type) && type.includes('object')) ||
    (type === undefined && isSchemaObject(node['properties']))
  );
}

/** Close every object node (`additionalProperties: false`) — OpenAI strict mode. */
export function enforceClosedObjects(schema: JsonSchema): JsonSchema {
  return walkSchema(schema, (node) => {
    // A schema-valued additionalProperties is a typed map — leave it alone.
    if (isObjectNode(node) && (node['additionalProperties'] === undefined || node['additionalProperties'] === true)) {
      return { ...node, additionalProperties: false };
    }
    return node;
  });
}

/** The schema of an optional property, accepting `null` too */
function nullableOf(prop: SchemaRecord): SchemaRecord {
  // The null branch must stay satisfiable: an enum that omits null would
  // override the widened type and make the property required again.
  const withNullEnum = (next: SchemaRecord): SchemaRecord => {
    const enumValues = next['enum'];
    if (Array.isArray(enumValues) && !enumValues.includes(null)) {
      return { ...next, enum: [...enumValues, null] };
    }
    return next;
  };
  const type = prop['type'];
  if (typeof type === 'string' && type !== 'null') {
    // An MCP client refuses a tool that declares a header for an input of more than one type
    const { [MCP_HEADER_KEYWORD]: _header, ...rest } = prop;
    return withNullEnum({ ...rest, type: [type, 'null'] });
  }
  if (Array.isArray(type) && !type.includes('null')) return withNullEnum({ ...prop, type: [...type, 'null'] });
  // no declared type (or already nullable): null validates the widened
  // type, but an enum still needs the null member
  return withNullEnum(prop);
}

/**
 * OpenAI strict function calling requires EVERY property to be listed in
 * `required`; optional fields are expressed as required-but-nullable. This
 * rewrites each object node accordingly (typed optionals gain a `null` type;
 * untyped optionals are already permissive).
 *
 * An optional property no value satisfies (`{ not: {} }`, a `false` in the
 * document) cannot be required: the object could never be sent. In a closed
 * object (`additionalProperties: false`, no `patternProperties`) it is left
 * out, which forbids it just the same; elsewhere it stays optional.
 */
export function requireAllProperties(schema: JsonSchema): JsonSchema {
  // One for each schema, so that properties that share a schema still do
  const nullables = new Map<SchemaRecord, SchemaRecord>();
  return walkSchema(schema, (node) => {
    if (!isObjectNode(node) || !isSchemaObject(node['properties'])) return node;

    const properties = node['properties'] as SchemaRecord;
    const originallyRequired = new Set(Array.isArray(node['required']) ? node['required'].map(String) : []);
    const closed = node['additionalProperties'] === false && node['patternProperties'] === undefined;
    const rewritten: SchemaRecord = {};
    const optional = new Set<string>();

    for (const [name, propSchema] of Object.entries(properties)) {
      if (!originallyRequired.has(name) && isNeverSchema(propSchema)) {
        if (!closed) {
          setOwnProperty(rewritten, name, propSchema);
          optional.add(name);
        }
        continue;
      }
      // const-constrained properties are left untouched: adding null would
      // contradict the const, and const already admits exactly one value.
      if (originallyRequired.has(name) || !isSchemaObject(propSchema) || (propSchema as SchemaRecord)['const'] !== undefined) {
        setOwnProperty(rewritten, name, propSchema);
        continue;
      }
      let nullable = nullables.get(propSchema);
      if (!nullable) nullables.set(propSchema, (nullable = nullableOf(propSchema)));
      setOwnProperty(rewritten, name, nullable);
    }

    return { ...node, properties: rewritten, required: Object.keys(rewritten).filter((name) => !optional.has(name)) };
  });
}

/**
 * Apply a client target's transform pipeline to a schema. Also exported for
 * standalone use on schemas that did not come from the generator.
 */
export function applyClientTarget(
  schema: JsonSchema,
  target: ClientTarget,
  options: ClientTargetOptions = {},
): JsonSchema {
  return applyTargetRules(inlineLocalRefs(schema, options), target);
}

/** `applyClientTarget` for a schema whose local `$ref`s are inlined. Internal */
export function applyTargetRules(schema: JsonSchema, target: ClientTarget): JsonSchema {
  let result = ensureArrayItems(schema);

  if (target === 'gemini') {
    // Gemini never sees `x-variants`: its nested collapse handles the root
    // union too, keeping the first variant and documenting the rest — raw
    // preserved-variant metadata would be rejected by its schema subset.
    result = collapseNestedUnions(result);
    result = demoteFormats(result);
    return result;
  }

  result = collapseRootCompositions(result);
  if (target === 'openai') {
    result = enforceClosedObjects(result);
    result = requireAllProperties(result);
  }

  return result;
}
