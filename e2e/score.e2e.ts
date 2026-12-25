/**
 * User story: a developer scores an API description, fixes what costs most,
 * and scores it again. What the score says is held to something other than the
 * library:
 *
 * - the real MCP SDK client, which stops listing ANY tool when one output
 *   schema it is sent is not JSON Schema it can compile: the reason such a
 *   document scores at most 50;
 * - Ajv, for what is valid JSON Schema 2020-12, keyword by keyword;
 * - the real descriptions, counted from the files themselves.
 *
 * Every hint is followed to the letter and has to take its issue away, and
 * `docs/score.md` is held to the score.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import Ajv, { type AnySchemaObject } from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import * as yaml from 'yaml';
import { OpenAPIToolGenerator } from '../src';
import { SCORE_WEIGHTS } from '../src';
import type { GenerateOptions, LoadOptions, OverlayDocument, ScoreReport } from '../src';
import { findSchemaProblems } from '../src/schema-problem';
import { CHECKS } from '../src/score';
import { fixturePath, loadFixture } from './helpers/fixtures';
import { startMcpPair } from './helpers/mcp';

const SHOP = `
openapi: 3.0.3
info: { title: Shop, version: 1.0.0 }
servers: [{ url: https://shop.example }]
paths:
  /orders:
    get:
      operationId: listOrders
      summary: List the orders of a customer, newest first.
      parameters:
        - { name: limit, in: query, description: How many orders to return., schema: { type: integer } }
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema: { type: array, items: { type: object, properties: { id: { type: string }, total: { type: money } } } }
    post:
      operationId: createOrder
      requestBody:
        content: { application/json: { schema: { type: object } } }
      responses:
        '200': { description: OK }
`;

/** The tools a client lists from a server that sends every output schema, as the `data` of an object (FrontMCP does) */
const listTools = async (generator: OpenAPIToolGenerator): Promise<string[]> => {
  const tools = (await generator.generateTools()).map(({ outputSchema, ...tool }) => ({
    ...tool,
    ...(outputSchema && { outputSchema: { type: 'object' as const, properties: { data: outputSchema } } }),
  }));
  const { client, shutdown } = await startMcpPair(tools, async () => ({ content: [] }));
  try {
    return (await client.listTools()).tools.map(({ name }) => name);
  } finally {
    await shutdown();
  }
};

describe('story: score, fix with an overlay, score again', () => {
  const update = (target: string, value: Record<string, unknown>) => ({ target, update: value });
  const load = (...actions: OverlayDocument['actions']) =>
    OpenAPIToolGenerator.fromYAML(SHOP, {
      overlays: actions.length === 0 ? [] : [{ overlay: '1.0.0', info: { title: 'Fixes', version: '1' }, actions }],
    });
  const codes = (report: ScoreReport) => report.fixes.map(({ code }) => code);
  const order = "$.paths['/orders'].post";
  const total = "$.paths['/orders'].get.responses['200'].content['application/json'].schema.items.properties.total";
  const problem = { type: 'object', properties: { message: { type: 'string' } } };
  const failure = { '400': { description: 'Refused', content: { 'application/json': { schema: problem } } } };

  it('one schema the client cannot compile keeps it from every tool, and the score says so', async () => {
    const broken = await load();
    const before = await broken.score();
    expect(before).toMatchObject({ score: 50, grade: 'F', valid: true, toolCount: 2 });
    expect(before.issues.map(({ code }) => code)).toEqual(['invalid-tool-schemas']);
    expect(before.tools.map(({ name, score }) => [name, score])).toEqual([['listOrders', 75], ['createOrder', 45]]);
    await expect(listTools(broken)).rejects.toThrow('type must be JSONType');

    const mended = await load(update(total, { type: 'number' }));
    const after = await mended.score();
    expect(after.issues).toEqual([]);
    expect(after.tools.map(({ name, score }) => [name, score])).toEqual([['listOrders', 90], ['createOrder', 45]]);
    await expect(listTools(mended)).resolves.toEqual(['listOrders', 'createOrder']);
  });

  it('each fix it asks for takes the issue away, up to 100', async () => {
    const actions = [update(total, { type: 'number' })];
    const steps: Array<[string, ReturnType<typeof update>]> = [
      ['missing-description', update(order, { summary: 'Create an order for a customer.' })],
      ['untyped-body', update(`${order}.requestBody.content['application/json'].schema`, { properties: { sku: { type: 'string', description: 'What to order.' } } })],
      ['missing-response-schema', update(`${order}.responses['200']`, { content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } })],
      ['missing-error-response', update("$.paths['/orders'].*.responses", failure)],
    ];

    let report = await (await load(...actions)).score();
    for (const [code, action] of steps) {
      expect(codes(report)).toContain(code);
      const { gain } = report.fixes.find((fix) => fix.code === code)!;
      const { score } = report;
      actions.push(action);
      report = await (await load(...actions)).score();
      expect(codes(report)).not.toContain(code);
      // The gain it announced, to the rounding of both scores
      expect(Math.abs(report.score - score - gain)).toBeLessThanOrEqual(1);
    }
    expect(report).toMatchObject({ score: 100, grade: 'A', fixes: [], issues: [] });
  });
});

