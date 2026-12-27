import Ajv2020 from 'ajv/dist/2020';
import { OpenAPIToolGenerator } from '../generator';
import { schemaFindings } from '../schema-findings';
import { MAX_DIAGNOSTICS, type LoadOptions } from '../types';
import { Validator } from '../validator';

const json = (schema: unknown) => ({ 'application/json': { schema } });
const answers = (schema: unknown) => ({ responses: { 200: { description: 'OK', content: json(schema) } } });

/** A document whose operations are `paths`, with what `extra` adds */
const document = (paths: object, extra: object = {}): Record<string, unknown> => ({
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1' },
  servers: [{ url: 'https://api.example.com' }],
  paths,
  ...extra,
});

const found = (doc: object) => schemaFindings(doc).map(({ path, message }) => `${path}: ${message}`);
const paths = (doc: object) => schemaFindings(doc).map(({ path }) => path);
const notASchema = (value: string, consequence = 'any value is accepted') =>
  `A schema must be an object or a boolean, found ${value}; ${consequence}`;

const containsItself = (at: string) =>
  `The schema contains itself (at "${at}"); a tool describes it once, and accepts any value where it comes again`;

describe('a value that is no schema, where a schema belongs (issue #123)', () => {
  it('is found wherever a schema holds one, with its place', () => {
    const schema = {
      type: 'object',
      properties: { id: { type: 'string' }, name: null, tags: { type: 'array', items: { properties: { a: null } } } },
      patternProperties: { '^x-': 7 },
      $defs: { unused: 'text' },
      definitions: { old: null },
      dependentSchemas: { id: [] },
      allOf: [{}, null],
      anyOf: [null],
      oneOf: [null],
      prefixItems: [null],
      items: null,
      additionalProperties: null,
    };
    const at = '/paths/~1pets/get/responses/200/content/application~1json/schema';

    expect(found(document({ '/pets': { get: answers(schema) } }))).toEqual([
      `${at}/properties/name: ${notASchema('null')}`,
      `${at}/patternProperties/^x-: ${notASchema('7')}`,
      `${at}/$defs/unused: ${notASchema('"text"')}`,
      `${at}/definitions/old: ${notASchema('null')}`,
      `${at}/dependentSchemas/id: ${notASchema('an array')}`,
      `${at}/allOf/1: ${notASchema('null')}`,
      `${at}/anyOf/0: ${notASchema('null')}`,
      `${at}/oneOf/0: ${notASchema('null')}`,
      `${at}/prefixItems/0: ${notASchema('null')}`,
      `${at}/items: ${notASchema('null')}`,
      `${at}/additionalProperties: ${notASchema('null')}`,
      `${at}/properties/tags/items/properties/a: ${notASchema('null')}`,
    ]);
  });

  it('is left out, and the message says so, where `{}` would refuse values', () => {
    const at = '/paths/~1pets/get/responses/200/content/application~1json/schema';

    expect(found(document({ '/pets': { get: answers({ not: null, contains: null, if: 3, then: {} }) } }))).toEqual([
      `${at}/not: \`not\` must be a schema (an object or a boolean), found null; it is left out`,
      `${at}/contains: \`contains\` must be a schema (an object or a boolean), found null; it is left out`,
      `${at}/if: \`if\` must be a schema (an object or a boolean), found 3; it is left out, and with it \`then\``,
    ]);
  });

  it('finds nothing in correct schemas, booleans, a member that is undefined and malformed maps included', () => {
    const schema = {
      properties: { a: true, b: false, c: undefined, d: {} },
      additionalProperties: false,
      unevaluatedItems: true,
      items: { type: 'string' },
      not: { type: 'null' },
      contains: undefined,
      'x-shape': null,
      default: null,
      enum: [null],
      example: null,
    };
    expect(found(document({ '/pets': { get: answers(schema) } }))).toEqual([]);
    for (const paths of [undefined, null, [], 'x', { '/a': null }, { '/a': { get: { responses: 3 } } }]) {
      expect(found({ ...document({}), paths })).toEqual([]);
    }
  });

  it('reads the schemas generation reads: parameters, the media type selected, streams', () => {
    const doc = document({
      '/pets': {
        parameters: [
          { name: 'a', in: 'query', schema: null },
          { name: 'b', in: 'query', content: json({ items: null }) },
        ],
        get: {
          parameters: [
            { name: 'q', in: 'querystring', schema: { items: null }, content: json({ items: null }) },
            { name: 'c', in: 'query', schema: null, content: json({}) },
            { name: 'd', in: 'query' },
            null,
          ],
          responses: {
            200: {
              description: 'OK',
              content: {
                'text/html': { schema: { items: null } },
                'application/json': { schema: { items: null } },
                'application/jsonl': { itemSchema: { items: null } },
              },
            },
            default: { description: 'Error', content: json({ items: null }) },
            '20': { description: 'No status', content: json({ items: null }) },
            204: { description: 'Nothing' },
          },
        },
        post: { requestBody: { content: { 'text/plain': { schema: { items: null } }, ...json({ items: null }) } } },
      },
      '/none': { parameters: [{ name: 'a', in: 'query', schema: null }] },
    });

    expect(paths(doc)).toEqual([
      '/paths/~1pets/parameters/0/schema',
      '/paths/~1pets/parameters/1/content/application~1json/schema/items',
      '/paths/~1pets/get/parameters/0/content/application~1json/schema/items',
      '/paths/~1pets/get/responses/200/content/application~1json/schema/items',
      '/paths/~1pets/get/responses/200/content/application~1jsonl/itemSchema/items',
      '/paths/~1pets/get/responses/default/content/application~1json/schema/items',
      '/paths/~1pets/post/requestBody/content/application~1json/schema/items',
    ]);
  });

  it('names a media type whose schema is null, also when another one is read because of it', () => {
    const content = { ...json(null), 'application/xml': { schema: { type: 'string' } } };
    const doc = document({
      '/pets': { post: { requestBody: { content }, responses: { 200: { description: 'OK', content: json(null) } } } },
    });

    expect(found(doc)).toEqual([
      `/paths/~1pets/post/requestBody/content/application~1json/schema: ${notASchema('null', 'the media type is read as one without a schema')}`,
      `/paths/~1pets/post/responses/200/content/application~1json/schema: ${notASchema('null', 'the media type is read as one without a schema')}`,
    ]);
  });

  it('reads the operations of additionalOperations', () => {
    const doc = document(
      { '/pets': { additionalOperations: { LINK: answers({ items: null }) } } },
      { openapi: '3.2.0' },
    );
    expect(paths(doc)).toEqual([
      '/paths/~1pets/additionalOperations/LINK/responses/200/content/application~1json/schema/items',
    ]);
  });
});

