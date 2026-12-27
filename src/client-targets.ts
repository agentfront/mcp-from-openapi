import type { JsonSchema } from './types';
import { isNeverSchema } from './types';
import { SchemaError } from './errors';
import { chargeBudget, copyJsonValue, mapSlots, MAX_VALUE_DEPTH } from './json-copy';
import { MCP_HEADER_KEYWORD } from './mcp-header';
import { isSuccessStatus } from './response-builder';
import { chargeText, chargeTextOf, schemaBudget, type SchemaBudget } from './schema-builder';
import { setOwnProperty } from 'openapi-spec';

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
 * anything.
 */
function walkSchema(node: JsonSchema, visit: (node: SchemaRecord) => SchemaRecord): JsonSchema {
  /* c8 ignore next -- guard for boolean/degenerate schemas in recursive traversal */
  if (!isSchemaObject(node)) return node;

  const visited = visit({ ...(node as SchemaRecord) });

  for (const key of MAP_KEYS) {
    const value = visited[key];
    if (isSchemaObject(value)) {
      const mapped: SchemaRecord = {};
      for (const [name, sub] of Object.entries(value)) {
        setOwnProperty(mapped, name, walkSchema(sub as JsonSchema, visit));
      }
      visited[key] = mapped;
    }
  }

  for (const key of SCHEMA_KEYS) {
    const value = visited[key];
    if (Array.isArray(value)) {
      visited[key] = value.map((item) => walkSchema(item as JsonSchema, visit));
    } else if (isSchemaObject(value)) {
      visited[key] = walkSchema(value as JsonSchema, visit);
    }
  }

  for (const key of LIST_KEYS) {
    const value = visited[key];
    if (Array.isArray(value)) {
      visited[key] = value.map((member) => walkSchema(member as JsonSchema, visit));
    }
  }

  return visited as JsonSchema;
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
export function inliningBudget(limit: number | undefined): SchemaBudget {
  return schemaBudget(limit, {
    nodes: (maxNodes) =>
      `Inlining the local $refs of a schema exceeds the node budget of ${maxNodes} (maxSchemaNodes): a ` +
      `definition is inlined once per $ref to it, so definitions that reference each other expand into more ` +
      `nodes than allowed.`,
    text: 'Inlining the local $refs of a schema',
  });
}

/** `inlineLocalRefs` within `budget`. Internal */
export function inlineWithin(schema: JsonSchema, budget: SchemaBudget): JsonSchema {
  /* c8 ignore next -- guard for degenerate root schemas */
  if (!isSchemaObject(schema)) return schema;

  // A value not walked as a schema: copied, so occurrences share nothing, and counted
  const copyValue = (value: unknown, key: string): unknown => {
    const copy = copyJsonValue(value, budget, { label: `The \`${key}\` value of a schema` });
    chargeTextOf(budget, copy);
    return copy;
  };
  // `replaced`: keys an enclosing `$ref`'s siblings overwrite — left as
  // `undefined` placeholders (which keep their position), neither copied nor
  // charged, so the budget measures only what the result keeps
  const copyValues = (record: SchemaRecord, replaced?: ReadonlySet<string>): SchemaRecord => {
    const copy: SchemaRecord = { ...record };
    for (const key of Object.keys(copy)) {
      copy[key] = replaced?.has(key) ? undefined : copyValue(copy[key], key);
    }
    return copy;
  };

  const root = schema as SchemaRecord;
  const resolvePointer = (pointer: string): unknown => {
    const parts = pointer
      .replace(/^#\/?/, '')
      .split('/')
      .filter((part) => part.length > 0)
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let current: unknown = root;
    for (const part of parts) {
      if (!isSchemaObject(current)) return undefined;
      current = current[part];
    }
    return current;
  };

  const inline = (
    node: JsonSchema,
    seenPointers: Set<string>,
    depth: number,
    replaced?: ReadonlySet<string>,
  ): JsonSchema => {
    // A boolean schema, or a tuple-of-tuples `items` element (an array): a value
    if (!isSchemaObject(node)) return copyValue(node, 'items') as JsonSchema;
    if (depth > MAX_VALUE_DEPTH) {
      throw new SchemaError(`Inlining the local $refs of a schema nests it more than ${MAX_VALUE_DEPTH} levels deep.`, {
        maxDepth: MAX_VALUE_DEPTH,
      });
    }
    const record = node as SchemaRecord;

    const ref = record['$ref'];
    if (typeof ref === 'string' && !ref.startsWith('#')) {
      // Non-local refs (URLs, relative files) cannot be resolved here — with
      // secureDefaults external resolution is off, so they must not survive
      // into schemas shipped to clients that reject $ref. The replacement is
      // re-walked so LOCAL refs inside sibling keywords still resolve.
      const { $ref: _external, ...siblings } = record;
      return inline(
        { description: `[External $ref ${ref} removed for client compatibility]`, ...siblings } as JsonSchema,
        seenPointers,
        depth,
        replaced,
      );
    }
    if (typeof ref === 'string') {
      // 2020-12 allows keywords alongside $ref; siblings win over the target
      const { $ref: _ref, ...siblings } = record;
      if (seenPointers.has(ref)) {
        chargeBudget(budget);
        const circular = { description: '[Circular $ref removed for client compatibility]', ...siblings };
        return copyValues(circular, replaced) as JsonSchema;
      }
      const resolved = resolvePointer(ref);
      if (!isSchemaObject(resolved)) {
        chargeBudget(budget);
        return copyValues(
          { description: `[Unresolvable $ref ${ref} removed for client compatibility]`, ...siblings },
          replaced,
        ) as JsonSchema;
      }
      // The siblings overwrite these keys of the target (as do the enclosing
      // `$ref`'s): the target leaves them as placeholders. A `$ref` hop nests
      // the walk one level deeper.
      const overwritten = new Set([...(replaced ?? []), ...Object.keys(siblings)]);
      const inlined = inline(resolved as JsonSchema, new Set([...seenPointers, ref]), depth + 1, overwritten);
      /* c8 ignore next -- inline() only returns non-objects for degenerate boolean schemas */
      if (!isSchemaObject(inlined)) return inlined;
      return { ...(inlined as SchemaRecord), ...copyValues(siblings, replaced) } as JsonSchema;
    }

    chargeBudget(budget);
    const copy: SchemaRecord = { ...record };
    delete copy['$defs'];
    delete copy['definitions'];

    for (const key of Object.keys(copy)) {
      const value = copy[key];
      const kind = KEY_KINDS.get(key);
      if (replaced?.has(key)) {
        copy[key] = undefined;
      } else if (kind === 'map' && isSchemaObject(value)) {
        chargeBudget(budget);
        const mapped: SchemaRecord = {};
        for (const [name, sub] of Object.entries(value)) {
          chargeText(budget, name.length);
          setOwnProperty(mapped, name, inline(sub as JsonSchema, seenPointers, depth + 1));
        }
        copy[key] = mapped;
      } else if (kind === 'schema' && isSchemaObject(value)) {
        copy[key] = inline(value as JsonSchema, seenPointers, depth + 1);
      } else if ((kind === 'schema' || kind === 'list') && Array.isArray(value)) {
        copy[key] = mapSlots(value as JsonSchema[], budget, (member) => inline(member, seenPointers, depth + 1));
      } else {
        copy[key] = copyValue(value, key);
      }
    }

    return copy as JsonSchema;
  };

  return inline(schema, new Set(), 0);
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
 * Merge `allOf` members into one node (properties/required union, later
 * scalar keywords win). Members carrying their own `allOf` are merged
 * recursively first, so nested compositions cannot leak into the result and
 * their properties are not lost.
 */
function mergeAllOf(node: SchemaRecord): SchemaRecord {
  const members = node['allOf'] as SchemaRecord[];
  const merged: SchemaRecord = {};
  const properties: SchemaRecord = {};
  const required = new Set<string>();

  for (const rawMember of members) {
    /* c8 ignore next -- boolean allOf members are degenerate and rare */
    if (!isSchemaObject(rawMember)) continue;
    const member = Array.isArray(rawMember['allOf']) ? mergeAllOf(rawMember) : rawMember;
    const { properties: memberProps, required: memberRequired, ...scalars } = member;
    assignOwn(merged, scalars);
    if (isSchemaObject(memberProps)) assignOwn(properties, memberProps);
    if (Array.isArray(memberRequired)) memberRequired.forEach((field) => required.add(String(field)));
  }

  const { allOf: _allOf, properties: ownProps, required: ownRequired, ...rest } = node;
  assignOwn(merged, rest);
  if (isSchemaObject(ownProps)) assignOwn(properties, ownProps);
  if (Array.isArray(ownRequired)) ownRequired.forEach((field) => required.add(String(field)));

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
  const node = { ...(schema as SchemaRecord) };

  if (Array.isArray(node['allOf'])) {
    // Re-enter: a member may have contributed a union that now sits at the root
    return collapseRootCompositions(mergeAllOf(node) as JsonSchema);
  }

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
 * and document the other omitted alternatives; `allOf` merges.
 */
export function collapseNestedUnions(schema: JsonSchema): JsonSchema {
  const notes: NoteText = { left: MAX_NOTE_TEXT };
  return walkSchema(schema, (node) => {
    // Fixpoint: unwrapping one union can expose another (a nullable wrapper
    // whose member is itself a union, a kept variant carrying its own anyOf).
    // Each pass strictly removes one composition layer, so this terminates.
    let current = node;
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
        const merged = { ...nullableMember, ...rest };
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
          const first = { ...(members[kept] as SchemaRecord) };
          const omitted = members.filter((member, index) => index !== kept && !isNeverSchema(member));
          const note =
            omitted.length > 0
              ? `${omitted.length} alternative schema variant(s) omitted for client compatibility: ${describeVariants(
                  omitted,
                  notes,
                )}.`
              : undefined;
          const merged = { ...first, ...rest };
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
      const prop = propSchema as SchemaRecord;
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
        setOwnProperty(rewritten, name, withNullEnum({ ...rest, type: [type, 'null'] }));
      } else if (Array.isArray(type) && !type.includes('null')) {
        setOwnProperty(rewritten, name, withNullEnum({ ...prop, type: [...type, 'null'] }));
      } else {
        // no declared type (or already nullable): null validates the widened
        // type, but an enum still needs the null member
        setOwnProperty(rewritten, name, withNullEnum(prop));
      }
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
