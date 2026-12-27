/**
 * What the value of each JSON Schema keyword must be, and what is made of a
 * value that is something else (`type: int`, `required: true`).
 *
 * A validator refuses a whole schema over one such value, and the official SDK
 * client then refuses the whole tool list. So the keyword is left out of the
 * tool's schema, which accepts a little more than the document meant, and the
 * tool and all others keep working. `toJsonSchema` applies this, and
 * `schemaFindings` reports it, both by `readKeywords`.
 *
 * It also remembers the keywords a converted schema lost that way
 * (`rememberLost`), for a caller that decides something by a keyword.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { describeValue, isSpecObject, setOwnProperty } from 'openapi-spec';

type SchemaRecord = Record<string, unknown>;

/** One wrong value: where it is below its schema, and what is made of it */
interface KeywordProblem {
  readonly path: readonly string[];
  readonly message: string;
}

/** A schema with every wrong value taken out */
interface KeywordReading {
  /** A copy, one level deep */
  readonly schema: SchemaRecord;
  readonly problems: KeywordProblem[];
  /** The keywords left out, with the values the document wrote */
  readonly lost: SchemaRecord;
  /** Whether a list of `items` is right where the schema stands: JSON Schema had it up to 2019-09 */
  readonly tuples: boolean;
  /** Whether it accepts values the schema as written would refuse */
  loosened: boolean;
  /** Whether the `type` left out is a list that has `file`, the upload of Swagger 2.0 */
  isUpload: boolean;
}

const lostKeywords = new WeakMap<object, SchemaRecord>();

/** Notes the keywords the schema `converted` lost over a mistake in them or below them, with their values */
export function rememberLost(converted: object, lost: SchemaRecord): void {
  if (Object.keys(lost).length > 0) lostKeywords.set(converted, lost);
}

/** Notes that `copy` lost the keywords that `converted` did */
export function copyLost(converted: object, copy: object): void {
  rememberLost(copy, lostKeywords.get(converted) ?? {});
}

/**
 * `converted` with the keywords it lost over a mistake (`rememberLost`). How a
 * request is made is decided by these: a body is not split into inputs because
 * its `not` was wrong, as the properties it does not name could not be sent
 * then. What a cycle or a cut took from it is not here: that decides as it
 * does in a schema without a mistake.
 */
export function withLost(converted: object): SchemaRecord {
  const lost = lostKeywords.get(converted);
  return lost ? { ...converted, ...lost } : (converted as SchemaRecord);
}

interface Rule {
  /** What the value must be, in words */
  readonly expected: string;
  readonly holds: (value: unknown) => boolean;
  /** Keeps what it can of a wrong value; without it the keyword is left out */
  readonly mend?: (reading: KeywordReading, keyword: string, value: unknown) => void;
}

const TYPES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'];
/** `file` is the binary string of Swagger 2.0, which `toJsonSchema` converts */
const KNOWN_TYPES: ReadonlySet<unknown> = new Set([...TYPES, 'file']);

const EVALUATORS = ['unevaluatedProperties', 'unevaluatedItems'];

/**
 * The keywords that go with one that is left out. They apply to what that one
 * did not name, or read its result: with `properties` gone,
 * `additionalProperties: false` would refuse every property.
 */
const READERS: Readonly<Record<string, readonly string[]>> = {
  properties: ['additionalProperties', 'unevaluatedProperties'],
  patternProperties: ['additionalProperties', 'unevaluatedProperties'],
  prefixItems: ['items', 'unevaluatedItems'],
  items: ['additionalItems', 'unevaluatedItems'],
  additionalItems: ['unevaluatedItems'],
  contains: ['unevaluatedItems'],
  // Without it `contains` asks for one item, which the document may not have meant
  minContains: ['contains', 'unevaluatedItems'],
  if: ['then', 'else', ...EVALUATORS],
  then: EVALUATORS,
  else: EVALUATORS,
  allOf: EVALUATORS,
  anyOf: EVALUATORS,
  oneOf: EVALUATORS,
  dependentSchemas: EVALUATORS,
  dependencies: EVALUATORS,
  $ref: EVALUATORS,
  $dynamicRef: EVALUATORS,
};

