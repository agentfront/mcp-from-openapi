import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import { readKeywords, unicodePattern } from '../schema-keywords';
import { toJsonSchema } from '../types';

const ajv2020 = new Ajv2020({ strict: false, validateFormats: false });

/** The keywords read, as the converted schema has them */
const convert = (schema: unknown) => toJsonSchema(schema as object) as Record<string, unknown>;
const problemsOf = (schema: object) =>
  (readKeywords(schema)?.problems ?? []).map(({ path, message }) => `${path.join('/')}: ${message}`);

/** The official SDKs refuse a schema they cannot compile, with the whole tool list */
function expectUsable(schema: unknown): void {
  expect(ajv2020.validateSchema(schema as object)).toBe(true);
  new Ajv2020({ strict: false, validateFormats: false }).compile(schema as object);
  new Ajv({ strict: false, validateFormats: false, validateSchema: false }).compile(schema as object);
}

const COUNTS = [
  'maxContains',
  'maxItems',
  'maxLength',
  'maxProperties',
  'minContains',
  'minItems',
  'minLength',
  'minProperties',
];
const same = (keywords: string[], good: unknown[], wrong: unknown[]): Array<[string, unknown[], unknown[]]> =>
  keywords.map((keyword) => [keyword, good, wrong]);

/** Each keyword with values JSON Schema 2020-12 allows, and others it does not */
const VALUES: Array<[string, unknown[], unknown[]]> = [
  [
    'type',
    ['string', 'null', ['integer', 'null']],
    ['int', 'String', 'any', null, 5, [], ['string', 'date'], ['string', null], {}],
  ],
  ['required', [[], ['a', 'b']], [true, 'a', null, { a: true }]],
  ['dependentRequired', [{}, { a: ['b'] }], [['a'], { a: 'b' }, { a: ['b', 'b'] }]],
  ['dependencies', [{}, { a: ['b'], c: { type: 'string' }, d: true }], ['a', null, { a: [5] }]],
  ['enum', [[null], ['a', 1]], ['a', null, { a: 1 }]],
  ['examples', [[], ['a']], ['a', { a: { value: 1 } }]],
  ['pattern', ['^a+$', '\\d{3}', '\\p{L}'], [5, null]],
  ...same(
    ['$comment', 'contentEncoding', 'contentMediaType', 'description', 'format', 'title'],
    ['', 'a'],
    [null, 5, ['a']],
  ),
  ['$id', ['https://example.com/a', 'a', 'https://example.com/a#'], [5, 'https://example.com/a#b', '#a']],
  ...same(['$anchor', '$dynamicAnchor'], ['a', '_b-1.c'], [5, '', '#a', '1a', 'a b']),
  ...same(['deprecated', 'readOnly', 'uniqueItems', 'writeOnly'], [true, false], ['true', 1, null]),
  ...same(['maximum', 'minimum'], [0, -1.5], ['10', null, [1]]),
  ...same(['exclusiveMaximum', 'exclusiveMinimum'], [0, -1.5], ['10', null]),
  ['multipleOf', [0.01, 5], [0, -1, '5']],
  ...same(COUNTS, [0, 3], [-1, 1.5, '3', null]),
  ...same(['allOf', 'anyOf', 'oneOf', 'prefixItems'], [[{}], [true, { type: 'string' }]], [[], {}, null, 'a']),
  ...same(
    ['properties', '$defs', 'dependentSchemas', 'patternProperties'],
    [{}, { a: {}, b: true }],
    [null, 'a', [], 5],
  ),
  ...same(
    ['not', 'contains', 'propertyNames', 'if', 'then', 'else', 'contentSchema'],
    [true, false, {}],
    [null, 'a', [], 1],
  ),
  ...same(['unevaluatedItems', 'unevaluatedProperties'], [true, false, {}], ['false', null, 0]),
];