/** What spoils a good document or mends it: overlay actions, options, or both */
interface Change {
  actions?: OverlayDocument['actions'];
  options?: GenerateOptions;
  load?: LoadOptions;
}

const GOOD = `
openapi: 3.0.3
info: { title: Shop, version: 1.0.0 }
servers: [{ url: https://shop.example }]
paths:
  /orders:
    get:
      operationId: listOrders
      tags: [orders]
      summary: List the orders of a customer, newest first.
      parameters:
        - { name: limit, in: query, description: How many orders to return., schema: { type: integer } }
      responses:
        '200': { description: OK, content: { application/json: { schema: { type: array, items: { $ref: '#/components/schemas/Order' } } } } }
        '400': { $ref: '#/components/responses/Refused' }
    post:
      operationId: createOrder
      tags: [checkout]
      summary: Create an order for a customer.
      requestBody:
        content: { application/json: { schema: { type: object, properties: { sku: { type: string, description: What to order. } } } } }
      responses:
        '201': { description: Created, content: { application/json: { schema: { $ref: '#/components/schemas/Order' } } } }
        '400': { $ref: '#/components/responses/Refused' }
components:
  schemas:
    Order: { type: object, properties: { id: { type: string }, total: { type: number } } }
    Sku: { type: string }
  responses:
    Refused: { description: Refused, content: { application/json: { schema: { type: object, properties: { message: { type: string } } } } } }
`;

