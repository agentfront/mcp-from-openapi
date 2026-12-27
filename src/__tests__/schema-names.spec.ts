import Ajv2020 from 'ajv/dist/2020';
import { OpenAPIToolGenerator, type GenerateOptions, type JsonSchema, type LoadOptions } from '../index';
import { dropSchemaNames, holdsReferenceOrName, holdsSchemaNames } from '../schema-names';

const ID = 'https://api.example.com/schemas/node';

/** What is left of `schema`, read as a tree that shares nothing, as the generator has it by then */
function dropped(schema: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(schema)) as JsonSchema;
  dropSchemaNames(copy);
  // Nothing is left of a keyword, no `undefined` either
  expect(copy).toStrictEqual(JSON.parse(JSON.stringify(copy)));
  return copy;
}

/** As the official SDKs compile the schemas of a tool */
const compile = (schema: unknown) =>
  new Ajv2020({ strict: false, validateFormats: false }).compile(structuredClone(schema) as object);

describe('dropSchemaNames', () => {
  it('takes every name and dialect out of a schema that refers to none', () => {
    const names = { $id: ID, $anchor: 'a', $dynamicAnchor: 'b', $schema: 'http://json-schema.org/draft-07/schema#' };
    expect(
      dropped({
        ...names,
        type: 'object',
        properties: { a: { ...names, type: 'string' }, b: { ...names, items: { ...names } } },
        patternProperties: { '^x': names },
        dependentSchemas: { a: names },
        $defs: { a: names },
        allOf: [names, true],
        prefixItems: [names],
        items: [names, false],
        not: names,
        if: names,
        additionalProperties: names,
        unevaluatedItems: names,
      }),
    ).toEqual({
      type: 'object',
      properties: { a: { type: 'string' }, b: { items: {} } },
      patternProperties: { '^x': {} },
      dependentSchemas: { a: {} },
      $defs: { a: {} },
      allOf: [{}, true],
      prefixItems: [{}],
      items: [{}, false],
      not: {},
      if: {},
      additionalProperties: {},
      unevaluatedItems: {},
    });
  });

  it('leaves alone what only looks like a name: properties and data', () => {
    const schema = {
      type: 'object',
      properties: { $id: { type: 'string' }, $schema: { type: 'string' }, $anchor: { const: { $id: ID } } },
      required: ['$id'],
      default: { $id: ID, $schema: 'x' },
      enum: [{ $anchor: 'a' }],
      examples: [{ $id: ID }],
      'x-source': { $id: ID },
    };
    expect(dropped({ ...schema, $id: ID })).toEqual(schema);
  });

  it('keeps the names a $ref or $dynamicRef still uses, but not the dialect', () => {
    const recursive = { $id: ID, type: 'object', properties: { next: { $ref: ID } } };
    expect(dropped({ ...recursive, $schema: 'http://json-schema.org/draft-04/schema#' })).toEqual(recursive);
    const dynamic = { $dynamicAnchor: 'node', type: 'object', properties: { next: { $dynamicRef: '#node' } } };
    expect(dropped(dynamic)).toEqual(dynamic);
  });

  it.each<[string, Record<string, unknown>, string, string?]>([
    ['by its $id', { $id: ID }, ID],
    ['by its $id with an empty fragment', { $id: `${ID}#` }, ID],
    ['relative to its $id', { $id: ID, $anchor: 'node' }, 'node#node'],
    ['by a relative $id', { $id: 'node' }, 'node'],
    ['by an $id with a query', { $id: `${ID}?v=1` }, `${ID}?v=1`],
    ['by its $anchor', { $anchor: 'node' }, '#node'],
    ['by its $dynamicAnchor', { $dynamicAnchor: 'node' }, '#node', '$dynamicRef'],
    ['by $id and $dynamicAnchor', { $id: ID, $dynamicAnchor: 'node' }, '#node', '$dynamicRef'],
  ])('a component used three times that names itself %s still works', (_label, names, ref, keyword = '$ref') => {
    const node = { ...names, type: 'object', properties: { v: { type: 'string' }, next: { [keyword]: ref } } };
    const schema = { type: 'object', properties: { a: node, b: node, c: node } };
    expect(() => compile(schema)).toThrow('resolves to more than one schema');

    const validate = compile(dropped(schema));
    const value = (v: unknown) => ({ v: 'text', next: { v: 'text', next: { v } } });
    expect(validate({ a: value('x'), b: value('x'), c: value('x') })).toBe(true);
    for (const key of ['a', 'b', 'c']) expect(validate({ [key]: value(1) })).toBe(false);
  });

  it('keeps an anchor that is there once per $id, and the first of two', () => {
    const inner = { $id: 'inner', $anchor: 'a', $dynamicAnchor: 'b' };
    expect(
      dropped({ $id: ID, $anchor: 'a', allOf: [inner, { $anchor: 'a', $dynamicAnchor: 'a' }], not: { $ref: '#a' } }),
    ).toEqual({ $id: ID, $anchor: 'a', allOf: [inner, {}], not: { $ref: '#a' } });
  });

  it('takes out an $id that is too long to read, and reads what is in the schema without it', () => {
    const letters = 'x'.repeat(1_000);
    const schema = (id: string) => ({
      $defs: { a: { $id: id, $defs: { b: { $anchor: 'here', type: 'string' } } } },
      $ref: '#here',
    });
    const { $defs, $ref } = dropped(schema(`https://a.example/${letters}`)) as Record<string, any>;
    expect({ $defs, $ref }).toEqual({ $defs: { a: { $defs: { b: { $anchor: 'here', type: 'string' } } } }, $ref: '#here' });
    // A letter outside ASCII takes longer
    expect(dropped(schema(`https://a.example/${'é'.repeat(250)}`))).not.toHaveProperty('$defs.a.$id');
    expect(dropped(schema(`https://a.example/${'é'.repeat(100)}`))).toHaveProperty('$defs.a.$id');
    // Each is short, and they add up
    const nested = { $id: `https://a.example/${'x'.repeat(900)}/`, $defs: { c: { $id: 'y'.repeat(200) } }, $ref: '#c' };
    expect(dropped({ $defs: { nested } })).toEqual({ $defs: { nested: { ...nested, $defs: { c: {} } } } });
    // Also where it would be kept as it is there once
    expect(dropped({ 'x-form': { $id: `https://a.example/${letters}`, widget: 'map' } })).toEqual({
      'x-form': { widget: 'map' },
    });
  });

  it('leaves a $dynamicRef next to a $ref as it is', () => {
    const both = { $ref: '#a', $dynamicRef: '#a' };
    expect(dropped({ allOf: [{ $dynamicAnchor: 'a' }, { $dynamicAnchor: 'a' }, both] })).toEqual({
      allOf: [{ $dynamicAnchor: 'a' }, {}, both],
    });
  });

  it('takes a name out below another, and out of a property of any name', () => {
    const inner = { $id: ID, title: 'inner' };
    const properties = JSON.parse('{"__proto__":{"$anchor":"a","items":{"$anchor":"b","type":"string"}}}') as object;
    expect(dropped({ $id: ID, items: { $id: ID, not: { $anchor: 'c', allOf: [inner, { items: inner }] } } })).toEqual({
      items: { not: { allOf: [{ title: 'inner' }, { items: { title: 'inner' } }] } },
    });
    expect(JSON.stringify(dropped({ properties }))).toBe('{"properties":{"__proto__":{"items":{"type":"string"}}}}');
  });

  it('reads any depth', () => {
    let schema: Record<string, unknown> = { $id: ID };
    for (let depth = 0; depth < 20_000; depth++) schema = { $anchor: 'a', items: schema };
    dropSchemaNames(schema as JsonSchema);
    let depth = 0;
    for (let at = schema; at; at = at['items'] as Record<string, unknown>) {
      expect(Object.keys(at)).toEqual(depth === 20_000 ? [] : ['items']);
      depth++;
    }
    expect(depth).toBe(20_001);
  });
});