describe('a keyword with a value JSON Schema does not allow (issue #115)', () => {
  const pet = {
    type: 'object',
    properties: {
      age: { type: 'int' },
      name: { type: 'string', required: true },
      status: { type: 'string', enum: [] },
      phone: { type: 'string', pattern: '^\\d{3}\\-\\d{4}$' },
      code: { type: 'string', pattern: '(' },
      tags: { type: 'array', items: { type: ['string', null] }, minItems: '1' },
    },
    patternProperties: { '[': {} },
    additionalProperties: false,
  };
  const doc = document(
    {
      '/pets': {
        get: { operationId: 'list', ...answers({ type: 'array', items: { $ref: '#/components/schemas/Pet' } }) },
      },
      '/pet': {
        post: {
          operationId: 'add',
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', maximum: '10' } }],
          requestBody: { content: json({ $ref: '#/components/schemas/Pet' }) },
          ...answers({ $ref: '#/components/schemas/Pet' }),
        },
      },
    },
    { components: { schemas: { Pet: pet } } },
  );
  const wrong = [
    '/components/schemas/Pet/patternProperties/[',
    '/components/schemas/Pet/properties/age/type',
    '/components/schemas/Pet/properties/name/required',
    '/components/schemas/Pet/properties/status/enum',
    '/components/schemas/Pet/properties/code/pattern',
    '/components/schemas/Pet/properties/tags/minItems',
    '/components/schemas/Pet/properties/tags/items/type/1',
  ];

  it('is reported once at its place, however many operations use it, but not a pattern that can be kept', () => {
    expect(paths(doc)).toEqual([...wrong, '/paths/~1pet/post/parameters/0/schema/maximum']);
    expect(found(doc)[2]).toBe(
      `${wrong[2]}: \`required\` must be a list of property names, each once, found true; it is left out`,
    );
  });

  it.each([true, false])('keeps the document valid and every tool usable, with `validate: %p`', async (validate) => {
    const generator = await OpenAPIToolGenerator.fromJSON(doc, { validate });
    const tools = await generator.generateTools();
    const diagnostics = generator.getDiagnostics();
    const result = await generator.validate();

    expect(result.valid).toBe(true);
    expect(result.warnings?.map(({ code, path }) => [code, path])).toEqual(
      diagnostics.map(({ code, path }) => [code, path]),
    );
    expect(diagnostics.map(({ code, path }) => [code, path])).toEqual(
      paths(doc).map((path) => ['INVALID_SCHEMA', path]),
    );

    expect(tools.map(({ name }) => name)).toEqual(['add', 'list']);
    const [add, list] = tools;
    for (const [schema, value] of [
      [add.inputSchema, { limit: 3, body: { age: 'three', status: 'lost', tags: [null], other: 1 } }],
      [add.outputSchema, { age: 'three', status: 'lost', tags: [null], other: 1 }],
      [list.inputSchema, {}],
      [list.outputSchema, [{ age: 3 }]],
    ] as const) {
      const ajv = new Ajv2020({ strict: false, validateFormats: false });
      expect(ajv.validateSchema(schema!)).toBe(true);
      expect(ajv.validate(schema!, value)).toBe(true);
    }
    // What the document says correctly still holds
    expect(new Ajv2020({ strict: false }).validate(add.outputSchema!, { name: 5 })).toBe(false);
    expect(add.outputSchema).toMatchObject({
      type: 'object',
      properties: {
        age: {},
        name: { type: 'string' },
        status: { type: 'string' },
        phone: { type: 'string', pattern: '^\\d{3}-\\d{4}$' },
        code: { type: 'string' },
        tags: { type: 'array', items: {} },
      },
    });
    expect(add.outputSchema).toHaveProperty('patternProperties', {});
    expect(add.outputSchema).not.toHaveProperty('additionalProperties');
  });

  it('is found in the schemas of `dependencies`, whose lists hold names', () => {
    const dependencies = { a: { type: 'int' }, b: ['c'], c: null, d: { items: null } };
    const at = '/paths/~1a/get/responses/200/content/application~1json/schema/dependencies';
    expect(paths(document({ '/a': { get: answers({ dependencies }) } }))).toEqual([
      `${at}/a/type`,
      `${at}/c`,
      `${at}/d/items`,
    ]);
  });

  it('is not a list of `items` where the document names a dialect that has it', () => {
    const tuple = { type: 'array', items: [{ type: 'string' }, { type: 'int' }] };
    const read = (jsonSchemaDialect: unknown, openapi = '3.1.0', schema: object = tuple) =>
      paths({ ...document({ '/a': { get: answers(schema) } }, { openapi }), jsonSchemaDialect });
    const at = '/paths/~1a/get/responses/200/content/application~1json/schema/items';

    for (const dialect of ['http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2019-09/schema'])
      expect(read(dialect)).toEqual([`${at}/1/type`]);
    expect(read('http://json-schema.org/draft-07/schema#', '3.1.0', { ...tuple, additionalItems: false })).toEqual([
      at,
      `${at}/1/type`,
    ]);
    // OpenAPI 3.0 has no such field
    expect(read('http://json-schema.org/draft-07/schema#', '3.0.3')).toEqual([at, `${at}/1/type`]);
    for (const dialect of ['https://json-schema.org/draft/2020-12/schema', { toString: 1 }, undefined])
      expect(read(dialect)).toEqual([at, `${at}/1/type`]);
  });
});

