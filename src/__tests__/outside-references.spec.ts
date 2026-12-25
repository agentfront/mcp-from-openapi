/**
 * Tests for the search of `$ref`s that lead out of a tool's schema.
 * `e2e/score.e2e.ts` compares it with Ajv.
 */

import { outsideReferences } from '../outside-references';

describe('outsideReferences', () => {
  it('finds nothing where every $ref stays in the schema', () => {
    expect(outsideReferences(undefined)).toEqual([]);
    expect(outsideReferences({})).toEqual([]);
    expect(
      outsideReferences({
        type: 'object',
        properties: {
          lines: { type: 'array', items: { type: 'object', properties: { 'price/unit': { type: 'number' } } } },
          next: { $ref: '#/properties/lines/items' },
          price: { $ref: '#/properties/lines/items/properties/price~1unit' },
          whole: { $ref: '#' },
          either: { oneOf: [{ const: 1 }, true] },
        },
      }),
    ).toEqual([]);
  });

  it.each(['./pet.yaml', 'https://shop.example/pet.yaml#/Pet', '#Pet', '#/components/schemas/Pet', '#/properties/toString'])(
    'finds a $ref to %s, which the schema does not hold',
    ($ref) => {
      expect(outsideReferences({ properties: { pet: { $ref } } })).toEqual([$ref]);
    },
  );

  it('reads the escapes of a pointer', () => {
    const $defs = { 'a b': {}, 'a/b': {}, 'a/b/c': {}, '~1': {}, '~~': {}, '100%': {}, '': {} };
    const outside = (names: string[]) => outsideReferences({ $defs, allOf: names.map(($ref) => ({ $ref })) });
    const inside = ['a b', 'a%20b', 'a~1b', 'a~1b~1c', 'a%2Fb', 'a%7E1b', '~01', '~0~0', '100%25', '100%', ''].map((name) => `#/$defs/${name}`);
    expect(outside(inside)).toEqual([]);
    // An escaped slash is part of a name, and separates none
    const nowhere = ['#/$defs%2Fa b', '#%2F$defs%2Fa b', '#/$defs/a', '#/$defs/a%2520b', '#/$defs//a b'];
    expect(outside(nowhere)).toEqual(nowhere);
  });

  it('finds each once, wherever a schema can stand', () => {
    const to = (name: string) => ({ $ref: `./${name}.yaml` });
    const schema = {
      properties: { a: to('a'), again: to('a'), list: { type: 'array', items: to('b') } },
      additionalProperties: to('c'),
      allOf: [to('d'), { not: to('e') }],
      patternProperties: { '^x': to('f') },
      if: to('g'),
      dependentSchemas: { a: to('h') },
      prefixItems: [to('i')],
      $defs: { j: to('j') },
    } as const;
    expect(outsideReferences(schema as object).sort()).toEqual('abcdefghij'.split('').map((name) => `./${name}.yaml`));
  });

  it('reads no value as a schema', () => {
    const value = { $ref: './pet.yaml' };
    const schema = { default: value, const: value, enum: [value], examples: [value], 'x-more': value, properties: { $ref: { type: 'string' } } };
    expect(outsideReferences(schema as object)).toEqual([]);
  });

  it('finds a $ref to null, but none to another value, as clients do', () => {
    const properties = { pet: { $ref: '#/default' } };
    expect(outsideReferences({ default: 'Rex', properties })).toEqual([]);
    expect(outsideReferences({ default: null, properties })).toEqual(['#/default']);
  });

  describe('a $ref to a name', () => {
    const size = { $anchor: 'size', type: 'string' };
    const pet = { $id: 'https://shop.example/pet', $defs: { size }, properties: { size: { $ref: '#/$defs/size' } } };

    it.each<[string, object]>([
      ['an $anchor', { properties: { a: { $ref: '#size' }, b: size } }],
      ['a $dynamicAnchor', { properties: { a: { $ref: '#size' }, b: { $dynamicAnchor: 'size' } } }],
      ['an $id', { properties: { a: { $ref: 'https://shop.example/pet' }, b: pet } }],
      ['the $id of what holds it', { properties: { a: { $id: 'https://shop.example/node', properties: { next: { $ref: 'node' } } } } }],
      ['a place under an $id', { properties: { a: { $ref: 'https://shop.example/pet#/$defs/size' }, b: pet } }],
      ['an $anchor under an $id', { properties: { a: { $ref: 'https://shop.example/pet#size' }, b: pet } }],
      ['a relative $id', { $id: 'https://shop.example/a/order', properties: { a: { $ref: '../pet' }, b: pet } }],
      ['a place under a URN', { $id: 'urn:shop:pet', $defs: { size }, items: { $ref: '#/$defs/size' }, not: { $ref: '#size' } }],
      ['an $id with an empty fragment', { properties: { a: { $ref: 'https://shop.example/pet' }, b: { ...pet, $id: 'https://shop.example/pet#' } } }],
      ['an $id that is no URL', { $id: 'http://[', properties: { a: { $ref: '#' } } }],
      ['a letter written as an escape', { properties: { a: { $ref: 'https://shop.example/p%65t#s%69ze' }, b: pet, c: { $ref: '#s%69ze' }, d: size } }],
      ['an $id with such a letter', { properties: { a: { $ref: 'https://shop.example/pet#size' }, b: { ...pet, $id: 'https://shop.example/p%65t' } } }],
      ['an escape in capitals and in small letters', { properties: { a: { $ref: 'https://shop.example/%c3%a9' }, b: { $id: 'https://shop.example/%C3%A9' } } }],
    ])('leads there: %s', (_, schema) => {
      expect(outsideReferences(schema)).toEqual([]);
    });

    it.each([
      ['an $anchor of another $id', '#size'],
      ['a place under another $id', '#/$defs/size'],
      ['a place under an $id nothing has', 'https://shop.example/order#/$defs/size'],
      ['an escaped slash, which separates nothing', 'https://shop.example%2Fpet'],
    ])('leads out when nothing has it: %s', (_, $ref) => {
      expect(outsideReferences({ properties: { a: { $ref }, b: pet } })).toEqual([$ref]);
    });
  });

  it('takes a name and a reference of more than 1,000 characters for found, unread', () => {
    const long = (text: string, length: number) => text.padEnd(length, 'x');
    const schemas = (length: number) => [
      { $ref: long('#/properties/', length) },
      { $ref: long('https://shop.example/', length) },
      { $ref: long('#', length) },
      // The URI an anchor is relative to counts too
      { $id: long('https://shop.example/', length - 10), not: { $ref: '#colour-of-it' } },
    ];
    expect(schemas(900).map((schema) => outsideReferences(schema).length)).toEqual([1, 1, 1, 1]);
    expect(schemas(1001).map((schema) => outsideReferences(schema).length)).toEqual([0, 0, 0, 0]);

    // Of a name with other letters than ASCII, which can take long to read, past 255
    expect([255, 256].map((length) => outsideReferences({ $ref: long('https://shop.example/\u00e9', length) }).length)).toEqual([1, 0]);

    // Relative names add up. What is in a schema with a name too long to read is in no other one
    const size = { $anchor: 'size' };
    const nested = { $id: long('a', 600) + '/', not: { $id: long('b', 600) + '/', items: size, contains: { $ref: '#size' } } };
    expect(outsideReferences({ properties: { a: nested, c: size } })).toEqual([]);
    expect(outsideReferences({ properties: { a: { ...nested, not: { ...nested.not, items: {} } }, c: size } })).toEqual(['#size']);
    expect(outsideReferences({ not: { $id: long('b', 600) + '/', items: { $ref: long('c', 600) } } })).toEqual([]);
    expect(outsideReferences({ allOf: [{ $anchor: long('a', 1001) }, { $ref: '#a' }] })).toEqual(['#a']);
  });
});