// A validator does not know these keywords, and reads an object under one like a subschema
describe('dropSchemaNames on values that are no schemas', () => {
  const twice = (value: object) => ({ type: 'object', properties: { a: value, b: value } });
  const form = { $id: ID, widget: 'map' };

  it.each<[string, object, object]>([
    ['an extension', { 'x-form': form }, { 'x-form': { widget: 'map' } }],
    ['below one', { 'x-form': { ui: { in: form } } }, { 'x-form': { ui: { in: { widget: 'map' } } } }],
    ['externalDocs', { externalDocs: { url: ID, $id: ID } }, { externalDocs: { url: ID } }],
    ['an unknown keyword', { form: { $anchor: 'form' } }, { form: {} }],
    ['a name, which is no text then', { 'x-form': { $id: form, widget: 'map' } }, { 'x-form': { widget: 'map' } }],
    [
      'what an extension calls properties',
      { 'x-form': { properties: { $id: { $dynamicAnchor: 'f' } } } },
      { 'x-form': { properties: { $id: {} } } },
    ],
  ])('takes out a name that is there twice, from every copy: %s', (_place, value, left) => {
    expect(() => compile(twice(value))).toThrow('resolves to more than one schema');
    const result = dropped(twice(value));
    expect(result).toEqual(twice(left));
    expect(() => compile(result)).not.toThrow();
  });

  it('takes out a name that a client refuses even once', () => {
    const schema = { type: 'string', 'x-form': { $anchor: 'a form', widget: 'map' } };
    expect(() => compile(schema)).toThrow('invalid anchor');
    expect(dropped(schema)).toEqual({ type: 'string', 'x-form': { widget: 'map' } });
  });

  it('takes out one that a schema of the tool keeps', () => {
    const list = { $id: ID, type: 'object', properties: { next: { $ref: ID } } };
    const result = dropped({ properties: { list }, 'x-form': form });
    expect(result).toEqual({ properties: { list }, 'x-form': { widget: 'map' } });
    expect(() => compile(result)).not.toThrow();
  });

  it.each<[string, object]>([
    [
      'names that are there once',
      { properties: { a: { 'x-form': form } }, 'x-form': { $id: `${ID}/2`, $anchor: 'a' } },
    ],
    [
      'one anchor in two that have an $id',
      { 'x-a': { $id: `${ID}/1`, $anchor: 'a' }, 'x-b': { $id: `${ID}/2`, $anchor: 'a' } },
    ],
    // No validator looks for names in these
    ['a list', twice({ 'x-form': [form] })],
    ['default, const and enum', twice({ default: form, const: form, enum: [form] })],
    ['what is no text', twice({ 'x-form': { $id: { type: 'string' }, $anchor: 1 } })],
  ])('leaves alone %s', (_what, schema) => {
    expect(dropped(schema)).toEqual(schema);
    expect(() => compile(schema)).not.toThrow();
  });

  it('takes the names out of the schemas in dependencies', () => {
    const schema = twice({ dependencies: { a: { $id: ID, required: ['b'] }, c: ['d'] } });
    expect(dropped(schema)).toEqual(twice({ dependencies: { a: { required: ['b'] }, c: ['d'] } }));
  });
});