describe('readKeywords (issue #115)', () => {
  it.each(VALUES)('knows the values of `%s` as JSON Schema 2020-12 does', (keyword, good, wrong) => {
    for (const value of good) {
      expect(ajv2020.validateSchema({ [keyword]: value })).toBe(true);
      expect(readKeywords({ [keyword]: value })).toBeUndefined();
      expectUsable(convert({ [keyword]: value }));
    }
    for (const value of wrong) {
      expect(ajv2020.validateSchema({ [keyword]: value })).toBe(false);
      expect(problemsOf({ [keyword]: value })).toEqual([
        expect.stringMatching(/: `.*` must be .*, found .*; it is left out$/),
      ]);
      expect(convert({ title: 'kept', [keyword]: value })).toEqual(keyword === 'title' ? {} : { title: 'kept' });
    }
  });

  it('takes the forms of OpenAPI 3.0 and Swagger 2.0 that conversion reads', () => {
    for (const schema of [
      { type: 'file' },
      { type: ['file', 'null'] },
      { nullable: true },
      { exclusiveMinimum: true, minimum: 1 },
      { exclusiveMaximum: false, maximum: 1 },
    ]) {
      expect(readKeywords(schema)).toBeUndefined();
      expectUsable(convert(schema));
    }
  });

  it('says what a value must be, what it is, and what is made of it', () => {
    expect(
      problemsOf({
        type: 'int',
        nullable: 'yes',
        enum: 'a',
        maximum: Infinity,
        $ref: 5,
        $dynamicRef: 7,
        $schema: 7,
        additionalItems: 'x',
        definitions: [],
      }),
    ).toEqual([
      'type: `type` must be one of "array", "boolean", "integer", "null", "number", "object", "string", or a list of them, each once, found "int"; it is left out',
      'nullable: `nullable` must be true or false, found "yes"; it is left out',
      'enum: `enum` must be a list of values, found "a"; it is left out',
      'maximum: `maximum` must be a number, found Infinity; it is left out',
      '$ref: `$ref` must be a string, found 5; it is left out',
      '$dynamicRef: `$dynamicRef` must be a string, found 7; it is left out',
      '$schema: `$schema` must be a string, found 7; it is left out',
      'additionalItems: `additionalItems` must be a schema (an object or a boolean), found "x"; it is left out',
      'definitions: `definitions` must be a map of names to schemas, found an empty array; it is left out',
    ]);
  });

  it('does not call a value wrong that is allowed, and only of no use in a tool', () => {
    for (const [schema, message] of [
      [
        { enum: [] },
        'enum: `enum` is an empty list, which no value can match and a validator can refuse; it is left out',
      ],
      [
        { $dynamicRef: 'https://example.com/tree#node', unevaluatedItems: false },
        '$dynamicRef: `$dynamicRef` leads out of its schema, to "https://example.com/tree#node", where a validator of the tool cannot follow it; it is left out, and with it `unevaluatedItems`',
      ],
    ] as const) {
      expect(ajv2020.validateSchema(schema)).toBe(true);
      expect(problemsOf(schema)).toEqual([message]);
      expect(convert(schema)).toEqual({});
    }
    expect(convert({ $dynamicRef: '#node' })).toEqual({ $dynamicRef: '#node' });
  });

  it('reads a list of names as long as a document can make it', () => {
    const names = Array.from({ length: 200_000 }, (_, index) => `p${index}`);
    expect(convert({ required: [...names, 'p0'] })).toEqual({ required: names });
  });

  it('reads the schemas of `dependencies` like all others, and leaves its lists of names', () => {
    const schema = {
      dependencies: { a: { type: 'int' }, b: ['c'], c: { type: 'string', nullable: true }, d: true },
      unevaluatedProperties: false,
    };
    const result = convert(schema);
    // `a` accepts more now, so the document's `unevaluatedProperties` could refuse what it let through
    expect(result).toEqual({ dependencies: { a: {}, b: ['c'], c: { type: ['string', 'null'] }, d: {} } });
    expectUsable(result);
    expect(convert({ dependencies: { b: ['c'] }, unevaluatedProperties: false })).toEqual({
      dependencies: { b: ['c'] },
      unevaluatedProperties: false,
    });
  });

  it('keeps the names of a list that are names, each once', () => {
    const required = ['a', 5, 'b', 'a', null];
    const entry = '`required` must be a list of property names, each once, found';
    expect(convert({ required })).toEqual({ required: ['a', 'b'] });
    expect(problemsOf({ required })).toEqual([
      `required/1: ${entry} 5; this entry is left out`,
      `required/3: ${entry} "a" again; this entry is left out`,
      `required/4: ${entry} null; this entry is left out`,
    ]);
    expect(convert({ type: ['string', 'null', 'string'] })).toEqual({ type: ['string', 'null'] });
    expect(problemsOf({ type: ['string', 'null', 'string'] })).toEqual([
      expect.stringContaining('found "string" again'),
    ]);
    // `type: [string, null]` in YAML: without the `null`, the list would refuse one
    expect(problemsOf({ type: ['string', null] })).toEqual([
      expect.stringMatching(/^type\/1: .* found null; it is left out$/),
    ]);
  });

  it('is not changed, nor is the schema it is given', () => {
    const schema = { type: 'int', required: ['a', 'a'], properties: { a: { type: 'float' } } };
    const before = structuredClone(schema);
    convert(schema);
    expect(schema).toEqual(before);
  });

  it.each<[object, string[]]>([
    [
      { properties: 5, additionalProperties: false, unevaluatedProperties: false },
      ['additionalProperties', 'unevaluatedProperties'],
    ],
    [{ patternProperties: 5, additionalProperties: false }, ['additionalProperties']],
    [{ additionalItems: 5, unevaluatedItems: false }, ['unevaluatedItems']],
    [{ prefixItems: [], items: false }, ['items']],
    [{ contains: 5, unevaluatedItems: false }, ['unevaluatedItems']],
    [{ contains: { type: 'string' }, minContains: '0' }, ['contains']],
    [{ if: 5, then: { type: 'string' }, else: false }, ['then', 'else']],
    [{ allOf: {}, unevaluatedProperties: false }, ['unevaluatedProperties']],
  ])('leaves out what reads a keyword that is left out: %j', (schema, readers) => {
    expect(convert(schema)).toEqual({});
    expect(problemsOf(schema)[0]).toMatch(
      new RegExp(`it is left out, and with it ${readers.map((name) => `\`${name}\``).join(' and ')}$`),
    );
  });

  it('accepts what the document accepts, whatever is around the keyword left out', () => {
    // `{ type: 'int' }` accepts everything now, so its `not` would refuse everything
    expect(convert({ type: 'object', not: { type: 'int' } })).toEqual({ type: 'object' });
    expect(convert({ if: { required: true }, then: false })).toEqual({});
    expect(convert({ oneOf: [{ type: 'string' }, { type: 'int' }] })).toEqual({ anyOf: [{ type: 'string' }, {}] });
    // A text says nothing about a value: these keep their meaning
    expect(
      convert({
        oneOf: [
          { type: 'string', description: null },
          { type: 'null', title: 5 },
        ],
      }),
    ).toEqual({
      oneOf: [{ type: 'string' }, { type: 'null' }],
    });
    expect(convert({ not: { required: ['a', 'a'] } })).toEqual({ not: { required: ['a'] } });
  });

  describe('a list of `items`', () => {
    it('is `prefixItems`, as JSON Schema 2020-12 calls it', () => {
      const schema = { type: 'array', items: [{ type: 'string' }, { type: 'integer', nullable: true }] };
      const result = convert(schema);
      expect(result).toEqual({ type: 'array', prefixItems: [{ type: 'string' }, { type: ['integer', 'null'] }] });
      expectUsable(result);
      expect(ajv2020.validate(result, ['a', null])).toBe(true);
      expect(ajv2020.validate(result, [1])).toBe(false);
      expect(problemsOf(schema)).toEqual([
        'items: `items` must be one schema (an object or a boolean), found an array; it is read as `prefixItems`',
      ]);
    });

    it('takes `unevaluatedItems` along with `additionalItems`: it would refuse the items that one allowed', () => {
      const tuple = { items: [{ type: 'string' }], unevaluatedItems: false };
      expect(convert(tuple)).toEqual({ prefixItems: [{ type: 'string' }], unevaluatedItems: false });
      expect(convert({ ...tuple, additionalItems: { type: 'number' } })).toEqual({ prefixItems: [{ type: 'string' }] });
      expect(problemsOf({ ...tuple, additionalItems: true })).toEqual([
        expect.stringMatching(/`prefixItems`, and `additionalItems` and `unevaluatedItems` left out$/),
      ]);
    });

    it('loses `additionalItems`, which older validators would read as every item', () => {
      const schema = { items: [{ type: 'string' }], additionalItems: false };
      expect(convert(schema)).toEqual({ prefixItems: [{ type: 'string' }] });
      expect(problemsOf(schema)).toEqual([expect.stringMatching(/`prefixItems`, and `additionalItems` left out$/)]);
      expect(convert({ not: schema })).toEqual({});
    });

    it('is no mistake in a document of an older dialect, which can still lose what follows it', () => {
      const items = [{ type: 'string' }];
      expect(readKeywords({ items }, true)).toMatchObject({ schema: { prefixItems: items }, problems: [] });
      expect(readKeywords({ items, additionalItems: false }, true)?.problems).toEqual([
        { path: ['items'], message: 'A list of `items` is read as `prefixItems`, and `additionalItems` left out' },
      ]);
    });

    it.each([[{ items: [] }], [{ items: [{ type: 'string' }], prefixItems: [{ type: 'number' }] }]])(
      'is left out of %j',
      (schema) => {
        expect(convert(schema)).not.toHaveProperty('items');
        expect(problemsOf(schema)).toEqual([expect.stringMatching(/^items: .* it is left out$/)]);
      },
    );
  });
});

describe('a pattern that only the `u` flag refuses (issue #115)', () => {
  it.each([
    ['^\\d{3}\\-\\d{4}$', '^\\d{3}-\\d{4}$'],
    ['^[a-zA-Z0-9_\\-\\:]+$', '^[a-zA-Z0-9_\\-:]+$'],
    ['[a\\-z]\\-[a\\-z\\_]', '[a\\-z]-[a\\-z_]'],
    ['\\ \\!\\"\\#\\%\\&\\\'\\,\\:\\;\\<\\=\\>\\@\\_\\`\\~\\-', ' !"#%&\',:;<=>@_`~-'],
    ['\\\\\\-', '\\\\-'],
    ['\\p{L}\\-', '\\p{L}-'],
    ['a\\,{2,3}', 'a,{2,3}'],
    // A `-` beside a `\w` is no range: without the flag it is read as the character
    ['^[\\w-\\.]+$', '^[\\w\\-\\.]+$'],
    ['[a-\\d]', '[a\\-\\d]'],
    ['[\\w-a-z]', '[\\w\\-a\\-z]'],
    ['[\\w--a]', '[\\w\\-\\-a]'],
    ['[^-\\W]\\-[+-\\x2d-]', '[^\\-\\W]-[+-\\x2d\\-]'],
    // A `{`, a `}` and a `]` that stand for themselves
    ['^{a}$', '^\\{a\\}$'],
    ['^{[0-9a-f-]{36}}$', '^\\{[0-9a-f\\-]{36}\\}$'],
    ['^a]$', '^a\\]$'],
    ['a{2\\,3}', 'a\\{2,3\\}'],
    ['{a{2,}{b{1,2}}', '\\{a{2,}\\{b{1,2}\\}'],
    ['[{}]{', '[{}]\\{'],
    // A bracket in a class is a character, not a class of its own
    ['\\[[^[\\]]*]', '\\[[^[\\]]*\\]'],
    ['^[[]\\w+]$', '^[[]\\w+\\]$'],
    // The backslash before a letter that is not ASCII does nothing
    ['^\\£\\d+[\\é\\ü]$', '^£\\d+[éü]$'],
    ['\\u{61}\\p{L}{', '\\u{61}\\p{L}\\{'],
  ])('%s is written %s', (pattern, written) => {
    expect(unicodePattern(pattern)).toBe(written);
    expect(() => new RegExp(pattern, 'u')).toThrow();
    expect(() => new RegExp(written, 'u')).not.toThrow();
    expect(readKeywords({ pattern })).toMatchObject({ schema: { pattern: written }, problems: [], loosened: false });
  });

  it('matches the same texts', () => {
    const texts = [
      '{a}',
      '{ab}',
      'a]',
      'a{2,3}',
      '{}',
      '[]',
      '{',
      '}',
      '555-1234',
      '5551234',
      'a-z',
      'a',
      '-',
      'b',
      ':',
      '_',
      ' ',
      '[',
      ']',
      '\\-',
      '{2,3}',
      'a--',
      'z-',
    ];
    for (const pattern of [
      '^\\d{3}\\-\\d{4}$',
      '^[a\\-z]\\-$',
      '^[\\]\\-]\\-?$',
      '[^a\\:]',
      '^\\[\\_\\]$',
      '^a\\-{2}$',
      '^[[\\:]$',
      '^[\\w-\\:]$',
      '^[^\\w-z-]$',
      '^[+--\\d]$',
      '^[\\w--a]$',
      '^{a}$',
      '^{\\w{1,2}}$',
      '^{?[a-z]]?}?$',
      '^a{2\\,3}$',
      '^{}$|^\\[]$',
      '^[{}]{1}}?$|^{$',
      '^[^][^]}$',
    ]) {
      const written = new RegExp(unicodePattern(pattern)!, 'u');
      for (const text of texts)
        expect([pattern, text, written.test(text)]).toEqual([pattern, text, new RegExp(pattern).test(text)]);
    }
  });

  it('is read in no more time than its length takes', () => {
    expect(unicodePattern(`\\-{${'1'.repeat(200_000)}`)).toBe(`-\\{${'1'.repeat(200_000)}`);
    expect(unicodePattern(`\\-${'{1'.repeat(100_000)}`)).toBe(`-${'\\{1'.repeat(100_000)}`);
    expect(unicodePattern(`\\-${'['.repeat(200_000)}`)).toBeUndefined();
    expect(unicodePattern(`[${'[:a'.repeat(100_000)}]x]`)).toBe(`[${'[:a'.repeat(100_000)}]x\\]`);
    expect(unicodePattern(`[\\w-${'\\:'.repeat(100_000)}]`)).toBe(`[\\w\\-${':'.repeat(100_000)}]`);
  });

  it('is read as the engine reads it where it names a property of characters', () => {
    const properties = ['\\p{L}', '\\P{Lu}', '\\p{Script=Greek}', '\\p{Nope}', '\\p{}', '\\p{L', '\\p', '\\\\p{L}'];
    const patterns = properties.flatMap((property) => [
      property,
      `^[${property}\\d_]+$`,
      `[${property}-z]`,
      `[a-${property}]`,
      `[^${property}]{2}${property}?`,
      `(?<=${property})${property}{1,3}`,
    ]);
    const compiles = (pattern: string) => {
      try {
        return new RegExp(pattern, 'u') instanceof RegExp;
      } catch {
        return false;
      }
    };
    for (const pattern of patterns) {
      const known = compiles(pattern);
      expect([pattern, unicodePattern(pattern) === pattern]).toEqual([pattern, known]);
      expect([pattern, readKeywords({ pattern }) === undefined]).toEqual([pattern, known]);
    }
  });

  it.each(['^a+$', '\\d', '[a\\-z]', '\\/\\.\\{', '\\p{L}', ''])('%s is not touched', (pattern) => {
    expect(unicodePattern(pattern)).toBe(pattern);
    expect(readKeywords({ pattern })).toBeUndefined();
  });

  // A letter means something in another language (`\Z`, the end); the others would mean something else without the backslash
  it.each([
    ...['[a', '(?i)a', '\\Z\\-', '\\-\\1', '\\Z{'],
    // A count and a class that end elsewhere in another language
    ...['^a{,3}$', '^a{2, 3}$', '^a{ 2 }$', '[[:alpha:]]', '[[:^digit:]_]', '^\\[[^]]*\\]$', '[]a]'],
    ...['^[a-z&&[^aeiou]]+$', '^[a-z&&[^b]c]+$', '^[a-z-[aeiou]]+$', '^[a-zA-Z0-9[_-]]+$'],
  ])('%s is left out', (pattern) => {
    expect(unicodePattern(pattern)).toBeUndefined();
    expect(convert({ type: 'string', pattern })).toEqual({ type: 'string' });
    expect(problemsOf({ pattern })).toEqual([
      `pattern: \`pattern\` must be a regular expression a validator can compile (JSON Schema reads it with the \`u\` flag), found ${JSON.stringify(pattern)}; it is left out`,
    ]);
  });

  it('is read the same way as a name of `patternProperties`', () => {
    const text = { type: 'string' };
    const patternProperties = { '^x\\-': text, '^y': text, '(': text };
    expect(convert({ patternProperties, additionalProperties: false })).toEqual({
      patternProperties: { '^x-': text, '^y': text },
    });
    // The map stays when it is empty: there are properties it cannot name any more
    expect(convert({ patternProperties: { '(': text }, additionalProperties: false })).toEqual({
      patternProperties: {},
    });
    expect(problemsOf({ patternProperties })).toEqual([
      expect.stringMatching(
        /^patternProperties\/\(: `patternProperties` must be a map of regular expressions .*, found "\("; it is left out$/,
      ),
    ]);
    expect(convert({ patternProperties: { '^x\\-': text }, additionalProperties: false })).toEqual({
      patternProperties: { '^x-': text },
      additionalProperties: false,
    });
  });

  it('is read once as a name of a map, however many schemas have that map', () => {
    const patternProperties: Record<string, object> = {};
    for (let index = 0; index < 3_000; index++) patternProperties[`(${index}`] = {};
    const timeOf = (count: number): number => {
      const started = process.cpuUsage();
      for (let read = 0; read < count; read++) expect(problemsOf({ patternProperties })).toHaveLength(3_000);
      const { user, system } = process.cpuUsage(started);
      return user + system;
    };
    const first = timeOf(1);
    expect(timeOf(60)).toBeLessThan(30 * first);
  });

  it('is read again when its map was changed', () => {
    const patternProperties: Record<string, object> = { '(': {}, a: {} };
    expect(convert({ patternProperties })).toEqual({ patternProperties: { a: {} } });
    delete patternProperties['('];
    expect(problemsOf({ patternProperties })).toEqual([]);
    delete patternProperties['a'];
    patternProperties['[b'] = {};
    expect(convert({ patternProperties })).toEqual({ patternProperties: {} });
  });

  it('is left out where it says what another name says', () => {
    expect(convert({ patternProperties: { '\\-\\:': {}, '\\-:': { type: 'null' } } })).toEqual({
      patternProperties: { '-:': {} },
    });
    expect(convert({ patternProperties: { 'a\\-': {}, 'a-': { type: 'null' } } })).toEqual({
      patternProperties: { 'a-': { type: 'null' } },
    });
  });
});