describe('references', () => {
  it('names a shared component once, at its own place, however it is reached', () => {
    const pet = { $ref: '#/components/schemas/Pet' };
    const doc = document(
      {
        '/a': { get: { parameters: [{ $ref: '#/components/parameters/P' }], ...answers(pet) } },
        '/b': {
          get: { parameters: [{ $ref: '#/components/parameters/P' }], ...answers({ type: 'array', items: pet }) },
        },
        '/c': { get: { responses: { 200: { $ref: '#/components/responses/R' } } } },
        '/d': { get: { responses: { 200: { $ref: '#/components/responses/R' } } } },
        '/e': { $ref: '#/components/pathItems/E' },
        '/f': {
          post: {
            requestBody: { $ref: '#/components/requestBodies/B' },
            ...answers({ $ref: '#/components/schemas/a~1b' }),
          },
        },
      },
      {
        components: {
          schemas: {
            Pet: {
              type: 'object',
              properties: { name: null, friend: pet, nothing: { $ref: '#/components/schemas/Nothing' } },
            },
            Nothing: null,
            'a/b': { items: null, allOf: [{ $ref: '#/components/schemas/Nothing' }] },
          },
          parameters: { P: { name: 'p', in: 'query', schema: null } },
          responses: { R: { description: 'R', content: json(7) } },
          pathItems: { E: { get: answers(pet), parameters: [{ name: 'e', in: 'query', schema: null }] } },
          requestBodies: { B: { content: json(null) } },
        },
      },
    );

    expect(paths(doc)).toEqual([
      '/components/parameters/P/schema',
      '/components/schemas/Pet/properties/name',
      '/components/schemas/Nothing',
      '/components/responses/R/content/application~1json/schema',
      '/components/pathItems/E/parameters/0/schema',
      '/components/requestBodies/B/content/application~1json/schema',
      '/components/schemas/a~1b/items',
      // The pet that has a friend
      '/components/schemas/Pet',
    ]);
  });

  it('ends on references that lead back to themselves or to another document', () => {
    const doc = document(
      {
        '/a': {
          get: {
            parameters: [{ $ref: '#/components/parameters/Loop' }],
            ...answers({ $ref: '#/components/schemas/Loop' }),
          },
        },
        '/c': { get: answers({ $ref: 'other.json#/Pet' }) },
        '/d': { $ref: 'other.json#/paths/d' },
        '/e': { get: answers({ $ref: '#' }) },
      },
      {
        components: {
          parameters: { Loop: { $ref: '#/components/parameters/Loop' } },
          schemas: { Loop: { $ref: '#/components/schemas/Loop' } },
        },
      },
    );
    expect(found(doc)).toEqual([`/components/schemas/Loop: ${containsItself('/components/schemas/Loop')}`]);
  });

  it('are read as what they lead to where they stand for the value of a keyword', async () => {
    const lists = {
      names: { id: { type: 'string' }, name: null },
      required: ['id', 7],
      members: [{ type: 'string' }, null],
      currencies: ['EUR', 'USD'],
      text: 'EUR',
    };
    const schema = {
      properties: { $ref: '#/x-lists/names' },
      required: { $ref: '#/x-lists/required' },
      anyOf: { $ref: '#/x-lists/members' },
      enum: { $ref: '#/x-lists/currencies' },
      type: { $ref: '#/x-lists/text' },
      not: { $ref: '#/x-lists/text' },
      items: { $ref: '#/x-lists/members' },
      title: { $ref: '#/x-lists/nowhere' },
      // No keyword of a schema, and data: a `$ref` in them is not looked at
      'x-color': { $ref: '#fff' },
      default: { $ref: '#/x-lists/nowhere' },
    };
    const doc = document({ '/pets': { get: answers(schema) } }, { 'x-lists': lists });
    const at = '/paths/~1pets/get/responses/200/content/application~1json/schema';
    const types = '"array", "boolean", "integer", "null", "number", "object", "string"';

    expect(found(doc)).toEqual([
      `${at}/title: The $ref "#/x-lists/nowhere" leads to nothing in the document; it is read as an empty object`,
      '/x-lists/required/1: `required` must be a list of property names, each once, found 7; this entry is left out',
      `${at}/type: \`type\` must be one of ${types}, or a list of them, each once, found "EUR"; it is left out`,
      `${at}/not: \`not\` must be a schema (an object or a boolean), found "EUR"; it is left out`,
      `${at}/items: \`items\` must be one schema (an object or a boolean), found an array; it is read as \`prefixItems\``,
      `/x-lists/names/name: ${notASchema('null')}`,
      `/x-lists/members/1: ${notASchema('null')}`,
    ]);
    const generator = await OpenAPIToolGenerator.fromJSON(doc);
    const [{ outputSchema }] = await generator.generateTools();
    const member = { type: 'string' };
    expect(outputSchema).toMatchObject({
      properties: { id: member, name: {} },
      required: ['id'],
      anyOf: [member, {}],
      enum: ['EUR', 'USD'],
      prefixItems: [member, {}],
    });
    expect(Object.keys(outputSchema as object)).toEqual(expect.not.arrayContaining(['type', 'not', 'items', 'title']));
  });

  it('are no such value in the tools made with `dereference: false`', async () => {
    const schema = { type: 'string', enum: { $ref: '#/x-currencies' } };
    const doc = document({ '/pets': { get: { operationId: 'a', ...answers(schema) } } }, { 'x-currencies': ['EUR'] });
    const generator = await OpenAPIToolGenerator.fromJSON(doc, { dereference: false });
    const [{ outputSchema }] = await generator.generateTools();
    expect(outputSchema).not.toHaveProperty('enum');
    expect(generator.getDiagnostics().map(({ message }) => message)).toEqual([
      '`enum` must be a list of values, found an object; it is left out',
    ]);
  });

  it('reads what stands beside a $ref only where the version applies it', () => {
    const responses = answers({ $ref: '#/components/schemas/Pet', items: null, description: 'A pet' });
    const doc = (openapi: string) =>
      document({ '/a': { get: responses } }, { openapi, components: { schemas: { Pet: { type: 'array' } } } });

    expect(paths(doc('3.0.4'))).toEqual([]);
    expect(paths(doc('3.1.1'))).toEqual(['/paths/~1a/get/responses/200/content/application~1json/schema/items']);
  });

  it('gives a dereferenced document the places its author wrote', async () => {
    const doc = document(
      {
        '/a': { get: answers({ $ref: '#/components/schemas/Pet' }) },
        '/b': { get: answers({ $ref: '#/components/schemas/Pet' }) },
      },
      { components: { schemas: { Pet: { type: 'object', properties: { name: null } } } } },
    );
    const generator = await OpenAPIToolGenerator.fromJSON(doc);
    const written = await generator.validate();
    await generator.generateTools();

    expect(generator.getDocument()).not.toBe(doc);
    expect(written.warnings?.map(({ path }) => path)).toEqual([
      '/paths//a/get/operationId',
      '/paths//b/get/operationId',
      '/components/schemas/Pet/properties/name',
    ]);
    expect(await new Validator().validate(generator.getDocument())).toEqual(written);
    expect(generator.getDiagnostics().map(({ path }) => path)).toEqual(written.warnings?.map(({ path }) => path));
  });
});

