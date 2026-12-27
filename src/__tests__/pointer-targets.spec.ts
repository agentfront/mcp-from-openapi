/** Where a pointer leads that goes through another `$ref` (issue #172) */
import { isReferenceObject } from 'openapi-spec';
import { localReadings } from '../base-uri';
import { ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { MAX_PASSED_REFERENCES, PointerTargets, moveReferences } from '../pointer-targets';
import { pointerOf, rootPlace } from '../places';
import type { LoadOptions } from '../types';

type Values = Record<string, any>;

const to = (path: string, beside: object = {}) => ({ $ref: `#/${path}`, ...beside });

function targetsOf(document: Values) {
  const from = rootPlace(document);
  return new PointerTargets(
    (reference) => localReadings(document, (reference as { $ref: string }).$ref).map((tokens) => ({ from, tokens })),
    (value) => (isReferenceObject(value) ? value : undefined),
  );
}

/** Gives the pointer of what each `$ref` object of `document` leads to, nothing for one that leads nowhere */
function follower(document: Values) {
  const targets = targetsOf(document);
  return (reference: object): string | undefined => {
    const place = targets.of(reference);
    return place.value === undefined ? undefined : pointerOf(place);
  };
}

const orders = (keys: string[]): string[][] =>
  keys.length < 2
    ? [keys]
    : keys.flatMap((key) => orders(keys.filter((other) => other !== key)).map((rest) => [key, ...rest]));

describe('PointerTargets', () => {
  it('goes on in what another reference leads to, through as many as there are', () => {
    const document = {
      ...{ a: to('b'), b: to('c'), c: { list: [to('d')] }, d: { again: to('a/list'), x: 1 } },
      ...{ alias: to('a'), list: to('a/list'), x: to('a/list/0/x'), round: to('a/list/0/again/0/again/0/x') },
      ...{ none: to('a/none'), noneOfNone: to('none/x') },
    };
    const leadsTo = follower(document);
    // Its own end is where it says, also when that is a reference
    expect(leadsTo(document.alias)).toBe('/a');
    expect(leadsTo(document.list)).toBe('/c/list');
    expect(leadsTo(document.x)).toBe('/d/x');
    expect(leadsTo(document.round)).toBe('/d/x');
    expect(leadsTo(document.none)).toBeUndefined();
    expect(leadsTo(document.noneOfNone)).toBeUndefined();
  });

  it('leads to the same whichever is followed first, and what stands beside a `$ref` counts first', () => {
    const document: Values = {
      ...{ a: to('b', { x: 1 }), b: to('c', { x: 2, y: 2 }), c: { x: 3, y: 3, z: 3 } },
      ...{ ax: to('a/x'), ay: to('a/y'), az: to('a/z'), bx: to('b/x'), bz: to('b/z') },
    };
    const expected: Values = { ax: '/a/x', ay: '/b/y', az: '/c/z', bx: '/b/x', bz: '/c/z' };
    for (const order of orders(Object.keys(expected))) {
      const leadsTo = follower(document);
      expect(Object.fromEntries(order.map((key) => [key, leadsTo(document[key])]))).toEqual(expected);
    }
  });

  it('leads to nothing in a circle, wherever it enters it', () => {
    const document: Values = {
      ...{ self: to('self/x'), b: to('c/x'), c: to('b/x'), itself: to('itself'), x: to('itself/x') },
      ...{ one: to('two'), two: to('three', { y: 1 }), three: to('one'), of: to('one/x'), beside: to('three/y') },
    };
    const expected: Values = { self: undefined, b: undefined, c: undefined, x: undefined, of: undefined, beside: '/two/y' };
    for (const order of orders(Object.keys(expected))) {
      const leadsTo = follower(document);
      for (const key of order) expect([key, leadsTo(document[key])]).toEqual([key, expected[key]]);
    }
  });

  it('reads a pointer in each way documents have it, also through another reference', () => {
    const document: Values = {
      alias: to('all'),
      all: { '{id}': { v: 1 }, 'a%20b': { v: 2 }, 'c d': { v: 3 } },
      ...{ encoded: to('alias/%7Bid%7D/v'), looksEncoded: to('alias/a%20b/v'), space: to('alias/c%20d/v') },
      ...{ slashes: to('alias//%7Bid%7D/v/'), noSlash: { $ref: '#alias/{id}/v' } },
    };
    const leadsTo = follower(document);
    for (const key of ['encoded', 'slashes', 'noSlash']) expect(leadsTo(document[key])).toBe('/all/{id}/v');
    expect(leadsTo(document['looksEncoded'])).toBe('/all/a%20b/v');
    expect(leadsTo(document['space'])).toBe('/all/c d/v');
  });

  it('reads own properties only', () => {
    const document = { alias: to('all'), all: {}, name: to('alias/constructor/name'), prototype: to('alias/__proto__/x') };
    const leadsTo = follower(document);
    expect([leadsTo(document.name), leadsTo(document.prototype)]).toEqual([undefined, undefined]);
  });

  it('leads nowhere without a way to read it', () => {
    expect(new PointerTargets(() => [], () => undefined).of({}).value).toBeUndefined();
  });

  it('follows references that lead through one another in a chain of any length', () => {
    const count = 50_000;
    const chain = Array.from({ length: count }, (_, i) => [`s${i}`, to(`s${i + 1}/x`)]);
    // Each has to know where the next leads first: s1 ends in the last one, and so on
    const document: Values = { ...Object.fromEntries(chain), [`s${count}`]: { x: { $ref: '#/end' } }, end: { x: { x: 1 } } };
    expect(follower(document)(document['s0'])).toBeUndefined();
    expect(follower(document)(document[`s${count - 1}`])).toBe(`/s${count}/x`);
  });

  it('stops after so many references gone through', () => {
    const count = 2_000;
    const chain = Array.from({ length: count }, (_, i) => [`s${i}`, to(`s${i + 1}`)]);
    const document: Values = { ...Object.fromEntries(chain), [`s${count}`]: { x: 1 } };
    const targets = targetsOf(document);
    const ends = Array.from({ length: count }, () => targets.of(to('s0/x')).value);
    expect(count * count).toBeGreaterThan(MAX_PASSED_REFERENCES);
    expect([ends[0], ends[count - 1], targets.isTooMany]).toEqual([1, undefined, true]);
  });
});

describe('moveReferences', () => {
  it('tells where a `$ref` is that was moved into the `allOf` of its schema', () => {
    const at = (name: string, beside?: object) => to(`components/schemas/${name}`, beside);
    const schemas: Values = {
      Limited: at('Pet', { maxProperties: 5, allOf: [{ type: 'object' }] }),
      // Its texts and extensions stay beside it
      Described: at('Pet', { title: 'T', 'x-a': 1 }),
      Pet: {},
    };
    const moved = moveReferences({ openapi: '3.1.0', components: { schemas } });
    expect(schemas['Limited']).toEqual({ maxProperties: 5, allOf: [{ type: 'object' }, at('Pet')] });
    expect(schemas['Described']).toEqual(at('Pet', { title: 'T', 'x-a': 1 }));
    expect([...moved.keys()]).toEqual([schemas['Limited']]);
    expect(moved.get(schemas['Limited'])).toBe(schemas['Limited'].allOf[1]);
  });
});

describe('a tool of a document in which a pointer goes through another `$ref` (issue #172)', () => {
  const schema = (path: string, beside?: object) => to(`components/schemas/${path}`, beside);
  const id = { type: 'string', format: 'uuid' };

  const load = (version: string, schemas: Values, more: Values = {}, options: LoadOptions = {}) =>
    OpenAPIToolGenerator.fromJSON(
      {
        openapi: version,
        info: { title: 'Pets', version: '1' },
        servers: [{ url: 'https://pets.example.com' }],
        paths: {
          '/pets/{id}': {
            get: {
              operationId: 'getPet',
              parameters: [{ name: 'id', in: 'path', required: true, schema: schema('Alias/properties/id') }],
              responses: { 200: { description: 'OK' } },
            },
          },
          ...more['paths'],
        },
        components: { schemas, ...more['components'] },
      },
      options,
    );

  const cases: Array<[string, string, Values, Values]> = [
    ['an alias', '3.0.3', { Alias: schema('Pet'), Pet: { properties: { id } } }, id],
    ['aliases of aliases', '3.0.3', { Alias: schema('B'), B: schema('Pet'), Pet: { properties: { id } } }, id],
    ['one that goes through another', '3.0.3', { Alias: schema('B/items'), B: schema('L'), L: { items: { properties: { id } } } }, id],
    ['one with a text beside it', '3.1.0', { Alias: schema('Pet', { description: 'x' }), Pet: { properties: { id } } }, id],
    ['one with a limit beside it', '3.1.0', { Alias: schema('Pet', { required: ['id'] }), Pet: { properties: { id } } }, id],
    ['one with the schema beside it', '3.1.0', { Alias: schema('Pet', { properties: { id } }), Pet: { properties: { id: {} } } }, id],
    [
      'an alias in a schema with its own `$id`',
      '3.1.0',
      {
        Alias: {
          $id: 'https://pets.example.com/pet',
          properties: { id: { $ref: '#/$defs/Limited/properties/id' } },
          $defs: { Limited: { $ref: '#/$defs/Pet', required: ['id'] }, Pet: { properties: { id } } },
        },
      },
      id,
    ],
    // The text beside the last reference counts, as anywhere
    [
      'an alias, to a reference with a text',
      '3.1.0',
      { Alias: schema('Pet'), Pet: { properties: { id: schema('Id', { description: 'Of the pet' }) } }, Id: id },
      { ...id, description: 'Of the pet' },
    ],
  ];

  it.each(cases)('has the schema behind %s, and nothing is reported', async (_, version, schemas, expected) => {
    const generator = await load(version, schemas);
    const [tool] = await generator.generateTools();
    expect(tool.inputSchema.properties?.['id']).toEqual({ ...expected, 'x-parameter-location': 'path' });
    expect(generator.getDiagnostics()).toEqual([]);
    expect(await generator.validate()).toMatchObject({ valid: true });
  });

  it('has the parameters and the operation behind one', async () => {
    const parameters = [{ name: 'limit', in: 'query', schema: { type: 'integer' } }];
    const more = {
      paths: {
        '/a': { $ref: '#/components/pathItems/A' },
        '/b': { get: { operationId: 'b', parameters: to('paths/~1a/get/parameters'), responses: to('paths/~1a/get/responses') } },
        '/c': { get: to('paths/~1a/get') },
      },
      components: { pathItems: { A: { get: { parameters, responses: { 200: { description: 'OK' } } } } } },
    };
    const generator = await load('3.1.0', { Alias: schema('Pet'), Pet: { properties: { id } } }, more);
    const tools = await generator.generateTools();
    expect(tools.map(({ metadata }) => metadata.path)).toEqual(['/a', '/b', '/c', '/pets/{id}']);
    for (const { inputSchema } of tools.slice(0, 3)) expect(Object.keys(inputSchema.properties ?? {})).toEqual(['limit']);
  });

  it('reports a mistake in that schema once, where it is written', async () => {
    const generator = await load('3.0.3', { Alias: schema('Pet'), Pet: { properties: { id: { type: 'int' } } } });
    await generator.generateTools();
    expect(generator.getDiagnostics().map(({ code, path }) => [code, path])).toEqual([
      ['INVALID_SCHEMA', '/components/schemas/Pet/properties/id/type'],
    ]);
  });

  it.each(['3.0.3', '3.1.0'])('accepts any value, with a warning, where it leads round in a circle: %s', async (version) => {
    const generator = await load(version, { Alias: schema('Alias/properties/id') });
    const [tool] = await generator.generateTools();
    expect(tool.inputSchema.properties?.['id']).toEqual({ 'x-parameter-location': 'path' });
    expect(generator.getDiagnostics().map(({ code }) => code)).toEqual(['UNRESOLVED_REFERENCE']);
  });

  it('keeps the reference as written with dereference: false', async () => {
    const schemas = { Alias: schema('Pet'), Pet: { properties: { id } } };
    const generator = await load('3.0.3', schemas, {}, { dereference: false });
    const [tool] = await generator.generateTools();
    expect(tool.inputSchema.properties?.['id']).toMatchObject(schema('Alias/properties/id'));
    expect(generator.getDiagnostics().map(({ code }) => code)).toEqual(['UNRESOLVED_REFERENCE']);
  });

  it('is not made when the pointers go through too many references', async () => {
    const count = 2_000;
    const chain = Object.fromEntries(Array.from({ length: count }, (_, i) => [`S${i}`, schema(`S${i + 1}`)]));
    const properties = Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, schema('S0/properties/id')]));
    const generator = await load('3.0.3', { ...chain, [`S${count}`]: { properties: { id } }, Alias: { properties } });
    const error = await generator.generateTools().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({
      message: `Failed to dereference OpenAPI document: Its references are too complex: their pointers go through more than ${MAX_PASSED_REFERENCES} others`,
      context: { rule: 'too-complex' },
    });
  });
});
