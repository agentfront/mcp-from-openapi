import { OpenAPIToolGenerator } from '../generator';
import { canDeclareMcpHeader, removeInvalidMcpHeaders } from '../mcp-header';
import { buildHttpRequest } from '../request-builder';
import type { GenerateOptions, JsonSchema, McpOpenAPITool } from '../types';

const NAME = 'x-mcp-header';

describe('canDeclareMcpHeader', () => {
  it.each([
    [{ type: 'string' }, true],
    [{ type: 'integer' }, true],
    [{ type: 'boolean' }, true],
    [{ type: 'string', format: 'uuid', enum: ['a'] }, true],
    [{ type: 'number' }, false],
    [{ type: 'array', items: { type: 'string' } }, false],
    [{ type: 'object' }, false],
    [{ type: 'null' }, false],
    [{ type: ['string', 'null'] }, false],
    [{ type: ['string'] }, false],
    [{ enum: ['a', 'b'] }, false],
    [{ $ref: '#/components/schemas/Region' }, false],
    [{ type: 'string', format: 'password' }, false],
  ])('takes an input of the schema %j: %s', (schema, expected) => {
    expect(canDeclareMcpHeader('X-Region', schema as JsonSchema)).toBe(expected);
  });

  it.each([
    ['X-Region', true],
    ['region_1.a~b', true],
    ['', false],
    ['My Region', false],
    ['Région', false],
    ['Region:Primary', false],
    ['Region\t1', false],
    [undefined, false],
    [1, false],
  ])('takes the name %j: %s', (name, expected) => {
    expect(canDeclareMcpHeader(name, { type: 'string' })).toBe(expected);
  });
});

describe('removeInvalidMcpHeaders', () => {
  const cleaned = (properties: Record<string, unknown>, credentials: string[] = []) => {
    const schema = { type: 'object', properties: structuredClone(properties) } as JsonSchema;
    removeInvalidMcpHeaders(schema, new Set(credentials));
    return schema.properties as Record<string, unknown>;
  };

  it('keeps what a client accepts, the first of a name in any case', () => {
    const properties = {
      region: { type: 'string', [NAME]: 'Region' },
      again: { type: 'integer', [NAME]: 'REGION' },
      count: { type: 'integer', [NAME]: 'Count' },
      total: { type: 'number', [NAME]: 'Total' },
      any: true,
    };
    expect(cleaned(properties)).toEqual({
      region: { type: 'string', [NAME]: 'Region' },
      again: { type: 'integer' },
      count: { type: 'integer', [NAME]: 'Count' },
      total: { type: 'number' },
      any: true,
    });
  });

  it('removes one of a header a credential is sent in', () => {
    expect(cleaned({ key: { type: 'string', [NAME]: 'X-Api-Key' } }, ['x-api-key'])).toEqual({
      key: { type: 'string' },
    });
  });

  it('removes everything below an input, wherever a schema can be', () => {
    const marked = { type: 'string', [NAME]: 'Deep' };
    const plain = { type: 'string' };
    const maps = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];
    const lists = ['items', 'prefixItems', 'allOf', 'anyOf', 'oneOf'];
    const single = [
      'items',
      'contains',
      'additionalProperties',
      'propertyNames',
      'not',
      'if',
      'then',
      'else',
      'contentSchema',
      'unevaluatedItems',
      'unevaluatedProperties',
    ];
    const wrapped = (schema: object) => [
      ...maps.map((keyword) => ({ [keyword]: { a: schema } })),
      ...lists.map((keyword) => ({ [keyword]: [schema, true] })),
      ...single.map((keyword) => ({ [keyword]: schema })),
      { properties: { a: { items: { allOf: [schema] } } } },
    ];
    expect(cleaned({ ...wrapped(marked) })).toEqual({ ...wrapped(plain) });
  });

  it('keeps a property of that name, and the values that hold one', () => {
    const body = {
      type: 'object',
      properties: { [NAME]: { type: 'string' } },
      default: { [NAME]: 'a' },
      examples: [{ [NAME]: 'b' }],
      enum: [{ [NAME]: 'c' }],
      'x-note': { [NAME]: 'd' },
    };
    expect(cleaned({ body })).toEqual({ body });
  });

  it('reads a long chain of schemas to its end', () => {
    const last: Record<string, unknown> = { type: 'string', [NAME]: 'Deep' };
    let chain: object = last;
    for (let level = 0; level < 50_000; level++) chain = { items: chain };
    removeInvalidMcpHeaders({ type: 'object', properties: { list: chain } } as JsonSchema, new Set());
    expect(last).toEqual({ type: 'string' });
  });
});