describe('a reference that leads to nothing (issue #133)', () => {
  const nowhere = (kind: string) => ({ $ref: `#/components/${kind}/Nope` });
  const at = '/paths/~1a/get/responses/200/content/application~1json/schema';
  const operations = {
    '/a': { get: answers({ properties: { size: { $ref: '#size' }, code: nowhere('schemas') } }) },
    '/b': { get: answers(nowhere('schemas')) },
    '/c': {
      post: {
        parameters: [nowhere('parameters')],
        requestBody: nowhere('requestBodies'),
        responses: { 200: nowhere('responses') },
      },
    },
    '/d': nowhere('pathItems'),
  };
  const unresolved = [
    `${at}/properties/size: The $ref "#size" leads to nothing in the document; any value is accepted`,
    `${at}/properties/code: The $ref "#/components/schemas/Nope" leads to nothing in the document; any value is accepted`,
    '/paths/~1b/get/responses/200/content/application~1json/schema: The $ref "#/components/schemas/Nope" leads to nothing in the document; any value is accepted',
    '/paths/~1c/post/parameters/0: The $ref "#/components/parameters/Nope" leads to nothing in the document; it is read as an empty object',
    '/paths/~1c/post/requestBody: The $ref "#/components/requestBodies/Nope" leads to nothing in the document; it is read as an empty object',
    '/paths/~1c/post/responses/200: The $ref "#/components/responses/Nope" leads to nothing in the document; it is read as an empty object',
    '/paths/~1d: The $ref "#/components/pathItems/Nope" leads to nothing in the document; it is read as an empty object',
  ];

  it.each(['3.0.3', '3.1.0', '3.2.0'])('is found at its place in a %s document', (openapi) => {
    const doc = document(operations, { openapi });
    expect(found(doc)).toEqual(unresolved);
    expect(new Set(schemaFindings(doc).map(({ code, severity }) => `${severity} ${code}`))).toEqual(
      new Set(['warning UNRESOLVED_REFERENCE']),
    );
  });

  it('is not one whose name is written with escapes', async () => {
    const schemas = { 'My Pet': {}, 'A%20Pet': {} };
    const read = (name: string) =>
      document({ '/a': { get: answers({ $ref: `#/components/schemas/${name}` }) } }, { components: { schemas } });
    expect(found(read('My%20Pet'))).toEqual([]);
    // A name that only looks written with one
    expect(found(read('A%20Pet'))).toEqual([]);
    const nothing = 'The $ref "#/components/schemas/No%20Pet" leads to nothing in the document';
    expect(found(read('No%20Pet'))).toEqual([`${at}: ${nothing}; any value is accepted`]);

    const generator = await OpenAPIToolGenerator.fromJSON(read('No%20Pet'), { dereference: false });
    const { warnings } = await generator.validate();
    expect(warnings?.map(({ message }) => message)).toContain(`${nothing}; the tool keeps it as written`);
  });

  it('is found in a Swagger 2.0 document', () => {
    const responses = { 200: { description: 'OK', schema: { $ref: '#/definitions/Nope' } } };
    const doc = { swagger: '2.0', info: { title: 'Pets', version: '1' }, paths: { '/a': { get: { responses } } } };
    expect(found(doc)).toEqual([
      '/paths/~1a/get/responses/200/schema: The $ref "#/definitions/Nope" leads to nothing in the document; any value is accepted',
    ]);
  });

  it('is named once where many operations share it, and not where a name of a schema leads', () => {
    const schemas = {
      Pet: { $id: 'https://example.com/pet', $defs: { tag: { $anchor: 'tag', type: 'int' } }, items: { $ref: '#tag' } },
      Tag: { properties: { a: { $ref: '#/components/schemas/Nope' } } },
    };
    const pet = { anyOf: [{ $ref: '#/components/schemas/Pet' }, { $ref: '#/components/schemas/Tag' }] };
    const doc = document({ '/a': { get: answers(pet) }, '/b': { get: answers(pet) } }, { components: { schemas } });
    expect(paths(doc)).toEqual([
      // Behind the anchor
      '/components/schemas/Pet/$defs/tag/type',
      '/components/schemas/Tag/properties/a',
    ]);
    // OpenAPI 3.0 has no anchors
    expect(paths({ ...doc, openapi: '3.0.3' })).toEqual([
      '/components/schemas/Pet/$defs/tag/type',
      '/components/schemas/Pet/items',
      '/components/schemas/Tag/properties/a',
    ]);
  });

  it('is in the warnings and the diagnostics, and the document still loads', async () => {
    for (const validate of [true, false]) {
      const generator = await OpenAPIToolGenerator.fromJSON(document({ '/b': operations['/b'] }), { validate });
      expect(await generator.generateTools()).toHaveLength(1);
      const { valid, warnings } = await generator.validate();
      expect(valid).toBe(true);
      for (const list of [warnings, generator.getDiagnostics()])
        expect(list?.filter(({ code }) => code === 'UNRESOLVED_REFERENCE').map(({ path }) => path)).toEqual([
          '/paths/~1b/get/responses/200/content/application~1json/schema',
        ]);
    }
  });

  it('is kept by a tool made without dereferencing, which says so', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      document({ '/a': operations['/a'], '/d': operations['/d'] }),
      { dereference: false },
    );
    const { warnings } = await generator.validate();
    // What is no schema costs the tool, and generation reports that itself
    expect(warnings?.filter(({ code }) => code === 'UNRESOLVED_REFERENCE')).toEqual([
      expect.objectContaining({
        path: `${at}/properties/size`,
        message: 'The $ref "#size" leads to nothing in the document; the tool keeps it as written',
      }),
      expect.objectContaining({ path: `${at}/properties/code` }),
    ]);
  });
});