describe('holdsReferenceOrName', () => {
  it.each([
    ['at the root', { $ref: '#/components/schemas/Pet' }],
    ['in a property', { properties: { pet: { $ref: '#pet' } } }],
    ['in a list of schemas', { items: { anyOf: [{ type: 'null' }, { $dynamicRef: '#pet' }] } }],
  ])('finds a reference %s', (_place, schema) => {
    expect(holdsReferenceOrName(schema as JsonSchema)).toBe(true);
  });

  it.each([
    ['of an extension', { type: 'object', 'x-expands': { $ref: '#/components/schemas/Pet' } }],
    ['of a default', { type: 'object', default: { $ref: '#/components/schemas/Pet' } }],
    ['that is a property name', { properties: { $ref: { type: 'string' } } }],
  ])('leaves alone the $ref %s', (_place, schema) => {
    expect(holdsReferenceOrName(schema as JsonSchema)).toBe(false);
  });

  it.each(['$id', '$anchor', '$dynamicAnchor', '$schema'])('finds an %s where a validator looks for one', (name) => {
    for (const schema of [
      { [name]: 'pet' },
      { properties: { pet: { [name]: 'pet' } } },
      { 'x-pet': { [name]: 'pet' } },
    ]) {
      expect(holdsReferenceOrName(schema as JsonSchema)).toBe(true);
    }
    for (const schema of [{ properties: { [name]: { type: 'string' } } }, { default: { [name]: 'pet' } }]) {
      expect(holdsReferenceOrName(schema as JsonSchema)).toBe(false);
    }
  });
});

describe('holdsSchemaNames', () => {
  it.each(['$id', '$anchor', '$dynamicAnchor', '$schema'])('finds an %s at any depth, in lists too', (keyword) => {
    expect(holdsSchemaNames({ paths: { '/a': { list: [null, 1, { schema: { [keyword]: 'a' } }] } } })).toBe(true);
  });

  it('finds none in a document that only has its own', () => {
    expect(holdsSchemaNames({ $id: ID, $schema: 'x', info: { title: '$id' }, paths: {} })).toBe(false);
  });

  it('ends on a document whose references lead back', () => {
    const node: Record<string, unknown> = { type: 'object' };
    node['properties'] = { next: node };
    expect(holdsSchemaNames({ node, again: node })).toBe(false);
  });
});

