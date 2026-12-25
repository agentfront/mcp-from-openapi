import { describeValue, isSpecObject, jsonPointer, ownProperty } from 'openapi-spec';
import { fragmentPointerTokens } from './base-uri';
import { SCHEMA_MAP_KEYWORDS, SCHEMA_SINGLE_KEYWORDS } from './types';

/** Whether a value is a regular expression a client can compile */
export type PatternCheck = (value: unknown) => boolean;

/** What a keyword's value must be, in words, and whether a value is that */
type Rule = readonly [expected: string, holds: (value: unknown, isPattern: PatternCheck) => boolean];

const TYPES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'];

/** The dialects the official SDK takes. It reads only the one of the root schema. */
const DIALECT = /^https?:\/\/json-schema\.org\/draft(?:-0[67]|\/2019-09|\/2020-12)\/schema#?$/;
/** The older of them, where `items` can be a list and `additionalItems` is a schema */
const OLDER = /^https?:\/\/json-schema\.org\/draft(?:-0[67]|\/2019-09)\//;
/** The ones where an `$id` can be a `#name`, which is an `$anchor` now */
const NAME_IN_ID = /^https?:\/\/json-schema\.org\/draft-0[67]\//;

/** Keywords that name a schema, once in all of the root one */
const NAMES = new Set(['$anchor', '$dynamicAnchor', '$id']);
const ONE_SCHEMA = new Set<string>(['additionalProperties', 'items', 'not', ...SCHEMA_SINGLE_KEYWORDS]);
const SCHEMA_LIST = new Set<string>(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_MAP = new Set<string>(['properties', 'dependencies', ...SCHEMA_MAP_KEYWORDS]);

/**
 * A longer pattern, name or reference is taken for right, unread: a document
 * can use an endless one in every schema of every tool, and to read it each
 * time takes minutes.
 */
const LONGEST_READ = 1000;

/**
 * The most characters of patterns one check compiles. It takes up to 5 µs for
 * each (`\p{L}`), and the patterns of the largest real APIs have 5,000 together.
 */
const MOST_PATTERN_TEXT = 100_000;

const isString = (value: unknown): boolean => typeof value === 'string';
const isLong = (value: unknown): boolean => typeof value === 'string' && value.length > LONGEST_READ;
const isSchema = (value: unknown): boolean => typeof value === 'boolean' || isSpecObject(value);
const isListOf = (holds: (item: unknown) => boolean, value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every(holds);
const isMapOf = (holds: (item: unknown) => boolean, value: unknown): boolean =>
  isSpecObject(value) && Object.values(value).every(holds);
const areNames = (value: unknown): boolean =>
  Array.isArray(value) && value.every(isString) && new Set(value).size === value.length;
const isType = (value: unknown): boolean => TYPES.includes(value as string);
const isTypes = (value: unknown): boolean => isType(value) || (areNames(value) && isListOf(isType, value));

/** JSON Schema asks for the `u` flag, and validators such as Ajv compile patterns with it */
function compiles(pattern: string): boolean {
  try {
    return new RegExp(pattern, 'u') instanceof RegExp;
  } catch {
    return false;
  }
}

/**
 * A check for all schemas of a document, which compiles each pattern once.
 * Past `MOST_PATTERN_TEXT` it takes the others for right.
 */
export function patternCheck(): PatternCheck {
  const known = new Map<string, boolean>();
  let left = MOST_PATTERN_TEXT;
  return (value) => {
    if (typeof value !== 'string' || isLong(value)) return isString(value);
    let holds = known.get(value);
    if (holds === undefined) {
      left -= value.length;
      holds = left < 0 || compiles(value);
      known.set(value, holds);
    }
    return holds;
  };
}

const isMatch = (pattern: RegExp, value: unknown): boolean => typeof value === 'string' && pattern.test(value);

const same = (rule: Rule, ...keywords: string[]): Array<[string, Rule]> => keywords.map((keyword) => [keyword, rule]);

const TEXT: Rule = ['a text', isString];

/** The keywords of JSON Schema 2020-12 a tool's schema can hold (`default` and `const` take any value) */
const RULES: ReadonlyMap<string, Rule> = new Map([
  ...same([`one of ${TYPES.join(', ')}, or a list of them`, isTypes], 'type'),
  ...same(['a list of property names, each once', areNames], 'required'),
  ...same(['a map of property names to lists of them', (value) => isMapOf(areNames, value)], 'dependentRequired'),
  // Older than 2020-12, but clients still read it
  ...same(
    ['a map of property names to schemas or lists of names', (value) => isMapOf((part) => isSchema(part) || areNames(part), value)],
    'dependencies',
  ),
  ...same(['a list of at least one value', (value) => isListOf(() => true, value)], 'enum'),
  ...same(['a list', Array.isArray], 'examples'),
  ...same(['a regular expression that is valid with the u flag', (value, isPattern) => isPattern(value)], 'pattern'),
  ...same(TEXT, '$comment', '$ref', 'contentEncoding', 'contentMediaType', 'description', 'format', 'title'),
  ...same(['a URI without a fragment', (value) => isMatch(/^[^#]*#?$/, value)], '$id'),
  ...same(['a name of letters, digits, - . and _', (value) => isMatch(/^[A-Za-z_][-\w.]*$/, value)], '$anchor', '$dynamicAnchor'),
  ...same(['a reference to a place in the schema (#...)', (value) => isMatch(/^#/, value)], '$dynamicRef'),
  // Of draft 4: Ajv refuses a schema that has it
  ...same(['a keyword of JSON Schema 2020-12, which calls it $id', () => false], 'id'),
  ...same(['true or false', (value) => typeof value === 'boolean'], 'deprecated', 'readOnly', 'uniqueItems', 'writeOnly'),
  ...same(['a number', (value) => typeof value === 'number'], 'exclusiveMaximum', 'exclusiveMinimum', 'maximum', 'minimum'),
  ...same(['a number above 0', (value) => typeof value === 'number' && value > 0], 'multipleOf'),
  ...same(
    ['a whole number, 0 or more', (value) => Number.isInteger(value) && (value as number) >= 0],
    ...['maxContains', 'maxItems', 'maxLength', 'maxProperties', 'minContains', 'minItems', 'minLength', 'minProperties'],
  ),
  // Each schema in them is checked on its own, so that a problem names it
  ...same(['a list of at least one schema', (value) => isListOf(() => true, value)], ...SCHEMA_LIST),
  ...same(['a map of schemas', isSpecObject], 'properties', ...SCHEMA_MAP_KEYWORDS),
]);

/** A schema inside the root one, and the way back up: a pointer is only written for a problem */
interface Place {
  schema: unknown;
  parent?: Place;
  keys: string[];
  /** The URI its `$id` and `$anchor` are relative to */
  base: string;
}

function pointerTo(place: Place, ...inside: string[]): string {
  const keys = [...inside];
  for (let at: Place | undefined = place; at !== undefined; at = at.parent) keys.unshift(...at.keys);
  return jsonPointer(...keys);
}

const shown = (value: unknown): string => (Array.isArray(value) && value.length === 0 ? 'an empty list' : describeValue(value));

/** The URI of a root schema without an `$id` */
const ROOT = 'schema://tool/';

/** As many as a message lists */
const MOST_PROBLEMS = 10;

/** The URI a schema's `$id` or `#anchor` gives it, `undefined` when it is too long to read: relative ones add up */
function resolveName(name: string, base: string): string | undefined {
  let uri = name; // Not every URI is a base for relative ones: `urn:pet`
  try {
    uri = new URL(name, base).href.replace(/#$/, '');
  } catch {
    // Stays as it is
  }
  return isLong(uri) ? undefined : uri;
}

/** Whether a `$ref` finds its target among the schemas with a name, all a client has */
function isFound(ref: string, base: string, names: ReadonlyMap<string, unknown>): boolean {
  const hash = `${ref}#`.indexOf('#');
  const uri = hash === 0 ? base : resolveName(ref.slice(0, hash), base);
  if (uri === undefined) return true;
  const tokens = fragmentPointerTokens(ref.slice(hash + 1));
  if (tokens === undefined) {
    const name = resolveName(ref.slice(hash), uri);
    return name === undefined || names.has(name);
  }
  const target = tokens.reduce<unknown>((at, token) => ownProperty(at, token), names.get(uri));
  return target !== undefined && target !== null; // Clients take any other value for a schema
}

/**
 * What keeps `root` from being a JSON Schema a client can compile, 2020-12 or
 * the older dialect its `$schema` names, at most 10 problems, outermost first
 * and each `$ref` last: `/properties/a/type is "int", not one of ...`. Empty
 * for a valid schema. The generator copies such values from the document as
 * they are, and the validator does not look into schemas. A `$ref` must point
 * inside the schema. For many schemas, pass them all one `patternCheck()`.
 * Internal.
 */
export function findSchemaProblems(root: unknown, isPattern: PatternCheck = patternCheck()): string[] {
  const problems: string[] = [];
  const dialect = ownProperty(root, '$schema');
  const isOlder = isMatch(OLDER, dialect);
  const names = new Map<string, unknown>();
  let unread = 0;
  const references: Array<[place: Place, ref: string]> = [];
  const places: Place[] = [{ schema: root, keys: [], base: ROOT }];
  const addPlace = (schema: unknown, parent: Place, ...keys: string[]): void => {
    if (isSchema(schema)) places.push({ schema, parent, keys, base: parent.base });
    else problems.push(`${pointerTo(parent, ...keys)} is ${shown(schema)}, not a schema`);
  };
  // Grows while it is read
  for (const place of places) {
    if (!isSpecObject(place.schema)) continue; // `true` and `false` are schemas too
    const { $id } = place.schema;
    let ownName = place.base;
    if (typeof $id === 'string') {
      // One too long to read is a name of its own, for what is inside it too
      ownName = (isLong($id) ? undefined : resolveName($id, place.base)) ?? `${ROOT}${++unread}/`;
    }
    place.base = ownName.split('#', 1)[0];
    for (const [keyword, value] of Object.entries(place.schema)) {
      if (value === undefined) continue; // Not in the JSON a client gets
      if (isLong(value) && (keyword === '$ref' || NAMES.has(keyword))) continue;
      const rule = keyword === '$id' && isMatch(NAME_IN_ID, dialect) ? TEXT : RULES.get(keyword);
      if (keyword === '$schema' && place.parent === undefined && !isMatch(DIALECT, value)) {
        problems.push(`/$schema is ${shown(value)}, not JSON Schema 2020-12, 2019-09, draft-07 or draft-06`);
      } else if (isOlder && keyword === 'items' && Array.isArray(value)) {
        value.forEach((schema, index) => addPlace(schema, place, keyword, String(index)));
      } else if (ONE_SCHEMA.has(keyword) || (isOlder && keyword === 'additionalItems')) {
        addPlace(value, place, keyword);
      } else if (rule !== undefined && !rule[1](value, isPattern)) {
        problems.push(`${pointerTo(place, keyword)} is ${shown(value)}, not ${rule[0]}`);
      } else if (keyword === '$ref') {
        references.push([place, value as string]); // It can point to a name that comes later
      } else if (NAMES.has(keyword)) {
        const name = keyword === '$id' ? ownName : resolveName(`#${value}`, place.base);
        if (name === undefined) continue;
        if (names.has(name)) {
          const why = 'which another schema has too: every use of a component is a copy, so remove it';
          problems.push(`${pointerTo(place, keyword)} is ${describeValue(value)}, ${why}`);
        }
        names.set(name, place.schema);
      } else if (SCHEMA_LIST.has(keyword) || SCHEMA_MAP.has(keyword)) {
        for (const [key, schema] of Object.entries(value as object)) {
          if (keyword === 'dependencies' && Array.isArray(schema)) continue;
          addPlace(schema, place, keyword, key);
          if (keyword === 'patternProperties' && !isPattern(key)) {
            problems.push(`${pointerTo(place, keyword)} has ${describeValue(key)}, not ${RULES.get('pattern')![0]}`);
          }
        }
      }
      if (problems.length >= MOST_PROBLEMS) return problems.slice(0, MOST_PROBLEMS);
    }
  }
  names.set(ROOT, root);
  for (const [place, ref] of references) {
    if (problems.length >= MOST_PROBLEMS) break;
    if (isFound(ref, place.base, names)) continue;
    problems.push(`${pointerTo(place, '$ref')} points to ${describeValue(ref)}, which the schema does not hold`);
  }
  return problems;
}