describe('a part that many operations share', () => {
  // How often the parts are read is counted: a time limit says little on a busy machine
  const SIZE = 100;
  type Read = () => void;
  const string = { type: 'string' };
  const list = <T>(value: (index: number) => T) => Array.from({ length: SIZE }, (_, index) => value(index));
  const map = (value: (index: number) => object, prefix = 'n') =>
    Object.fromEntries(list((index) => [`${prefix}${index}`, value(index)]));

  /** A list or map whose `read` hears each time an entry is read */
  const watched = <T extends object>(read: Read, value: T): T =>
    new Proxy(value, { get: (target, key) => (read(), Reflect.get(target, key)) });
  const content = (read: Read) =>
    watched(
      read,
      map(() => ({ schema: string }), 'application/x'),
    );
  const parameters = (read: Read) =>
    watched(
      read,
      list((index) => ({ name: `q${index}`, in: 'query', schema: string })),
    );
  /** `n0` refers to `n1` and so on, the last one to `end`; `read` hears each time one of them is */
  const chain = (at: string, read: Read, end: object) => ({
    components: {
      [at]: {
        ...map((index) =>
          Object.defineProperty({}, '$ref', { get: () => (read(), `#/components/${at}/n${index + 1}`) }),
        ),
        [`n${SIZE}`]: end,
      },
    },
  });
  const to = (at: string) => ({ $ref: `#/components/${at}/n0` });
  const responses = { 200: { description: 'OK' } };

  type Shared = (read: Read) => { operation?: () => object; item?: () => object; extra?: object };
  const post = (requestBody: () => object) => ({ operation: () => ({ requestBody: requestBody(), responses }) });
  const answer = (response: () => object) => ({ operation: () => ({ responses: { 200: response() } }) });

  it.each<[string, Shared]>([
    [
      'a request body',
      (read) => ({
        ...post(() => to('requestBodies')),
        extra: { components: { requestBodies: { n0: { content: content(read) } } } },
      }),
    ],
    [
      'a chain of request bodies',
      (read) => ({
        ...post(() => to('requestBodies')),
        extra: chain('requestBodies', read, { content: json(string) }),
      }),
    ],
    [
      'a response',
      (read) => ({
        ...answer(() => to('responses')),
        extra: { components: { responses: { n0: { description: 'OK', content: content(read) } } } },
      }),
    ],
    [
      'a chain of responses',
      (read) => ({ ...answer(() => to('responses')), extra: chain('responses', read, { description: 'OK' }) }),
    ],
    [
      'a chain of media types',
      (read) => ({
        ...answer(() => ({ description: 'OK', content: { 'application/json': to('mediaTypes') } })),
        extra: chain('mediaTypes', read, { schema: string }),
      }),
    ],
    [
      'a chain of parameters',
      (read) => ({
        operation: () => ({ parameters: [to('parameters')], responses }),
        extra: chain('parameters', read, { name: 'q', in: 'query', schema: string }),
      }),
    ],
    [
      'a chain of schemas',
      (read) => ({
        ...answer(() => ({ description: 'OK', content: json(to('schemas')) })),
        extra: chain('schemas', read, string),
      }),
    ],
    [
      'a path item',
      (read) => ({
        item: () => to('pathItems'),
        extra: { components: { pathItems: { n0: { parameters: parameters(read), get: { responses } } } } },
      }),
    ],
    [
      'a chain of path items',
      (read) => ({ item: () => to('pathItems'), extra: chain('pathItems', read, { get: { responses } }) }),
    ],
    // What a YAML alias makes: one object in several places
    [
      'the content of a request body, by an alias',
      (read) => {
        const alias = content(read);
        return post(() => ({ content: alias }));
      },
    ],
    [
      'the content of a response, by an alias',
      (read) => {
        const alias = content(read);
        return answer(() => ({ description: 'OK', content: alias }));
      },
    ],
    [
      'the content of a parameter, by an alias',
      (read) => {
        const alias = content(read);
        return { operation: () => ({ parameters: [{ name: 'q', in: 'query', content: alias }], responses }) };
      },
    ],
    [
      'a list of parameters, by an alias',
      (read) => {
        const alias = parameters(read);
        return { operation: () => ({ parameters: alias, responses }) };
      },
    ],
    [
      'the responses, by an alias',
      (read) => {
        const alias = watched(read, Object.fromEntries(list((index) => [200 + index, { description: 'OK' }])));
        return { operation: () => ({ responses: alias }) };
      },
    ],
  ])('is read once: %s', (_name, shared) => {
    const reads = (operations: number) => {
      let count = 0;
      const { operation, item, extra } = shared(() => count++);
      const items = Array.from({ length: operations }, (_, index) => [
        `/p${index}`,
        item?.() ?? { get: operation?.(), post: operation?.() },
      ]);
      expect(paths(document(Object.fromEntries(items), { openapi: '3.2.0', ...extra }))).toEqual([]);
      return count;
    };
    expect(reads(1)).toBeGreaterThanOrEqual(SIZE);
    // Each operation reads its own reference to the part, not the part: that would be 10,000 more
    expect(reads(SIZE)).toBeLessThan(reads(1) + 5 * SIZE);
  });

  it('is read for each kind of method that chooses its media type in another way', () => {
    // For POST the media type with a schema is read, for GET the preferred one (`requestBodyMediaType`)
    const requestBody = { $ref: '#/components/requestBodies/n0' };
    const body = { content: { 'application/json': {}, 'text/plain': { schema: { items: null } } } };
    const only = (operations: object) =>
      paths(document({ '/a': operations }, { components: { requestBodies: { n0: body } } }));
    const finding = ['/components/requestBodies/n0/content/text~1plain/schema/items'];

    expect(only({ get: { requestBody, responses } })).toEqual([]);
    expect(only({ get: { requestBody, responses }, post: { requestBody, responses } })).toEqual(finding);
    expect(
      only({ get: { requestBody, responses }, put: { requestBody, responses }, post: { requestBody, responses } }),
    ).toEqual(finding);
  });

  it('is reported once when it is no object', () => {
    const items = map(() => ({ get: answers({ $ref: '#/components/schemas/Nothing' }) }), '/p');
    expect(found(document(items, { components: { schemas: { Nothing: null } } }))).toEqual([
      `/components/schemas/Nothing: ${notASchema('null')}`,
    ]);

    // Two responses with one Media Type Object
    const media = { schema: null };
    const twice = {
      200: { description: 'OK', content: { 'a/a': media } },
      201: { description: 'OK', content: { 'a/a': media } },
    };
    expect(paths(document({ '/a': { get: { responses: twice } } }))).toEqual([
      '/paths/~1a/get/responses/200/content/a~1a/schema',
    ]);
  });
});