describe('a component with a name of its own (issue #131)', () => {
  const REF = { $ref: '#/components/schemas/Address' };

  async function toolOf(address: object, options: LoadOptions = {}, generate: GenerateOptions = {}) {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.2.0',
        info: { title: 'Shop', version: '1' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/order': {
            post: {
              operationId: 'order',
              requestBody: {
                content: {
                  'application/json': { schema: { type: 'object', properties: { billing: REF, shipping: REF } } },
                },
              },
              responses: {
                200: {
                  description: 'OK',
                  content: { 'application/json': { schema: { type: 'object', properties: { from: REF, to: REF } } } },
                },
                206: {
                  description: 'Lines',
                  content: { 'application/jsonl': { itemSchema: { type: 'array', prefixItems: [REF, REF] } } },
                },
              },
            },
          },
        },
        components: { schemas: { Address: address } },
      },
      options,
    );
    const [tool] = await generator.generateTools({ includeAllResponses: false, ...generate });
    return { tool, generator };
  }
  const plain = { type: 'object', properties: { city: { type: 'string' } } };

  it.each([
    ['$id', ID],
    ['$anchor', 'address'],
    ['$dynamicAnchor', 'address'],
    ['$schema', 'http://json-schema.org/draft-04/schema#'],
    ['id', ID],
  ])('its %s is not in the schemas of the tool', async (keyword, value) => {
    const { tool, generator } = await toolOf({ [keyword]: value, ...plain });
    const { tool: expected } = await toolOf(plain);

    expect(tool).toEqual(expected);
    for (const schema of [tool.inputSchema, tool.outputSchema, tool.metadata.responseStream?.itemSchema]) {
      expect(compile(schema)({ billing: { city: 1 }, from: { city: 1 }, 0: 1 })).toBeDefined();
    }
    // The document is correct, and as it was
    expect(await generator.validate()).toEqual({ valid: true, errors: undefined, warnings: undefined });
    expect(generator.getDocument().components?.schemas?.['Address']).toEqual({ [keyword]: value, ...plain });
  });

  it('keeps an $id in an extension of it, unless the tool would have two', async () => {
    const form = { $id: ID, widget: 'map' };
    const { tool, generator } = await toolOf({ ...plain, 'x-form': form });
    const address = { ...plain, 'x-form': { widget: 'map' } };
    expect(tool.outputSchema).toMatchObject({ properties: { from: address, to: address } });
    expect(JSON.stringify(tool)).not.toContain('$id');
    expect(() => [tool.inputSchema, tool.outputSchema].map(compile)).not.toThrow();
    // The document is as it was
    expect(generator.getDocument().components?.schemas?.['Address']).toEqual({ ...plain, 'x-form': form });
  });

  it('takes out a name that a format resolver brings', async () => {
    const formatResolvers = { place: (schema: JsonSchema): JsonSchema => ({ ...schema, $id: ID }) };
    const { tool } = await toolOf({ type: 'string', format: 'place' }, {}, { formatResolvers });
    expect(JSON.stringify(tool)).not.toContain(ID);
    expect(compile(tool.outputSchema)({})).toBe(true);
  });

  it('keeps the $dynamicAnchor that a $dynamicRef needs, once', async () => {
    const tree = { $dynamicAnchor: 'tree', type: 'object', properties: { child: { $dynamicRef: '#tree' } } };
    const { tool } = await toolOf(tree);
    const child = { $ref: '#tree' };
    expect(tool.outputSchema).toMatchObject({
      properties: { from: { ...tree, properties: { child } }, to: { properties: { child } } },
    });
    const validate = compile(tool.outputSchema);
    expect(validate({ from: { child: { child: {} } }, to: { child: { child: {} } } })).toBe(true);
    expect(validate({ from: { child: { child: 1 } } })).toBe(false);
    expect(validate({ to: { child: { child: 1 } } })).toBe(false);
  });

  it('keeps every name with `dereference: false`, where a $ref can use it', async () => {
    const document = {
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/a': {
          get: {
            operationId: 'a',
            responses: {
              200: {
                description: 'OK',
                content: { 'application/json': { schema: { $id: ID, $anchor: 'address', ...plain } } },
              },
            },
          },
        },
      },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(document, { dereference: false });
    const [tool] = await generator.generateTools();
    expect(tool.outputSchema).toMatchObject({ $id: ID, $anchor: 'address' });
  });
});