/** Keywords that say something about a value without refusing any */
const ANNOTATIONS: ReadonlySet<string> = new Set([
  ...['$schema', '$id', '$anchor', '$dynamicAnchor', '$comment', 'title', 'description', 'examples'],
  ...['deprecated', 'readOnly', 'writeOnly', 'contentEncoding', 'contentMediaType', 'nullable'],
]);

const quoted = (keywords: readonly string[]): string => keywords.map((keyword) => `\`${keyword}\``).join(' and ');

const readersOf = (schema: SchemaRecord, keyword: string): string[] =>
  (READERS[keyword] ?? []).filter((reader) => schema[reader] !== undefined);

const mustBe = (keyword: string, found: string): string =>
  `\`${keyword}\` must be ${RULES.get(keyword)!.expected}, found ${found}`;

/** Moves the keywords `names` out of the schema */
function lose({ schema, lost }: KeywordReading, names: readonly string[]): void {
  for (const name of names) {
    // A map with two wrong names loses its keyword twice
    if (schema[name] !== undefined) lost[name] = schema[name];
    delete schema[name];
  }
}

function leaveOut(reading: KeywordReading, keyword: string, reason: string, path: readonly string[] = [keyword]): void {
  const { schema, problems } = reading;
  const readers = readersOf(schema, keyword);
  lose(reading, [keyword, ...readers]);
  if (!ANNOTATIONS.has(keyword)) reading.loosened = true;
  const consequence = readers.length === 0 ? 'it is left out' : `it is left out, and with it ${quoted(readers)}`;
  problems.push({ path, message: `${reason}; ${consequence}` });
}