describe('a reference that does not start with `#`, or is percent-encoded', () => {
  const documentUri = 'https://specs.example.com/shop.json';
  const doc = (start: string) =>
    document(
      {
        '/a': {
          post: {
            parameters: [{ $ref: `${start}/components/parameters/q%20q` }],
            requestBody: { $ref: `${start}/components/requestBodies/b%7Eb` },
            ...answers({ $ref: `${start}/components/schemas/s%20s` }),
          },
        },
      },
      {
        components: {
          parameters: { 'q q': { name: 'q', in: 'query', schema: { items: null } } },
          requestBodies: { 'b~b': { content: json({ allOf: [null] }) } },
          schemas: { 's s': { properties: { a: null } } },
        },
      },
    );
  const findings = [
    '/components/parameters/q q/schema/items',
    '/components/requestBodies/b~0b/content/application~1json/schema/allOf/0',
    '/components/schemas/s s/properties/a',
  ];
  const reported = async (start: string, options: LoadOptions) => {
    const generator = await OpenAPIToolGenerator.fromJSON(doc(start.replace('~', '~0')), options);
    const { warnings } = await generator.validate();
    await generator.generateTools();
    const both = [warnings, generator.getDiagnostics()].map((list) =>
      list
        ?.filter(({ code }) => code === 'INVALID_SCHEMA')
        .map(({ path }) => path)
        .sort(),
    );
    expect(both[1]).toEqual(both[0]);
    return both[0];
  };

  it.each<[string, string, LoadOptions]>([
    ['the URI of the document', `${documentUri}#`, { documentUri }],
    ['its URI, without validation', `${documentUri}#`, { documentUri, validate: false }],
    ['its URI, with `dereference: false`', `${documentUri}#`, { documentUri, dereference: false }],
    ['a relative URI of it', 'shop.json#', { documentUri }],
    ['a `#`', '#', {}],
    ['a `#`, without validation', '#', { validate: false }],
    ['a `#`, with `dereference: false`', '#', { dereference: false }],
    ['a `#`, with `dereference: false` and no validation', '#', { dereference: false, validate: false }],
  ])('is followed: %s', async (_label, start, options) => {
    expect(await reported(start, options)).toEqual(findings);
  });

  it('is not followed where the tools do not have what it names', async () => {
    expect(
      await reported('https://specs.example.com/other.json#', { documentUri, dereference: false, validate: false }),
    ).toEqual([]);
  });

  it('is read by each generator of one document in its own way', async () => {
    // Without its first slash it is no JSON Pointer, which only dereferencing reads all the same
    const shared = JSON.parse(JSON.stringify(doc('#')).replaceAll('#/', '#')) as object;
    const strict = await OpenAPIToolGenerator.fromJSON(shared, { dereference: false });
    const dereferencing = await OpenAPIToolGenerator.fromJSON(shared);
    const count = async (generator: OpenAPIToolGenerator) =>
      (await generator.validate()).warnings?.filter(({ code }) => code === 'INVALID_SCHEMA').length;
    expect([await count(strict), await count(dereferencing), await count(strict)]).toEqual([0, 3, 0]);
  });
});

describe('Swagger 2.0', () => {
  const swagger = {
    swagger: '2.0',
    info: { title: 'Pets', version: '1' },
    host: 'api.example.com',
    paths: {
      '/pets': {
        post: {
          operationId: 'addPet',
          parameters: [
            { name: 'pet', in: 'body', schema: { $ref: '#/definitions/Pet' } },
            { name: 'q', in: 'query', type: 'string', schema: null },
            { name: 'ids', in: 'query', required: true, type: 'array', items: { type: 'int' }, maxItems: '5' },
          ],
          responses: { 200: { description: 'OK', schema: { type: 'array', items: null } } },
        },
      },
      '/any': {
        post: {
          operationId: 'any',
          parameters: [{ name: 'any', in: 'body', schema: null }],
          responses: { 200: { description: 'OK', schema: { type: 'array', items: [null] } } },
        },
      },
    },
    definitions: { Pet: { type: 'object', properties: { id: { type: 'integer' }, name: null } } },
  };

  it('is read as written, and its tools are made', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(swagger);
    const { valid, warnings } = await generator.validate();
    const tools = await generator.generateTools();

    expect(valid).toBe(true);
    expect(warnings?.map(({ path }) => path)).toEqual([
      '/paths/~1pets/post/parameters/2/maxItems',
      '/paths/~1pets/post/parameters/2/items/type',
      '/paths/~1pets/post/responses/200/schema/items',
      '/definitions/Pet/properties/name',
      '/paths/~1any/post/parameters/0/schema',
    ]);
    expect(tools.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {})])).toEqual([
      ['any', ['body']],
      ['addPet', ['q', 'ids', 'id', 'name']],
    ]);
    expect(
      generator
        .getDiagnostics()
        .filter(({ code }) => code === 'INVALID_SCHEMA')
        .map(({ document }) => document),
    ).toEqual(['source', 'source', 'source', 'source', 'source']);
  });
});

describe('a Swagger 2.0 response without a schema of its own', () => {
  const response = (schema: unknown) => ({
    swagger: '2.0',
    info: { title: 'Pets', version: '1' },
    host: 'api.example.com',
    paths: { '/a': { get: { operationId: 'a', responses: { 200: { description: 'OK', schema } } } } },
  });

  it('says that `schema: null` leaves no body, not that any value is accepted', async () => {
    expect(found(response(null))).toEqual([
      `/paths/~1a/get/responses/200/schema: ${notASchema('null', 'the response is read as one without a body')}`,
    ]);
    const [tool] = await (await OpenAPIToolGenerator.fromJSON(response(null))).generateTools();
    expect(tool.outputSchema).toMatchObject({ type: 'null' });
  });

  it('finds nothing in one without `schema`, or with a correct one', () => {
    expect([response(undefined), response({ type: 'string' })].flatMap(found)).toEqual([]);
  });
});