const GET = "$.paths['/orders'].get";
const POST = "$.paths['/orders'].post";
const BODY = `${POST}.requestBody.content['application/json'].schema`;
const SKU = `${BODY}.properties.sku`;
const LIST = `${GET}.responses['200'].content['application/json'].schema`;
const set = (target: string, update: unknown) => ({ target, update });
const drop = (target: string) => ({ target, remove: true });
const does = (...actions: NonNullable<Change['actions']>): Change => ({ actions });
const generatesWith = (options: GenerateOptions): Change => ({ options });
const named = (toolNameGenerator: (path: string, method: string) => string): Change => generatesWith({ namingStrategy: { toolNameGenerator } });
/** `count` objects inside each other, the innermost with 60 properties */
const deep = (count: number): object =>
  count === 0
    ? { type: 'object', properties: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field${i}`, { type: 'string', description: 'A field of the order. '.repeat(40) }])) }
    : { type: 'object', description: 'A part of the order.', properties: { part: deep(count - 1) } };
const lines = { type: 'array', description: 'The lines.', items: { type: 'object', properties: { count: { type: 'integer' } } } };
const answer = { description: 'The order', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } };
const refusal = { description: 'Refused', content: { 'application/json': { schema: { type: 'object', properties: { message: { type: 'string' } } } } } };

/**
 * For every check, what spoils the good document, and each fix its hint names,
 * followed to the letter. The type asks for an entry when a check is added.
 */
const HINTS: Record<keyof typeof CHECKS, Array<[spoil: Change, ...fixes: Change[]]>> = {
  'invalid-document': [
    [does(set(POST, { parameters: [{ name: 'shop', in: 'nowhere' }] })), does(drop(`${POST}.parameters`))],
  ],
  'invalid-tool-schemas': [[does(set(SKU, { type: 'text' })), does(set(SKU, { type: 'string' }))]],
  'no-operations': [
    [does(set('$.paths.*.*', { deprecated: true })), generatesWith({ includeDeprecated: true }), does(set('$.paths', { '/shops': { get: { responses: { '200': answer } } } }))],
  ],
  'large-tool-set': [
    [
      does(set('$.paths', Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/shops/${i}`, { get: { tags: ['shops'], responses: { '200': answer } } }])))),
      generatesWith({ includeTags: ['orders', 'checkout'] }),
      generatesWith({ includePaths: ['/orders'] }),
      generatesWith({ includeMethods: ['post'] }),
    ],
  ],
  'no-tool': [
    [
      does(set(POST, { security: [{ key: [] }] }), set('$.components', { securitySchemes: {} })),
      does(set('$.components.securitySchemes', { key: { type: 'http', scheme: 'bearer' } })),
    ],
    [
      { ...does(set('$.paths', { '/shops': { $ref: './shops.yaml' } })), load: { secureDefaults: true } },
      does(drop("$.paths['/shops']"), set('$.paths', { '/shops': { get: { operationId: 'listShops', responses: { '200': answer } } } })),
    ],
  ],
  'missing-description': [[does(drop(`${POST}.summary`)), does(set(POST, { summary: 'Create an order for a customer.' }))]],
  'vague-description': [
    [
      does(set(POST, { summary: 'Create order', description: 'Use it once the customer has paid.' })),
      does(set(POST, { summary: 'Create an order once the customer has paid.' })),
      generatesWith({ descriptionStrategy: 'combined' }),
    ],
  ],
  'shared-description': [
    [does(set('$.paths.*.*', { summary: 'Work with the orders of a customer.' })), does(set(POST, { summary: 'Create an order for a customer.' }))],
  ],
  'missing-operation-id': [[does(drop(`${POST}.operationId`)), does(set(POST, { operationId: 'createOrder' }))]],
  'duplicate-name': [
    [does(set(GET, { operationId: 'createOrder' })), does(set(GET, { operationId: 'listOrders' }))],
    [does(set(GET, { operationId: 'order/new' }), set(POST, { operationId: 'order new' })), does(set(GET, { operationId: 'order/list' }))],
    [does(set('$.paths.*.*', { 'x-mcp': { name: 'order' } })), does(set(GET, { 'x-mcp': { name: 'orders' } }))],
    [named(() => 'order'), named((_, method) => `${method}_order`)],
  ],
  'cut-name': [
    [
      does(set(POST, { operationId: `createOrder${'ForACustomer'.repeat(5)}` })),
      does(set(POST, { operationId: 'createOrder' })),
      generatesWith({ maxToolNameLength: 100 }),
    ],
  ],
  'unsafe-get': [
    [
      does(set(GET, { summary: 'Cancel the orders of a customer.' })),
      does(set(GET, { 'x-mcp': { annotations: { readOnlyHint: false } } })),
      does(set(GET, { summary: 'List the orders a customer can cancel.' })),
      does(drop(GET), set('$.paths', { '/orders/cancel': { post: { operationId: 'cancelOrders', summary: 'Cancel the orders of a customer.', responses: { '204': { description: 'Cancelled' }, '400': refusal } } } })),
    ],
  ],
  'invalid-input-schema': [[does(set(SKU, { type: 'text' })), does(set(SKU, { type: 'string' }))]],
  'credential-input': [
    [
      does(set(GET, { parameters: [{ name: 'X-API-Key', in: 'header', schema: { type: 'string' } }] })),
      does(
        set('$.components', { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-API-Key' } } }),
        set(GET, { security: [{ key: [] }] }),
        drop(`${GET}.parameters[?(@.name=='X-API-Key')]`),
      ),
    ],
  ],
  'untyped-body': [
    [
      does(drop(`${BODY}.properties`)),
      does(set(BODY, { properties: { sku: { type: 'string', description: 'What to order.' } } })),
      does(set(BODY, { additionalProperties: { type: 'string' } })),
      does(drop(`${POST}.requestBody`)),
    ],
    [
      does(drop(`${BODY}.properties`), set(BODY, { additionalProperties: false })),
      does(set(BODY, { properties: { sku: { type: 'string', description: 'What to order.' } } })),
      does(drop(`${POST}.requestBody`)),
    ],
  ],
  'untyped-inputs': [
    [does(drop(`${SKU}.type`)), does(set(SKU, { type: 'string' }))],
    [does(set(SKU, { type: 'array' })), does(set(SKU, { items: { type: 'string' } }))],
    [
      does(set(SKU, { type: 'object' })),
      does(set(SKU, { properties: { code: { type: 'string' } } })),
      does(set(SKU, { additionalProperties: { type: 'string' } })),
    ],
  ],
  'undescribed-inputs': [
    [does(drop(`${SKU}.description`)), does(set(SKU, { description: 'What to order.' }))],
    [does(drop(`${GET}.parameters[0].description`)), does(set(`${GET}.parameters[0]`, { description: 'How many orders to return.' }))],
    [does(drop(BODY), set(`${POST}.requestBody.content['application/json']`, { schema: lines }), drop(`${BODY}.description`)), does(set(BODY, { description: 'The lines.' }))],
    // The description next to the $ref does not count in 3.0, that of the schema does
    [
      does(drop(SKU), set(BODY, { properties: { sku: { $ref: '#/components/schemas/Sku', description: 'What to order.' } } })),
      does(set('$.components.schemas.Sku', { description: 'What to order.' })),
    ],
    [
      does(drop(SKU), set(BODY, { properties: { sku: { allOf: [{ $ref: '#/components/schemas/Sku' }] } } })),
      does(set('$.components.schemas.Sku', { description: 'What to order.' })),
      does(set(SKU, { description: 'What to order.' })),
    ],
    [
      does(drop(`${POST}.requestBody.content['application/json']`), set(`${POST}.requestBody`, { content: { 'image/png': {} } })),
      does(set(`${POST}.requestBody.content['image/png']`, { schema: { description: 'A photo of what to order.' } })),
    ],
  ],
  'missing-request-example': [
    [
      does(set(BODY, { properties: { lines } })),
      does(set(`${BODY}.properties.lines`, { example: [{ count: 1 }] })),
      { ...does(set(`${POST}.requestBody.content['application/json']`, { example: { sku: 'a', lines: [{ count: 1 }] } })), ...generatesWith({ includeExamples: true }) },
    ],
  ],
  'invalid-output-schema': [
    [does(set('$.components.schemas.Order.properties.total', { type: 'money' })), does(set('$.components.schemas.Order.properties.total', { type: 'number' }))],
  ],
  'missing-success-response': [
    [does(drop(`${POST}.responses['201']`)), does(set(`${POST}.responses`, { '201': answer })), does(set(`${POST}.responses`, { '204': { description: 'Created' } }))],
  ],
  'missing-response-schema': [
    [
      does(drop(`${POST}.responses['201'].content`)),
      does(set(`${POST}.responses['201']`, answer)),
      does(set(`${POST}.responses['201']`, { content: {} })),
      does(drop(`${POST}.responses['201']`), set(`${POST}.responses`, { '204': { description: 'Created' } })),
    ],
    [does(drop(`${GET}.responses['200'].content`)), does(set(`${GET}.responses['200']`, answer))],
    [generatesWith({ maxSchemaDepth: 1 }), generatesWith({ maxSchemaDepth: 10 })],
  ],
  'missing-error-response': [
    [does(drop(`${POST}.responses['400']`)), does(set(`${POST}.responses`, { '409': refusal })), does(set(`${POST}.responses`, { default: refusal }))],
  ],
  'missing-error-schema': [[does(drop('$.components.responses.Refused.content')), does(set('$.components.responses.Refused', refusal))]],
  'unpaginated-list': [
    [
      does(drop(`${GET}.parameters`)),
      ...['limit', 'page', 'cursor'].map((name) => does(set(GET, { parameters: [{ name, in: 'query', description: 'Which orders.', schema: { type: 'string' } }] }))),
      does(set(LIST, { maxItems: 100 })),
    ],
  ],
  'heavy-tool': [
    [does(set(SKU, { description: 'What to order. '.repeat(400) })), does(set(SKU, { description: 'What to order.' })), generatesWith({ maxDescriptionLength: 100 })],
    [does(set(BODY, { properties: { part: deep(3) } })), generatesWith({ maxSchemaDepth: 3 }), generatesWith({ maxProperties: 3 })],
  ],
  'heavy-output-schema': [
    [does(set('$.components.schemas.Order.properties', { part: deep(3) })), generatesWith({ maxSchemaDepth: 3 }), generatesWith({ maxProperties: 5 })],
    [does(set('$.components.schemas.Order', { description: 'An order. '.repeat(30000) })), generatesWith({ maxDescriptionLength: 100 })],
  ],
};

const scoreWith = async (...changes: Change[]): Promise<ScoreReport> => {
  const actions = changes.flatMap((change) => change.actions ?? []);
  const overlays = actions.length === 0 ? [] : [{ overlay: '1.0.0', info: { title: 'Changes', version: '1' }, actions }];
  const load = Object.assign({ overlays }, ...changes.map((change) => change.load)) as LoadOptions;
  const options = Object.assign({}, ...changes.map((change) => change.options)) as GenerateOptions;
  return (await OpenAPIToolGenerator.fromYAML(GOOD, load)).score(options);
};

describe('story: every hint takes its issue away when it is followed to the letter', () => {
  const codes = ({ issues, fixes }: ScoreReport) => new Set([...issues, ...fixes].map(({ code }) => code));

  it('from a document without an issue', async () => {
    expect(await scoreWith()).toMatchObject({ score: 100, issues: [], fixes: [] });
  });

  it.each(Object.entries(HINTS))('%s', async (code, cases) => {
    for (const [spoil, ...fixes] of cases) {
      const before = await scoreWith(spoil);
      expect(codes(before)).toContain(code);
      for (const fix of fixes) {
        const after = await scoreWith(spoil, fix);
        expect(codes(after)).not.toContain(code);
        expect(after.score).toBeGreaterThanOrEqual(before.score);
      }
    }
  });
});

describe('story: the official client and the schema check agree on what is broken', () => {
  const options = { strict: false, logger: false, validateFormats: false } as const;
  const [ajv2020, ajv2019, ajv7] = [new Ajv2020(options), new Ajv2019(options), new Ajv(options)];
  /** An empty enum, a pattern it cannot compile and a repeated name pass the meta-schema, so it has to compile too */
  const isValid = (schema: AnySchemaObject, ajv: Ajv = ajv2020): boolean => {
    try {
      ajv.compile(schema);
      return true;
    } catch {
      return false;
    } finally {
      ajv.removeSchema(); // It remembers every $id
    }
  };

  it.each<[string, Record<string, unknown>]>([
    ['type: int', { type: 'int' }],
    ['required: true', { type: 'string', required: true }],
    ['a pattern of another language', { type: 'string', pattern: '(?i)a' }],
    ['a pattern without the u flag', { type: 'string', pattern: '^\\d\\-\\d$' }],
    ['a number as text', { type: 'string', minLength: '1' }],
    ['no value to choose', { enum: [] }],
    ['a reference to another file', { $ref: './pet.yaml' }],
  ])('%s', async (_, schema) => {
    const [tool] = await (await OpenAPIToolGenerator.fromYAML(SHOP)).generateTools();
    const outputSchema = { type: 'object' as const, properties: { field: schema } };
    const { client, shutdown } = await startMcpPair([{ ...tool, outputSchema }], async () => ({ content: [] }));
    await expect(client.listTools()).rejects.toThrow();
    await shutdown();
    expect(findSchemaProblems(outputSchema)).toHaveLength(1);
  });

  it('agrees with Ajv on every keyword of JSON Schema 2020-12, whatever its value', () => {
    // prettier-ignore
    const keywords = ['type', 'dependencies', 'enum', 'const', 'multipleOf', 'maximum', 'exclusiveMaximum', 'minimum', 'exclusiveMinimum', 'maxLength', 'minLength', 'pattern', 'maxItems', 'minItems', 'uniqueItems', 'maxContains', 'minContains', 'maxProperties', 'minProperties', 'required', 'dependentRequired', 'title', 'description', 'default', 'deprecated', 'readOnly', 'writeOnly', 'examples', 'format', 'contentEncoding', 'contentMediaType', 'contentSchema', 'prefixItems', 'items', 'contains', 'additionalProperties', 'properties', 'patternProperties', 'dependentSchemas', 'propertyNames', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf', 'not', 'unevaluatedItems', 'unevaluatedProperties', '$defs', 'definitions', '$id', '$anchor', '$dynamicAnchor', '$dynamicRef', '$comment', 'id'];
    // prettier-ignore
    const values = [null, true, false, 0, 1, -1, 1.5, '', 'a', 'string', 'int', '1', '(', '(?i)a', '\\-', [], ['a'], ['a', 'a'], ['string'], ['string', 'null'], ['string', 'string'], ['string', null], [1], [{}], [true], [{ type: 'int' }], [{}, 'a'], {}, { a: {} }, { a: true }, { a: 1 }, { a: ['b'] }, { a: ['b', 'b'] }, { a: { type: 'int' } }, { type: 'string' }, { type: 'int' }, { type: ['string', 'int'] }, { required: true }, { properties: { a: { required: true } } }, 'a#b', 'a#', '#a', { '^x\\-': {} }];

    const schemas = keywords.flatMap((keyword) => values.map((value) => ({ [keyword]: value })));
    expect(schemas.filter((schema) => isValid(schema) !== (findSchemaProblems(schema).length === 0))).toEqual([]);
  });

  it.each([
    ['http://json-schema.org/draft-07/schema#', ajv7],
    ['https://json-schema.org/draft/2019-09/schema', ajv2019],
  ])('agrees with Ajv on what is different in %s', ($schema, ajv) => {
    // An empty list in items is left out: the meta-schema of these dialects refuses it, clients do not
    // prettier-ignore
    const values = [null, true, 5, 'a', 'a#', '#a', 'a#b', ['a'], ['a', 'a'], [{}], [true], [{ type: 'int' }], [{}, 'a'], {}, { a: 1 }, { a: ['b'] }, { a: ['b', 'b'] }, { a: { type: 'int' } }, { type: 'int' }];
    const schemas = ['items', 'additionalItems', 'dependencies', '$id'].flatMap((keyword) =>
      values.map((value) => ({ $schema, properties: { a: { [keyword]: value } } })),
    );
    expect(schemas.filter((schema) => isValid(schema, ajv) !== (findSchemaProblems(schema).length === 0))).toEqual([]);
    expect(schemas.filter((schema) => isValid(schema, ajv))).not.toHaveLength(0);
  });

  it('agrees with Ajv on what a $ref finds', () => {
    const size = { $anchor: 'size', type: 'string' };
    const pet = { $id: 'https://shop.example/pet', $defs: { size }, properties: { size: { $ref: '#/$defs/size' }, again: { $ref: '#size' } } };
    const cases: Array<[isValid: boolean, $ref: string, more?: object]> = [
      [true, '#'],
      [true, '#/$defs/pet'],
      [true, '#/$defs/pet/$defs/size'],
      [true, 'https://shop.example/pet'],
      [true, 'https://shop.example/pet#'],
      [true, 'https://shop.example/pet#size'],
      [true, 'https://shop.example/pet#/$defs/size'],
      [true, '#size', { items: size }],
      [true, 'pet#size', { $id: 'https://shop.example/order' }],
      [true, '#/default', { default: 'Rex' }],
      [false, '#/default', { default: null }],
      [false, '#size'],
      [false, '#/$defs/size'],
      [false, 'pet#size'],
      [false, 'https://shop.example/pet#nothing'],
      [false, 'https://shop.example/pet#/$defs/nothing'],
      [false, 'https://shop.example/order'],
    ];
    for (const [valid, $ref, more] of cases) {
      const schema = { ...more, properties: { a: { $ref } }, $defs: { pet } };
      expect([schema, isValid(schema), findSchemaProblems(schema).length === 0]).toEqual([schema, valid, valid]);
    }
  });

  it('agrees with Ajv on a name two schemas have', () => {
    const [named, anchored, dynamic] = [{ $id: 'x' }, { $anchor: 'x' }, { $dynamicAnchor: 'x' }];
    const inside = (uri: string) => ({ $id: uri, properties: { p: named, q: anchored } });
    const schemas: Array<[isValid: boolean, schema: object]> = [
      [false, { properties: { a: named, b: named } }],
      [false, { properties: { a: named, b: { $id: 'x#' } } }],
      [false, { properties: { a: anchored }, items: dynamic }],
      [false, { allOf: [anchored, anchored] }],
      [false, { $defs: { a: named }, not: { anyOf: [named] } }],
      [false, { $id: 'https://a.example/x', items: named }],
      [true, { properties: { a: named, b: { $id: 'y' } } }],
      [true, { properties: { a: inside('https://a.example/'), b: inside('https://b.example/') } }],
      [true, { default: { a: named, b: named }, enum: [named, named.$id], const: named }],
    ];
    for (const [valid, schema] of schemas) {
      expect([schema, isValid(schema), findSchemaProblems(schema).length === 0]).toEqual([schema, valid, valid]);
    }
  });
});

/** What `score()` says about four real APIs, next to the same facts counted from their files */
describe.each([
  ['petstore-3.0.yaml', { score: 87, grade: 'B' }],
  ['github-trimmed-3.0.json', { score: 96, grade: 'A' }],
  ['discord-trimmed-3.1.json', { score: 67, grade: 'D' }],
  ['netlify-trimmed-2.0.json', { score: 87, grade: 'B' }],
])('story: %s', (file, expected) => {
  type Operation = { summary?: string; description?: string; operationId?: string; deprecated?: boolean; responses: object };
  const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
  let operations: Operation[];
  let report: ScoreReport;

  beforeAll(async () => {
    const document = yaml.parse(loadFixture(file)) as { paths: Record<string, Record<string, Operation>> };
    operations = Object.values(document.paths)
      .flatMap((item) => METHODS.flatMap((method) => item[method] ?? []))
      .filter(({ deprecated }) => !deprecated);
    report = await (await OpenAPIToolGenerator.fromJSON(document)).score();
  });
  const toolsWith = (code: string): number => report.fixes.find((fix) => fix.code === code)?.tools ?? 0;

  it('scores what we expect of it', () => {
    expect(report).toMatchObject({ ...expected, valid: true, toolCount: operations.length });
    expect(report.tools).toHaveLength(operations.length);
  });

  it('counts what the file itself lacks', () => {
    const lacking = (missing: (operation: Operation) => boolean) => operations.filter(missing).length;

    expect(toolsWith('missing-description')).toBe(lacking(({ summary, description }) => !summary && !description));
    expect(toolsWith('missing-operation-id')).toBe(lacking(({ operationId }) => !operationId));
    expect(toolsWith('missing-error-response')).toBe(
      lacking(({ responses }) => !Object.keys(responses).some((key) => /^([45]|default$)/.test(key))),
    );
    // The tool shows the summary, else the description
    expect(toolsWith('vague-description')).toBe(
      lacking(({ summary, description }) => {
        const text = summary?.trim() || description?.trim() || '';
        return text.length > 0 && text.length < 20;
      }),
    );
  });
});

describe('story: docs/score.md', () => {
  const page = readFileSync(join(__dirname, '..', 'docs', 'score.md'), 'utf8');

  /** The rows of the tables of issues: `| `cut-name` | `info` | 3 | ... |`, not those of the categories */
  const rows = page.split(/^### /m).flatMap((section) =>
    [...section.matchAll(/^\| `([a-z]+-[a-z-]+)` +\| `(\w+)` +\| ([^|]+?) +\|/gm)].map(([, code, severity, points]) => ({
      code: code as keyof typeof CHECKS,
      severity,
      points,
      category: section.slice(0, section.indexOf('\n')).toLowerCase(),
    })),
  );

  it('lists every check with its category, its severity and its points', async () => {
    expect(rows.map(({ code }) => code).sort()).toEqual(Object.keys(CHECKS).sort());
    for (const { code, severity, points, category } of rows) {
      const check: { severity: string; category?: string } = CHECKS[code];
      expect([code, severity, category in SCORE_WEIGHTS ? category : undefined]).toEqual([code, check.severity, check.category]);

      const found = new Set<number>();
      for (const [spoil] of HINTS[code]) {
        const report = await scoreWith(spoil);
        const issues = [...report.issues, ...report.tools.flatMap((tool) => tool.issues)].filter((one) => one.code === code);
        for (const issue of issues) found.add(points.startsWith('down to') ? report.score : issue.points);
      }
      // `20 or 5` lists them all, `up to 15` and `1 to 10` say the most
      const [most, ...others] = points.match(/\d+/g)!.map(Number).sort((a, b) => b - a);
      expect([code, Math.max(...found)]).toEqual([code, most]);
      if (/^\d+( or \d+)?$/.test(points)) expect([code, ...[...found].sort((a, b) => b - a)]).toEqual([code, most, ...others]);
    }
  });

  it('gives the points of each category and the scores of each grade', async () => {
    const weights = [...page.matchAll(/^\| `([a-z]+)` +\| (\d+) +\|/gm)].map(([, category, points]) => [category, Number(points)]);
    expect(Object.fromEntries(weights)).toEqual(SCORE_WEIGHTS);

    const limits = [...page.matchAll(/([A-D]) from (\d+)/g)].map(([, grade, from]) => [grade, Number(from)] as const);
    expect(limits).toHaveLength(4);
    const { tools } = await (await OpenAPIToolGenerator.fromFile(fixturePath('netlify-trimmed-2.0.json'))).score({ maxToolNameLength: 12 });
    for (const { score, grade } of tools) expect([score, grade]).toEqual([score, limits.find(([, from]) => score >= from)?.[0] ?? 'F']);
    expect(new Set(tools.map(({ grade }) => grade)).size).toBeGreaterThan(2);
  });

  it('shows what its examples give', async () => {
    const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
    const shown: Array<[actual: unknown, comment: unknown]> = [];
    for (const [, block] of page.matchAll(/```typescript\n([\s\S]*?)```/g)) {
      if (!/fromFile|fromYAML/.test(block)) continue;
      const code = block
        .replace(/^import .*$/gm, '')
        .replace("'./petstore.yaml'", JSON.stringify(fixturePath('petstore-3.0.yaml')))
        // `report.score; // 87`, also with the comment on the lines below
        .replace(/^(\w.*);\s*((?:\/\/.*\n)+)/gm, (_, value, comment) => `shown.push([${value}, ${comment.replace(/^\/\/ ?/gm, '')}]);\n`);
      await new AsyncFunction('OpenAPIToolGenerator', 'shown', code)(OpenAPIToolGenerator, shown);
    }
    expect(shown).toHaveLength(9);
    for (const [actual, comment] of shown) expect(actual).toEqual(comment);
  });

  it('shows a tool of the petstore as it is', async () => {
    const report = await (await OpenAPIToolGenerator.fromFile(fixturePath('petstore-3.0.yaml'))).score();
    const [, comment] = /'deletePet'\);\n((?:\/\/.*\n)+)/.exec(page)!;
    // Without its notes (`<- where to fix it`), and the first issue only, as `...` stands for the others
    const shown = comment.replace(/^\/\/ +\.\.\.$|^\/\/|\s*<-.*$/gm, '');
    const { issues, ...tool } = new Function(`return (${shown})`)() as Record<string, unknown> & { issues: object[] };

    const { issues: found, ...pet } = report.tools.find(({ name }) => name === 'deletePet')!;
    expect(tool).toEqual(pet);
    expect(issues).toEqual([found[0]]);
  });
});