describe('x-mcp-header of a generated tool', () => {
  const parameter = (name: string, schema: object) => ({ name, in: 'header', schema });
  const toolFor = async (operation: object, options: GenerateOptions = {}, components: object = {}) => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.1.0',
        info: { title: 'Pets', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: {
          '/pets': { post: { operationId: 'pets', responses: { '204': { description: 'OK' } }, ...operation } },
        },
        components,
      },
      { validate: false },
    );
    return generator.generateTool('/pets', 'post', options);
  };
  /** Each declaration of the tool, by the input that has it */
  const declared = (tool: McpOpenAPITool) => {
    const found = Object.entries(tool.inputSchema.properties!).flatMap(([key, schema]) => {
      const name = (schema as Record<string, unknown>)[NAME];
      return name === undefined ? [] : [[key, name]];
    });
    // None is anywhere else
    expect(JSON.stringify(tool.inputSchema).split(`"${NAME}":`)).toHaveLength(found.length + 1);
    return Object.fromEntries(found);
  };

  const parameters = [
    parameter('X-Text', { type: 'string' }),
    parameter('X-Count', { type: 'integer' }),
    parameter('X-Dry-Run', { type: 'boolean' }),
    parameter('X-Ratio', { type: 'number' }),
    parameter('X-Tags', { type: 'array', items: { type: 'string' } }),
    parameter('X-Filter', { type: 'object', properties: { a: { type: 'string' } } }),
    parameter('X-Maybe', { type: ['string', 'null'] }),
    parameter('X-Kind', { enum: ['a', 'b'] }),
    parameter('X-Secret', { type: 'string', format: 'password' }),
  ];

  it('is only on an input of one of the three types; the mapper names every header, and all are sent', async () => {
    const tool = await toolFor({ parameters });

    expect(declared(tool)).toEqual({ 'X-Text': 'X-Text', 'X-Count': 'X-Count', 'X-Dry-Run': 'X-Dry-Run' });
    expect(tool.mapper.map(({ type, key }) => [type, key])).toEqual(parameters.map(({ name }) => ['header', name]));
    const input = {
      'X-Text': 'a',
      'X-Count': 2,
      'X-Dry-Run': true,
      'X-Ratio': 0.5,
      'X-Tags': ['a', 'b'],
      'X-Filter': { a: 'b' },
      'X-Maybe': 'c',
      'X-Kind': 'a',
      'X-Secret': 's',
    };
    expect(buildHttpRequest(tool, input).headers).toMatchObject({
      'X-Text': 'a',
      'X-Count': '2',
      'X-Dry-Run': 'true',
      'X-Ratio': '0.5',
      'X-Tags': 'a,b',
      'X-Filter': 'a,b',
      'X-Maybe': 'c',
      'X-Kind': 'a',
      'X-Secret': 's',
    });
  });

  it.each(['claude', 'strict', 'gemini'] as const)('is the same for the target %s', async (target) => {
    const tool = await toolFor({ parameters }, { target });
    expect(declared(tool)).toEqual({ 'X-Text': 'X-Text', 'X-Count': 'X-Count', 'X-Dry-Run': 'X-Dry-Run' });
  });

  it('is only on required inputs for openai, which gives the others a second type', async () => {
    const required = [{ ...parameters[0], required: true }, ...parameters.slice(1)];
    const tool = await toolFor({ parameters: required }, { target: 'openai' });

    expect(declared(tool)).toEqual({ 'X-Text': 'X-Text' });
    expect(tool.inputSchema.properties!['X-Count']).toMatchObject({ type: ['integer', 'null'] });
  });

  it('is on no name that is not a header name', async () => {
    const tool = await toolFor({ parameters: [parameter('My Region', { type: 'string' })] });
    expect(declared(tool)).toEqual({});
  });

  it('is on no credential, nor on a header another operation sends one in', async () => {
    const securitySchemes = {
      token: { type: 'http', scheme: 'bearer' },
      login: { type: 'openIdConnect', openIdConnectUrl: 'https://id.example.com' },
      key: { type: 'apiKey', in: 'header', name: 'X-Key' },
      other: { type: 'apiKey', in: 'header', name: 'X-Other-Key' },
      inQuery: { type: 'apiKey', in: 'query', name: 'X-Text' },
    };
    const tool = await toolFor(
      {
        parameters: [parameter('x-other-key', { type: 'string' }), parameter('X-Text', { type: 'string' })],
        security: [{ token: [], login: [], key: [] }],
      },
      { includeSecurityInInput: true },
      { securitySchemes },
    );

    expect(Object.keys(tool.inputSchema.properties!)).toEqual(['x-other-key', 'X-Text', 'token', 'login', 'key']);
    expect(declared(tool)).toEqual({ 'X-Text': 'X-Text' });
    // Where the credentials go is in the mapper
    expect(tool.mapper.map(({ type, key }) => [type, key])).toEqual([
      ['header', 'x-other-key'],
      ['header', 'X-Text'],
      ['header', 'Authorization'],
      ['header', 'Authorization'],
      ['header', 'X-Key'],
    ]);
  });

  it('is never what the document wrote below an input', async () => {
    const schema = {
      type: 'object',
      properties: {
        owner: { type: 'object', properties: { region: { type: 'string', [NAME]: 'X-Text' } } },
        tags: { type: 'array', items: { type: 'string', [NAME]: '' } },
      },
    };
    const requestBody = { content: { 'application/json': { schema } } };
    const tool = await toolFor({ parameters: [parameters[0]], requestBody });

    expect(declared(tool)).toEqual({ 'X-Text': 'X-Text' });
  });

  it('is removed also where schemas are shared or contain themselves', async () => {
    const node = { $ref: '#/components/schemas/Node' };
    const properties = { name: { type: 'string', [NAME]: 'Deep' }, left: node, right: node };
    const body = { content: { 'application/json': { schema: { type: 'array', items: node } } } };
    const tool = await toolFor(
      { parameters: [parameter('X-Region', { type: 'string' })], requestBody: body },
      { maxSchemaDepth: 8 },
      { schemas: { Node: { type: 'object', properties } } },
    );
    expect(declared(tool)).toEqual({ 'X-Region': 'X-Region' });
    expect((tool.inputSchema.properties!['body'] as any).items.properties.name).toEqual({ type: 'string' });
  });

  it('goes when a format resolver changes the type', async () => {
    const formatResolvers = { decimal: (schema: JsonSchema) => ({ ...schema, type: 'number' as const }) };
    const tool = await toolFor(
      { parameters: [parameter('X-Price', { type: 'string', format: 'decimal' }), parameters[0]] },
      { formatResolvers },
    );

    expect(tool.inputSchema.properties!['X-Price']).toMatchObject({ type: 'number' });
    expect(declared(tool)).toEqual({ 'X-Text': 'X-Text' });
  });
});