describe('limits', () => {
  const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, null]));

  it('lists the first hundred findings, and says how many more there are', () => {
    // Twice the same, as a YAML alias makes it: what is not listed is counted once too
    const shared = { properties: many(150) };
    const doc = (count: number) =>
      document({
        '/a': { get: answers({ properties: many(count) }) },
        '/b': { get: answers({ anyOf: [shared, shared] }) },
      });

    const findings = schemaFindings(doc(5_000));
    expect(findings).toHaveLength(101);
    expect(findings[99].path).toMatch(/\/p99$/);
    expect(findings[100]).toEqual({
      severity: 'warning',
      code: 'DIAGNOSTICS_TRUNCATED',
      message: 'The schemas hold 5050 more mistakes; only the first 100 are listed',
    });
    expect(found(document({ '/a': { get: answers({ properties: many(100) }) } }))).toHaveLength(100);
    expect(schemaFindings(document({ '/a': { get: answers({ properties: many(101) }) } })).at(-1)?.message).toBe(
      'The schemas hold 1 more mistake; only the first 100 are listed',
    );
  });

  it('counts responses with a wrong description apart: they hide no mistake of a schema', () => {
    const findings = (count: number) => {
      const responses = Object.fromEntries(
        Array.from({ length: count }, (_, index) => [100 + index, { description: index }]),
      );
      return schemaFindings(document({ '/a': { get: { responses } }, '/b': { get: answers({ type: 'objekt' }) } }));
    };
    const listed = findings(102);
    expect(listed).toHaveLength(102);
    expect(listed[0]).toMatchObject({ code: 'INVALID_SCHEMA', message: expect.stringContaining('objekt') });
    expect(listed[1]).toMatchObject({ code: 'INVALID_FIELD_TYPE', path: '/paths/~1a/get/responses/100/description' });
    const last = (count: number) => findings(count).at(-1);
    expect(last(102)).toEqual({
      severity: 'warning',
      code: 'DIAGNOSTICS_TRUNCATED',
      message: '2 more fields have a wrong type; only the first 100 are listed',
    });
    expect(last(101)?.message).toMatch(/^1 more field has a wrong type;/);
    expect(last(100)?.code).toBe('INVALID_FIELD_TYPE');
  });

  it('reports a field of a parameter that says how it is written, and is a map or a list', () => {
    const parameter = {
      name: 'a',
      in: 'query',
      schema: {},
      style: { $ref: '#/x-map' },
      explode: [],
      allowReserved: {},
    };
    const get = {
      parameters: [{ $ref: '#/components/parameters/A' }, { ...parameter, name: 'b', style: 5, explode: 'no' }],
    };
    const doc = { '/a': { get }, '/b': { get } };
    const fields = (more: object) =>
      schemaFindings(document(doc, { components: { parameters: { A: parameter } }, 'x-map': { k: 1 }, ...more })).map(
        ({ code, message, path }) => `${code} ${path}: ${message}`,
      );
    expect(fields({})).toEqual([
      'INVALID_FIELD_TYPE /x-map: style must be a string, found an object; it is read as absent',
      'INVALID_FIELD_TYPE /components/parameters/A/explode: explode must be a boolean, found an array; it is read as absent',
      'INVALID_FIELD_TYPE /components/parameters/A/allowReserved: allowReserved must be a boolean, found an object; it is read as absent',
      'INVALID_FIELD_TYPE /paths/~1a/get/parameters/1/allowReserved: allowReserved must be a boolean, found an object; it is read as absent',
    ]);
  });

  it('counts media types without a schema too', () => {
    const responses = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [
        100 + index,
        { description: 'R', content: { 'a/a': { schema: null }, 'a/b': { schema: null }, 'a/c': { schema: null } } },
      ]),
    );
    expect(schemaFindings(document({ '/a': { get: { responses } } })).at(-1)?.message).toMatch(/ 1100 more mistakes;/);
  });

  it('leaves room in the diagnostics for what matters more', async () => {
    const mistakes = Array.from({ length: 1_100 }, (_, index) => [`p${index}`, { type: 'string', required: true }]);
    const parameters = [{ name: 'q', in: 'query', required: true, schema: { not: {} } }];
    const generator = await OpenAPIToolGenerator.fromJSON(
      document({
        '/a': { get: answers({ properties: Object.fromEntries(mistakes) }) },
        '/b': { get: { operationId: 'b', parameters, responses: { 204: { description: 'Done' } } } },
      }),
    );
    await generator.generateTools();

    const codes = generator.getDiagnostics().map(({ code }) => code);
    expect(codes).toEqual([
      'NO_OPERATION_ID',
      ...Array(100).fill('INVALID_SCHEMA'),
      'DIAGNOSTICS_TRUNCATED',
      'REQUIRED_INPUT_ACCEPTS_NOTHING',
    ]);
  });

  it('reads a component many operations share once', () => {
    const readsOf = (count: number): number => {
      let reads = 0;
      const properties = {
        get name() {
          reads++;
          return null;
        },
      };
      const get = answers({ $ref: '#/components/schemas/Pet' });
      const operations = Object.fromEntries(Array.from({ length: count }, (_, index) => [`/p${index}`, { get }]));
      expect(paths(document(operations, { components: { schemas: { Pet: { properties } } } }))).toEqual([
        '/components/schemas/Pet/properties/name',
      ]);
      return reads;
    };
    expect(readsOf(500)).toBe(readsOf(1));
  });

  it('reads the lists that references repeat until no tool is made of the document', async () => {
    const twice = ['a', 'a', ...Array.from({ length: 200_000 }, (_, index) => String(index))];
    const schemas = Object.fromEntries(['A', 'B', 'C', 'D'].map((name) => [name, { required: { $ref: '#/x-names' } }]));
    const all = { allOf: Object.keys(schemas).map((name) => ({ $ref: `#/components/schemas/${name}` })) };
    const doc = document({ '/a': { get: answers(all) } }, { components: { schemas }, 'x-names': twice });
    expect(paths(doc)).toEqual(['/x-names/1']);
    const generator = await OpenAPIToolGenerator.fromJSON(doc);
    await expect(generator.generateTools()).rejects.toMatchObject({ context: { rule: 'too-complex' } });
  });

  it('does not walk below a thousand levels, whatever the nesting', () => {
    let deep: object = { items: null };
    for (let level = 0; level < 20_000; level++) deep = { items: deep };
    expect(schemaFindings(document({ '/a': { get: answers({ allOf: [{ items: null }, deep] }) } }))).toHaveLength(1);
  });
});

describe('without validation', () => {
  const doc = document({ '/a': { get: { operationId: 'a', ...answers({ type: 'array', items: null }) } } });

  it('records the findings once, at the first generation or lint', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(doc, { validate: false });
    expect(generator.getDiagnostics()).toEqual([]);
    await generator.lint();
    const recorded = generator.getDiagnostics();
    await generator.generateTools();
    await generator.generateTool('/a', 'get');

    expect(recorded.map(({ code, path }) => `${code} ${path}`)).toEqual([
      'INVALID_SCHEMA /paths/~1a/get/responses/200/content/application~1json/schema/items',
    ]);
    expect(generator.getDiagnostics()).toEqual(recorded);
  });

  it('leaves them to validation when that is on, which lint does not run', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(doc);
    await generator.lint();
    expect(generator.getDiagnostics()).toEqual([]);
    await generator.generateTools();
    expect(generator.getDiagnostics()).toHaveLength(1);
  });
});

