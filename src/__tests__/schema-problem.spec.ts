/**
 * Tests for the check that a tool's schema is JSON Schema a client can
 * compile. `e2e/score.e2e.ts` compares it with Ajv, keyword by keyword.
 */

import { findSchemaProblems, patternCheck } from '../schema-problem';

describe('findSchemaProblems', () => {
  it('finds nothing in a valid schema', () => {
    expect(
      findSchemaProblems({
        type: 'object',
        description: 'An order.',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: { type: ['string', 'null'], pattern: '^\\d+$', maxLength: 10, format: 'int64' },
          lines: { type: 'array', minItems: 1, items: { type: 'object', properties: { price: { type: 'number', multipleOf: 0.01 } } } },
          status: { enum: ['open', 1, null], default: 'open', examples: ['open'] },
          either: { oneOf: [{ const: 1 }, true] },
          next: { $ref: '#/properties/lines/items' },
          whole: { $ref: '#' },
        },
        'x-internal': { type: 'not a schema keyword here' },
      }),
    ).toEqual([]);
  });

  it('takes a value that is undefined, which the JSON a client gets does not hold', () => {
    expect(findSchemaProblems({ type: 'object', description: undefined, properties: { id: { type: undefined } } })).toEqual([]);
  });

  it.each([undefined, true, false, {}])('takes %j, which is a schema or no schema at all', (schema) => {
    expect(findSchemaProblems(schema)).toEqual([]);
  });

  it.each([
    [{ type: 'int' }, '/type is "int", not one of array, boolean, integer, null, number, object, string, or a list of them'],
    [{ type: ['string', null] }, '/type is an array, not one of array,'],
    [{ type: [] }, '/type is an empty list, not one of array,'],
    [{ type: ['string', 'string'] }, '/type is an array, not one of array,'],
    [{ required: true }, '/required is true, not a list of property names, each once'],
    [{ required: ['a', 'a'] }, '/required is an array, not a list of property names, each once'],
    [{ dependentRequired: { a: 'b' } }, '/dependentRequired is an object, not a map of property names to lists of them'],
    [{ dependencies: { a: 5 } }, '/dependencies is an object, not a map of property names to schemas or lists of names'],
    [{ dependencies: { a: ['b'], b: { type: 'int' } } }, '/dependencies/b/type is "int", not one of'],
    [{ enum: [] }, '/enum is an empty list, not a list of at least one value'],
    [{ enum: 'a' }, '/enum is "a", not a list of at least one value'],
    [{ examples: 'a' }, '/examples is "a", not a list'],
    [{ pattern: '(?i)a' }, '/pattern is "(?i)a", not a regular expression that is valid with the u flag'],
    [{ pattern: '^\\d\\-\\d$' }, '/pattern is '],
    [{ pattern: 5 }, '/pattern is 5, not a regular expression'],
    [{ description: 5 }, '/description is 5, not a text'],
    [{ $comment: 5 }, '/$comment is 5, not a text'],
    [{ $id: 5 }, '/$id is 5, not a URI without a fragment'],
    [{ $id: '#pet' }, '/$id is "#pet", not a URI without a fragment'],
    [{ $anchor: '1 a' }, '/$anchor is "1 a", not a name of letters, digits, - . and _'],
    [{ $dynamicRef: 'https://shop.example/pet#a' }, '/$dynamicRef is "https://shop.example/pet#a", not a reference to a place in the schema (#...)'],
    [{ id: 'Pet' }, '/id is "Pet", not a keyword of JSON Schema 2020-12, which calls it $id'],
    [{ patternProperties: { 'x-a': {}, '^x\\-': {} } }, '/patternProperties has "^x\\\\-", not a regular expression that is valid with the u flag'],
    [{ uniqueItems: 'yes' }, '/uniqueItems is "yes", not true or false'],
    [{ maximum: '10' }, '/maximum is "10", not a number'],
    [{ multipleOf: 0 }, '/multipleOf is 0, not a number above 0'],
    [{ minLength: 1.5 }, '/minLength is 1.5, not a whole number, 0 or more'],
    [{ maxItems: -1 }, '/maxItems is -1, not a whole number, 0 or more'],
    [{ items: [{}] }, '/items is an array, not a schema'],
    [{ additionalProperties: null }, '/additionalProperties is null, not a schema'],
    [{ anyOf: [] }, '/anyOf is an empty list, not a list of at least one schema'],
    [{ allOf: [{}, 'a'] }, '/allOf/1 is "a", not a schema'],
    [{ properties: null }, '/properties is null, not a map of schemas'],
    [{ properties: { id: {}, name: null } }, '/properties/name is null, not a schema'],
  ])('finds %j', (schema, problem) => {
    expect(findSchemaProblems(schema)).toEqual([expect.stringContaining(problem)]);
  });

  it('names where a problem is, outermost first', () => {
    const schema = {
      properties: {
        'a/b': { items: { oneOf: [{}, { type: 'date' }] } },
        c: { required: true },
      },
      not: { minLength: '1' },
    };
    expect(findSchemaProblems(schema).map((problem) => problem.split(' ')[0])).toEqual([
      '/properties/c/required',
      '/not/minLength',
      '/properties/a~1b/items/oneOf/1/type',
    ]);
  });

  it.each(['./pet.yaml', '#Pet', '#/components/schemas/Pet', '#/properties/toString'])(
    'finds a $ref to %s, which the schema does not hold',
    ($ref) => {
      expect(findSchemaProblems({ properties: { pet: { $ref } } })).toEqual([
        `/properties/pet/$ref points to "${$ref}", which the schema does not hold`,
      ]);
    },
  );

  it('finds a $ref to null, but none to another value, as clients do', () => {
    const properties = { pet: { $ref: '#/default' } };
    expect(findSchemaProblems({ default: 'Rex', properties })).toEqual([]);
    expect(findSchemaProblems({ default: null, properties })).toEqual([
      '/properties/pet/$ref points to "#/default", which the schema does not hold',
    ]);
  });

  describe('a $ref to a name', () => {
    const size = { $anchor: 'size', type: 'string' };
    const pet = { $id: 'https://shop.example/pet', $defs: { size }, properties: { size: { $ref: '#/$defs/size' } } };

    it.each([
      ['an $anchor', { properties: { a: { $ref: '#size' }, b: size } }],
      ['an $id', { properties: { a: { $ref: 'https://shop.example/pet' }, b: pet } }],
      ['a place under an $id', { properties: { a: { $ref: 'https://shop.example/pet#/$defs/size' }, b: pet } }],
      ['an $anchor under an $id', { properties: { a: { $ref: 'https://shop.example/pet#size' }, b: pet } }],
      ['a relative $id', { $id: 'https://shop.example/a/order', properties: { a: { $ref: '../pet' }, b: pet } }],
      ['a place under a URN', { $id: 'urn:shop:pet', $defs: { size }, items: { $ref: '#/$defs/size' }, not: { $ref: '#size' } }],
    ])('is no problem: %s', (_, schema) => {
      expect(findSchemaProblems(schema)).toEqual([]);
    });

    it.each([
      ['an $anchor of another $id', '#size'],
      ['a place under another $id', '#/$defs/size'],
      ['a place under an $id nothing has', 'https://shop.example/order#/$defs/size'],
    ])('is one when nothing has it: %s', (_, $ref) => {
      expect(findSchemaProblems({ properties: { a: { $ref }, b: pet } })).toEqual([
        `/properties/a/$ref points to "${$ref}", which the schema does not hold`,
      ]);
    });
  });

  describe('an older dialect', () => {
    const [draft7, draft2019] = ['http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2019-09/schema'];
    const schema = { items: [{ type: 'string' }, true], additionalItems: { type: 'string' } };

    it('can have a list in items', () => {
      expect(findSchemaProblems({ $schema: draft7, ...schema })).toEqual([]);
      expect(findSchemaProblems({ $schema: draft2019, properties: { pair: schema } })).toEqual([]);
      expect(findSchemaProblems({ $schema: draft7, items: [{ type: 'int' }, 5], additionalItems: { type: 'date' } })).toEqual([
        '/items/1 is 5, not a schema',
        expect.stringMatching('^/items/0/type is "int"'),
        expect.stringMatching('^/additionalItems/type is "date"'),
      ]);
    });

    it('can have a name in $id before 2019-09', () => {
      const named = { definitions: { size: { $id: '#size', type: 'string' } }, properties: { size: { $ref: '#size' } } };
      expect(findSchemaProblems({ $schema: draft7, ...named })).toEqual([]);
      expect(findSchemaProblems({ $schema: draft2019, ...named })[0]).toBe('/definitions/size/$id is "#size", not a URI without a fragment');
      expect(findSchemaProblems({ $schema: draft7, $id: 5 })).toEqual(['/$id is 5, not a text']);
    });

    it('is the one of the root schema', () => {
      expect(findSchemaProblems({ items: { $schema: draft7, ...schema } })).toEqual(['/items/items is an array, not a schema']);
    });
  });

  it('reads the dialect of the root schema only, as clients do', () => {
    const old = 'http://json-schema.org/draft-04/schema#';
    const problem = `/$schema is "${old}", not JSON Schema 2020-12, 2019-09, draft-07 or draft-06`;
    expect(findSchemaProblems({ $schema: old, properties: { a: { $schema: old } } })).toEqual([problem]);
    expect(findSchemaProblems({ $schema: 5 })).toHaveLength(1);
    expect(findSchemaProblems({ $schema: 'see https://json-schema.org/draft-07/schema' })).toHaveLength(1);
    for (const dialect of ['draft-07', 'draft/2020-12']) {
      expect(findSchemaProblems({ $schema: `https://json-schema.org/${dialect}/schema` })).toEqual([]);
    }
  });

  describe('a name two schemas have', () => {
    const named = (id: string, more: object = {}) => ({ $id: id, type: 'object', ...more });
    const why = 'which another schema has too: every use of a component is a copy, so remove it';

    it.each([
      ['an $id', { a: named('https://shop.example/pet'), b: named('https://shop.example/pet') }, `/properties/b/$id is "https://shop.example/pet", ${why}`],
      ['a relative $id', { a: named('pet'), b: named('pet#') }, `/properties/b/$id is "pet#", ${why}`],
      ['an $anchor', { a: { $anchor: 'pet' }, b: { $dynamicAnchor: 'pet' } }, `/properties/b/$dynamicAnchor is "pet", ${why}`],
      ['a URN', { a: named('urn:shop:pet', { items: { $id: 'x' } }), b: named('urn:shop:pet') }, `/properties/b/$id is "urn:shop:pet", ${why}`],
    ])('is a problem: %s', (_, properties, problem) => {
      expect(findSchemaProblems({ properties })).toEqual([problem]);
    });

    it('is none when each is relative to another URI, or in a value', () => {
      const inside = { properties: { p: named('pet', { properties: { a: { $anchor: 'top' } } }) } };
      const properties = { a: named('https://a.example/', inside), b: named('https://b.example/', inside) };
      expect(findSchemaProblems({ properties, default: { a: named('pet'), b: named('pet') } })).toEqual([]);
    });
  });

  it('takes a pattern, a name and a reference of more than 1,000 characters for right, unread', () => {
    const long = (text: string, length: number) => text.padEnd(length, 'x');
    const size = { $anchor: 'size' };
    const schemas = (length: number) => [
      { pattern: long('(', length) },
      { patternProperties: { [long('(', length)]: {} } },
      { $id: long('#', length) },
      { $anchor: long('1', length) },
      { $ref: long('#/properties/', length) },
      { allOf: [{ $anchor: long('a', length) }, { $anchor: long('a', length) }] },
      { $ref: long('https://shop.example/', length) },
      // The URI an anchor is relative to counts too
      { $id: long('https://shop.example/', length - 10), allOf: [{ $anchor: 'colour-of-it' }, { $anchor: 'colour-of-it' }] },
      { $id: long('https://shop.example/', length - 10), not: { $ref: '#colour-of-it' } },
    ];
    expect(schemas(900).map((schema) => findSchemaProblems(schema).length)).toEqual(Array(9).fill(1));
    expect(schemas(1001).map((schema) => findSchemaProblems(schema).length)).toEqual(Array(9).fill(0));

    // Relative names add up. What is in a schema with a name too long to read is in no other one
    const nested = { $id: long('a', 600) + '/', not: { $id: long('b', 600) + '/', items: size, contains: { $ref: '#size' } } };
    expect(findSchemaProblems({ properties: { a: nested, b: { ...nested, $id: 'c/' }, c: size } })).toEqual([]);
    expect(findSchemaProblems({ properties: { a: nested, b: { ...nested, $id: long('d', 600) + '/' } } })).toEqual([]);
    expect(findSchemaProblems({ not: { $id: long('b', 600) + '/', items: { $ref: long('c', 600) } } })).toEqual([]);
  });

  it('compiles each pattern once, and at most 100,000 characters of them', () => {
    const compile = jest.spyOn(globalThis, 'RegExp');
    try {
      const isPattern = patternCheck();
      const broken = (i: number) => ({ pattern: `(${i}`.padEnd(1000, 'x') });
      expect(findSchemaProblems({ allOf: [broken(1), broken(1), broken(2)] }, isPattern)).toHaveLength(3);
      expect(findSchemaProblems(broken(1), isPattern)).toHaveLength(1);
      expect(compile).toHaveBeenCalledTimes(2);

      const problems = Array.from({ length: 200 }, (_, i) => findSchemaProblems(broken(i), isPattern).length);
      expect(problems.reduce((sum, count) => sum + count)).toBe(100);
      expect(compile).toHaveBeenCalledTimes(100);
    } finally {
      compile.mockRestore();
    }
  });

  it('stops at the limit', () => {
    const properties = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, { type: 'int' }]));
    expect(findSchemaProblems({ properties })).toHaveLength(10);
    expect(findSchemaProblems({ allOf: Array(30).fill(1) })).toHaveLength(10);
    expect(findSchemaProblems({ allOf: [1, ...Array(30).fill({ $ref: 'a' })] })).toHaveLength(10);
  });
});