/** The escape of a punctuation that means nothing in a regular expression, so it does nothing */
const NEEDLESS_ESCAPE = /^\\(?:[ !"#%&',:;<=>@_`~-]|[^\0-\x7f])$/;
/** The escape of many characters, which cannot be the end of a range (`[\w-.]`) */
const CLASS_ESCAPE = /^\\[dDsSwW]$/;
/**
 * One character of a pattern, however it is written. `\p{L}` and `\u{1F600}` are what the author means by them. What the
 * braces hold is what a name or a number can have, so no `]` is taken for a part of a character
 */
const PATTERN_CHARACTER = /\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|u\{[\da-fA-F]+\}|[pP]\{[\w=]*\}|c[A-Za-z]|[^])|[^]/g;
const PROPERTY_ESCAPE = /^\\[pP]\{/;
/** `{2}`, `{2,}` and `{2,3}` */
const COUNT = /\{\d+(?:,\d*)?\}/y;
/**
 * What a class holds before its first `]` when other languages read on after it: `[]a]`, `[^]]`, `[[:alpha:]]`, and a
 * class within a class (`[a-z&&[^b]c]` in Java, `[a-z-[aeiou]]` in .NET)
 */
const FOREIGN_CLASS = /(?:^|\[:\^?[a-z]+:)$|(?:&&|[^\\]-)\[[^]/;
/** `{,3}` and `{2, 3}`: a count in other languages, a text in JavaScript */
const FOREIGN_COUNT = /\{ ?(?:\d+ ?(?:, ?\d*)?|, ?\d+) ?\}/y;

function compiles(pattern: string, flags: string): boolean {
  try {
    return new RegExp(pattern, flags) instanceof RegExp;
  } catch {
    return false;
  }
}

/** The property escapes (`\p{L}`) that were compiled and are right. There are some thousands of them */
const properties = new Set<string>();

function isProperty(escape: string): boolean {
  if (properties.has(escape)) return true;
  const known = compiles(escape, 'u');
  if (known) properties.add(escape);
  return known;
}

/**
 * Whether `pattern` compiles with the `u` flag. An engine looks up all the
 * characters of a property for each escape it reads, which takes longer than
 * the rest of the pattern. Each is looked up once here, and `\d` stands in its
 * place: the two can be written in the same places.
 */
function compilesWithUnicode(pattern: string): boolean {
  let known = true;
  const lighter = pattern.replace(PATTERN_CHARACTER, (character) => {
    if (!PROPERTY_ESCAPE.test(character)) return character;
    known &&= isProperty(character);
    return '\\d';
  });
  return known && compiles(lighter, 'u');
}

/**
 * `pattern` as a validator can compile it, or `undefined` when it cannot be
 * said that way. OpenAPI 3.0 asks for the regular expressions of ECMA-262 5.1,
 * where any punctuation can be escaped (`\-`, `\:`). JSON Schema and its
 * validators compile with the `u` flag, which refuses an escape that does
 * nothing. Dropping its backslash changes nothing else. It also refuses a `-`
 * beside a `\w` in a class, where it can only be the character: there the
 * backslash is added (`[\w-.]` is `[\w\-.]`). So it is for a `{`, a `}` and a
 * `]` that stand for themselves (`^{a}$` is `^\{a\}$`). An escaped letter
 * (`\Z`) is no needless escape: the author means what it is in another
 * language, not the letter. The same goes for `{,3}`, `[^]]` and `[[:alpha:]]`.
 */
export function unicodePattern(pattern: string): string | undefined {
  if (compilesWithUnicode(pattern)) return pattern;
  if (!compiles(pattern, '')) return undefined;
  const characters = pattern.match(PATTERN_CHARACTER) as string[];
  const written: string[] = [];
  let foreignClass = false;
  for (let index = 0, at = 0; index < characters.length; index++) {
    const character = characters[index];
    if (character === '[') {
      const end = characters.indexOf(']', index);
      /* c8 ignore next -- a pattern that compiles closes its classes; if this reading ever differs, the pattern is left out */
      if (end === -1) return undefined;
      const content = characters.slice(index + 1, end);
      at += content.join('').length + 2;
      const negation = content[0] === '^' ? (content.shift() as string) : '';
      // `[a-z[0-9]]`: two classes that end together. `[[]` and `[^[\]]` hold a bracket
      const nested = characters[end + 1] === ']' && content.slice(0, -1).includes('[');
      foreignClass ||= nested || FOREIGN_CLASS.test(content.join(''));
      written.push('[', negation, classContent(content), ']');
      index = end;
      continue;
    }
    if (character === ']' && foreignClass) return undefined;
    const count = character === '{' ? matchAt(COUNT, pattern, at) : undefined;
    if (character === '{' && count === undefined && matchAt(FOREIGN_COUNT, pattern, at) !== undefined) return undefined;
    written.push(count ?? (/^[{}\]]$/.test(character) ? `\\${character}` : plain(character)));
    at += (count ?? character).length;
    if (count !== undefined) index += count.length - 1;
  }
  const rewritten = written.join('');
  return compilesWithUnicode(rewritten) ? rewritten : undefined;
}

/** The names of a map of patterns, and each as a validator can compile it (`unicodePattern`) */
interface Patterns {
  readonly names: readonly string[];
  readonly patterns: ReadonlyArray<string | undefined>;
}

/**
 * The patterns of the maps that were read, by the map. A schema is read again
 * for every tool that has it, and to compile a pattern takes longer than all
 * else that is done with a name.
 */
const patternsOfMaps = new WeakMap<object, Patterns>();

function patternsOf(map: SchemaRecord): Patterns {
  const names = Object.keys(map);
  const known = patternsOfMaps.get(map);
  // The one who owns the map can have changed it since
  if (known?.names.length === names.length && names.every((name, index) => name === known.names[index])) return known;
  const read = { names, patterns: names.map((name) => unicodePattern(name)) };
  patternsOfMaps.set(map, read);
  return read;
}

/** Whether a validator can compile every name of `map` as it is */
const hasPatterns = (map: SchemaRecord): boolean => {
  const { names, patterns } = patternsOf(map);
  return names.every((name, index) => name === patterns[index]);
};

/** What the sticky `expression` finds in `text` at the place `at` */
function matchAt(expression: RegExp, text: string, at: number): string | undefined {
  expression.lastIndex = at;
  return expression.exec(text)?.[0];
}

const plain = (character: string): string => (NEEDLESS_ESCAPE.test(character) ? character.slice(1) : character);

/** The characters of a class (`[...]`) as the `u` flag takes them: a `-` that is no range gets a backslash */
function classContent(characters: readonly string[]): string {
  const single = (character: string): string => (/^\\?-$/.test(character) ? '\\-' : plain(character));
  const written: string[] = [];
  for (let index = 0; index < characters.length; index++) {
    const [first, dash, last] = characters.slice(index, index + 3);
    written.push(single(first));
    if (dash !== '-' || last === undefined) continue;
    written.push(CLASS_ESCAPE.test(first) || CLASS_ESCAPE.test(last) ? '\\-' : '-', single(last));
    index += 2;
  }
  return written.join('');
}

const isString = (value: unknown): boolean => typeof value === 'string';
const isBoolean = (value: unknown): boolean => typeof value === 'boolean';
const isNumber = (value: unknown): boolean => Number.isFinite(value);
const isSchema = (value: unknown): boolean => isBoolean(value) || isSpecObject(value);
const isFilledList = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
const areNames = (value: unknown): boolean =>
  Array.isArray(value) && value.every(isString) && new Set(value).size === value.length;
const isMapOf = (holds: (value: unknown) => boolean, value: unknown): boolean =>
  isSpecObject(value) && Object.values(value).every(holds);
const isMatch = (pattern: RegExp, value: unknown): boolean => typeof value === 'string' && pattern.test(value);

/** Takes the entries that are no name, and those there twice, out of a list of names */
function keepNames(reading: KeywordReading, keyword: string, value: unknown): void {
  if (!Array.isArray(value)) return leaveOut(reading, keyword, mustBe(keyword, describeValue(value)));
  const kept = new Set<unknown>();
  reading.schema[keyword] = value.filter((entry, index) => {
    if (isString(entry) && !kept.has(entry)) return kept.add(entry);
    const found = isString(entry) ? `${describeValue(entry)} again` : describeValue(entry);
    reading.problems.push({
      path: [keyword, String(index)],
      message: `${mustBe(keyword, found)}; this entry is left out`,
    });
    if (!isString(entry)) reading.loosened = true;
    return false;
  });
}

/** A `type` list naming one twice is said once; a list with an unknown name says nothing a validator can read */
function mendType(reading: KeywordReading, keyword: string, value: unknown): void {
  const wrong = Array.isArray(value) ? value.findIndex((name) => !KNOWN_TYPES.has(name)) : -1;
  if (wrong !== -1) {
    const names = value as unknown[];
    reading.isUpload = names.includes('file');
    leaveOut(reading, keyword, mustBe(keyword, describeValue(names[wrong])), [keyword, String(wrong)]);
  } else if (isFilledList(value)) keepNames(reading, keyword, value);
  else leaveOut(reading, keyword, mustBe(keyword, foundValue(value)));
}

/** An empty `enum` is allowed, if unwise, but Ajv does not compile it */
function mendEnum(reading: KeywordReading, keyword: string, value: unknown): void {
  const isEmpty = Array.isArray(value);
  const reason = '`enum` is an empty list, which no value can match and a validator can refuse';
  leaveOut(reading, keyword, isEmpty ? reason : mustBe(keyword, describeValue(value)));
}

/** A `$dynamicRef` can lead to another document, but nothing in a tool says where that one is */
function mendDynamicRef(reading: KeywordReading, keyword: string, value: unknown): void {
  const reason = `\`$dynamicRef\` leads out of its schema, to ${describeValue(value)}, where a validator of the tool cannot follow it`;
  leaveOut(reading, keyword, isString(value) ? reason : mustBe(keyword, describeValue(value)));
}

function mendPattern(reading: KeywordReading, keyword: string, value: unknown): void {
  const pattern = typeof value === 'string' ? unicodePattern(value) : undefined;
  if (pattern === undefined) leaveOut(reading, keyword, mustBe(keyword, describeValue(value)));
  else reading.schema[keyword] = pattern;
}

/**
 * The names of `patternProperties` are patterns too. One that is left out can
 * no longer keep a property from the keywords that read it. The map stays,
 * also when no name is left: it says that there are properties without a name.
 */
function mendPatternProperties(reading: KeywordReading, keyword: string, value: unknown): void {
  if (!isSpecObject(value)) return leaveOut(reading, keyword, mustBe(keyword, describeValue(value)));
  const kept: SchemaRecord = {};
  const { names, patterns } = patternsOf(value);
  for (const [index, name] of names.entries()) {
    const pattern = patterns[index];
    // Two names can say the same pattern: `a\-b` and `a-b`
    const taken = pattern !== name && (Object.hasOwn(value, String(pattern)) || Object.hasOwn(kept, String(pattern)));
    if (pattern === undefined || taken)
      leaveOut(reading, keyword, mustBe(keyword, describeValue(name)), [keyword, name]);
    else setOwnProperty(kept, pattern, value[name]);
  }
  reading.schema[keyword] = kept;
}

/**
 * `items` as a list gives each position its schema (JSON Schema up to
 * 2019-09, OpenAPI 3.0 never). JSON Schema 2020-12 calls that `prefixItems`,
 * and a validator refuses the list. `additionalItems`, for the items after
 * them, would be `items` now, which an older validator reads as every item.
 */
function mendTuple(reading: KeywordReading, keyword: string, value: unknown): void {
  const { schema, problems } = reading;
  if (!isFilledList(value) || schema['prefixItems'] !== undefined) {
    return leaveOut(reading, keyword, mustBe(keyword, foundValue(value)));
  }
  // Without `additionalItems`, `unevaluatedItems: false` would refuse the items it allowed
  const readers = schema['additionalItems'] === undefined ? [] : readersOf(schema, keyword);
  lose(reading, readers);
  delete schema[keyword];
  schema['prefixItems'] = value;
  if (readers.length > 0) reading.loosened = true;
  const consequence = readers.length > 0 ? `, and ${quoted(readers)} left out` : '';
  const reason = reading.tuples ? 'A list of `items`' : `${mustBe(keyword, 'an array')}; it`;
  if (reading.tuples && readers.length === 0) return;
  problems.push({ path: [keyword], message: `${reason} is read as \`prefixItems\`${consequence}` });
}

/** An empty array is described as one: that is what is wrong with it */
const foundValue = (value: unknown): string =>
  Array.isArray(value) && value.length === 0 ? 'an empty array' : describeValue(value);

const same = (rule: Rule, ...keywords: string[]): Array<[string, Rule]> => keywords.map((keyword) => [keyword, rule]);

const RULES: ReadonlyMap<string, Rule> = new Map([
  ...same(
    {
      // In quotes, as `null` is also what an empty `type:` in YAML is
      expected: `one of ${TYPES.map((name) => `"${name}"`).join(', ')}, or a list of them, each once`,
      holds: (value) =>
        KNOWN_TYPES.has(value) ||
        (isFilledList(value) && areNames(value) && (value as string[]).every((name) => KNOWN_TYPES.has(name))),
      mend: mendType,
    },
    'type',
  ),
  ...same({ expected: 'a list of property names, each once', holds: areNames, mend: keepNames }, 'required'),
  ...same(
    { expected: 'a map of property names to lists of property names', holds: (value) => isMapOf(areNames, value) },
    'dependentRequired',
  ),
  ...same(
    {
      expected: 'a map of property names to schemas or lists of property names',
      holds: (value) => isMapOf((entry) => !Array.isArray(entry) || areNames(entry), value),
    },
    'dependencies',
  ),
  ...same({ expected: 'a list of values', holds: isFilledList, mend: mendEnum }, 'enum'),
  ...same({ expected: 'a list', holds: Array.isArray }, 'examples'),
  ...same(
    {
      expected: 'a regular expression a validator can compile (JSON Schema reads it with the `u` flag)',
      holds: (value) => typeof value === 'string' && compilesWithUnicode(value),
      mend: mendPattern,
    },
    'pattern',
  ),
  ...same(
    { expected: 'a string', holds: isString },
    ...['$comment', '$ref', '$schema', 'contentEncoding', 'contentMediaType', 'description', 'format', 'title'],
  ),
  ...same({ expected: 'a URI without a fragment', holds: (value) => isMatch(/^[^#]*#?$/, value) }, '$id'),
  ...same(
    {
      expected: 'a name of letters, digits, `-`, `.` and `_` that starts with a letter or `_`',
      holds: (value) => isMatch(/^[A-Za-z_][-\w.]*$/, value),
    },
    ...['$anchor', '$dynamicAnchor'],
  ),
  ...same({ expected: 'a string', holds: (value) => isMatch(/^#/, value), mend: mendDynamicRef }, '$dynamicRef'),
  ...same(
    { expected: 'true or false', holds: isBoolean },
    'deprecated',
    'nullable',
    'readOnly',
    'uniqueItems',
    'writeOnly',
  ),
  ...same({ expected: 'a number', holds: isNumber }, 'maximum', 'minimum'),
  // `true` and `false` are the form of OpenAPI 3.0, which `toJsonSchema` converts
  ...same(
    { expected: 'a number', holds: (value) => isNumber(value) || isBoolean(value) },
    'exclusiveMaximum',
    'exclusiveMinimum',
  ),
  ...same({ expected: 'a number above 0', holds: (value) => isNumber(value) && (value as number) > 0 }, 'multipleOf'),
  ...same(
    { expected: 'a whole number, 0 or more', holds: (value) => Number.isInteger(value) && (value as number) >= 0 },
    ...[
      'maxContains',
      'maxItems',
      'maxLength',
      'maxProperties',
      'minContains',
      'minItems',
      'minLength',
      'minProperties',
    ],
  ),
  // The schemas in the lists and maps are read one by one: a wrong one is `{}`, and the others stay
  ...same({ expected: 'a list of at least one schema', holds: isFilledList }, 'allOf', 'anyOf', 'oneOf', 'prefixItems'),
  ...same(
    { expected: 'a map of names to schemas', holds: isSpecObject },
    'properties',
    '$defs',
    'definitions',
    'dependentSchemas',
  ),
  ...same(
    {
      expected:
        'a map of regular expressions a validator can compile (JSON Schema reads them with the `u` flag) to schemas',
      holds: (value) => isSpecObject(value) && hasPatterns(value),
      mend: mendPatternProperties,
    },
    'patternProperties',
  ),
  // Here `{}`, as read elsewhere for what is no schema, would refuse values (`not`) or ask for one (`contains`)
  ...same(
    { expected: 'a schema (an object or a boolean)', holds: isSchema },
    ...['not', 'contains', 'propertyNames', 'if', 'then', 'else', 'contentSchema', 'additionalItems'],
    ...EVALUATORS,
  ),
  // What else is no schema is read as `{}`
  ...same(
    { expected: 'one schema (an object or a boolean)', holds: (value) => !Array.isArray(value), mend: mendTuple },
    'items',
  ),
]);

/** Whether `readKeywords` knows what the value of `keyword` must be */
export const hasRule = (keyword: string): boolean => RULES.has(keyword);

/**
 * What is wrong with the values of `schema`'s own keywords, and the schema
 * without it; `undefined` when nothing is. The schemas inside it are not read.
 * `tuples` says that a list of `items` is right there (`KeywordReading.tuples`).
 */
export function readKeywords(schema: object, tuples = false): KeywordReading | undefined {
  let reading: KeywordReading | undefined;
  for (const keyword of Object.keys(schema)) {
    const rule = RULES.get(keyword);
    if (rule === undefined) continue;
    const value = (schema as SchemaRecord)[keyword];
    if (value === undefined || rule.holds(value)) continue;
    reading ??= { schema: { ...schema }, problems: [], lost: {}, tuples, loosened: false, isUpload: false };
    if (rule.mend) rule.mend(reading, keyword, value);
    else leaveOut(reading, keyword, mustBe(keyword, foundValue(value)));
  }
  return reading;
}