describe('a schema that contains itself', () => {
  const to = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  /** `Name: [names]`: an object with a property for each name, which refers to it */
  const schemasOf = (graph: Record<string, string[]>) =>
    Object.fromEntries(
      Object.entries(graph).map(([name, others]) => [
        name,
        { type: 'object', properties: Object.fromEntries(others.map((other) => [other, to(other)])) },
      ]),
    );
  const using = (starts: string[], graph: Record<string, string[]>) =>
    document(Object.fromEntries(starts.map((name) => [`/${name}`, { get: answers(to(name)) }])), {
      components: { schemas: schemasOf(graph) },
    });
  const names = (doc: object) => paths(doc).map((path) => path!.split('/').pop());

  it('is found once, with its place and where it comes again, with and without validation', async () => {
    const doc = using(['Node'], { Node: ['Node'], Other: ['Node'] });
    doc.paths = { ...(doc.paths as object), '/list': { get: answers({ type: 'array', items: to('Node') }) } };
    const finding = {
      severity: 'info',
      code: 'RECURSIVE_SCHEMA',
      message: containsItself('/components/schemas/Node/properties/Node'),
      path: '/components/schemas/Node',
    };
    expect(schemaFindings(doc)).toEqual([finding]);
    for (const validate of [true, false]) {
      const generator = await OpenAPIToolGenerator.fromJSON(doc, { validate });
      const tools = await generator.generateTools();
      expect(tools).toHaveLength(2);
      expect(tools[0].outputSchema!.properties).toEqual({ Node: {} });
      expect(generator.getDiagnostics().filter(({ code }) => code === 'RECURSIVE_SCHEMA')).toEqual([finding]);
    }
  });

  it('is nothing to correct, so validate() does not list it', async () => {
    const recursive = using(['Node'], { Node: ['Node'] });
    const generator = await OpenAPIToolGenerator.fromJSON(recursive);
    const same = await OpenAPIToolGenerator.fromJSON(using(['Node'], { Node: [] }));
    expect(await generator.validate()).toEqual(await same.validate());
    await generator.generateTools();
    expect(await generator.validate()).toEqual(await same.validate());
  });

  it('takes the place of no warning in a full list', async () => {
    const paths = Object.fromEntries(
      Array.from({ length: MAX_DIAGNOSTICS }, (_, index) => [`/${index}#part`, { get: answers(to('Node')) }]),
    );
    const doc = document(paths, { components: { schemas: schemasOf({ Node: ['Node'] }) } });
    const generator = await OpenAPIToolGenerator.fromJSON(doc, { validate: false });
    await generator.generateTools();
    const listed = generator.getDiagnostics();
    expect(listed.filter(({ code }) => code === 'PATH_FRAGMENT_IGNORED')).toHaveLength(MAX_DIAGNOSTICS);
    expect(listed.some(({ code }) => code === 'RECURSIVE_SCHEMA')).toBe(false);
  });

  it('is named where a tool comes to it, through others, and once for each circle', () => {
    // A tool of Owner ends at the Owner of its pets
    expect(names(using(['Owner'], { Owner: ['Pet'], Pet: ['Owner'] }))).toEqual(['Owner']);
    // Each of the two is where a tool begins
    expect(names(using(['Pet', 'Owner'], { Owner: ['Pet'], Pet: ['Owner'] }))).toEqual(['Pet', 'Owner']);
    // The circle is B, C, D: A leads into it
    expect(names(using(['A'], { A: ['B'], B: ['C'], C: ['D'], D: ['B'] }))).toEqual(['B']);
    // Two circles, and one that no tool uses
    expect(names(using(['A'], { A: ['A', 'B'], B: ['B'], C: ['C'] }))).toEqual(['A', 'B']);
    // Two ways into one circle, and a circle in another
    expect(names(using(['A'], { A: ['B', 'C'], B: ['C'], C: ['B', 'D'], D: ['D'] }))).toEqual(['B', 'C', 'D']);
    expect(names(using(['A'], { A: ['B'], B: ['C'], C: ['A', 'B'] }))).toEqual(['A', 'B']);
  });

  it('is not one that is only used twice', () => {
    expect(names(using(['A', 'B'], { A: ['B', 'C'], B: ['C', 'D'], C: ['D'], D: [] }))).toEqual([]);
  });

  it('is the schema behind a reference, also through other references', () => {
    const alias = to('Node');
    const doc = document(
      { '/a': { get: answers(to('Alias')) }, '/b': { get: answers(alias) } },
      { components: { schemas: { Alias: alias, Node: { items: to('Alias') } } } },
    );
    expect(found(doc)).toEqual([`/components/schemas/Node: ${containsItself('/components/schemas/Node/items')}`]);
    // References that lead round are one circle, which holds no schema
    const round = document(
      { '/a': { get: answers(to('A')) }, '/b': { get: answers(to('B')) } },
      { components: { schemas: { A: to('B'), B: to('A') } } },
    );
    expect(found(round)).toEqual([`/components/schemas/A: ${containsItself('/components/schemas/A')}`]);
    // A keyword beside a reference leads back to it, and what it refers to does not
    const beside = document(
      { '/a': { get: answers(to('A')) } },
      { components: { schemas: { A: { ...to('Leaf'), items: to('A') }, Leaf: { type: 'string', items: {} } } } },
    );
    expect(paths(beside)).toEqual(['/components/schemas/A']);
  });

  it('is not looked for behind a reference that stays in the tool, with `dereference: false`', async () => {
    const doc = using(['Node'], { Node: ['Node'] });
    const generator = await OpenAPIToolGenerator.fromJSON(doc, { dereference: false });
    const [tool] = await generator.generateTools();
    expect(JSON.stringify(tool.outputSchema)).toContain('#/components/schemas/Node');
    expect(generator.getDiagnostics().filter(({ code }) => code === 'RECURSIVE_SCHEMA')).toEqual([]);
  });

  it('is found in a Swagger 2.0 document, at its place in the document as written', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      swagger: '2.0',
      info: { title: 'Pets', version: '1' },
      host: 'api.example.com',
      schemes: ['https'],
      produces: ['application/json'],
      paths: {
        '/a': {
          get: { operationId: 'a', responses: { 200: { description: 'OK', schema: { $ref: '#/definitions/N' } } } },
        },
      },
      definitions: { N: { type: 'object', properties: { next: { $ref: '#/definitions/N' } } } },
    });
    await generator.generateTools();
    expect(generator.getDiagnostics()).toEqual([
      expect.objectContaining({ code: 'RECURSIVE_SCHEMA', path: '/definitions/N', document: 'source' }),
    ]);
  });

  it('is listed a hundred times at most, apart from the mistakes', () => {
    const graph = (size: number) =>
      Object.fromEntries(Array.from({ length: size }, (_, index) => [`S${index}`, [`S${index}`]]));
    const listed = (size: number) => schemaFindings(using(Object.keys(graph(size)), graph(size)));
    expect(listed(100).map(({ code }) => code)).toEqual(Array(100).fill('RECURSIVE_SCHEMA'));
    expect(listed(101).at(-1)).toEqual({
      severity: 'info',
      code: 'DIAGNOSTICS_TRUNCATED',
      message: '1 more schema contains itself; only the first 100 are listed',
    });
    expect(listed(102).at(-1)!.message).toBe('2 more schemas contain themselves; only the first 100 are listed');
  });

  it('is found in a circle of 20,000 schemas without a deep call', () => {
    const size = 20_000;
    const graph = Object.fromEntries(
      Array.from({ length: size }, (_, index) => [`S${index}`, [`S${(index + 1) % size}`]]),
    );
    expect(names(using(['S0'], graph))).toEqual(['S0']);
  });
});
