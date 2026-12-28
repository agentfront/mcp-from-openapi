/**
 * User story: a developer scores an API description, fixes what costs most,
 * and scores it again. What the score says is held to something other than the
 * library:
 *
 * - the real MCP SDK client, which stops listing ANY tool when one output
 *   schema it is sent is one it cannot compile: the reason such a document
 *   scores at most 50;
 * - Ajv, for what a `$ref` finds in the schema of a tool;
 * - the real descriptions, counted from the files themselves.
 *
 * Every hint is followed to the letter and has to take its issue away, and
 * `docs/score.md` is held to the score.
 */
import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import type { AnySchemaObject } from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import * as yaml from 'yaml';
import { compareScores, OpenAPIToolGenerator, SCORE_WEIGHTS } from '../src';
import type { GenerateOptions, LoadOptions, OverlayDocument, ScoreReport } from '../src';
import { outsideReferences } from '../src/outside-references';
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
              schema: { type: array, items: { type: object, properties: { id: { type: string }, total: { $ref: ./money.yaml } } } }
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
      secureDefaults: true,
      overlays: actions.length === 0 ? [] : [{ overlay: '1.0.0', info: { title: 'Fixes', version: '1' }, actions }],
    });
  const codes = (report: ScoreReport) => report.fixes.map(({ code }) => code);
  const order = "$.paths['/orders'].post";
  const row = "$.paths['/orders'].get.responses['200'].content['application/json'].schema.items";
  /** The schema of the other file, in its place */
  const moved = [{ target: `${row}.properties.total`, remove: true }, update(row, { properties: { total: { type: 'number' } } })];
  const problem = { type: 'object', properties: { message: { type: 'string' } } };
  const failure = { '400': { description: 'Refused', content: { 'application/json': { schema: problem } } } };

  it('one schema the client cannot compile keeps it from every tool, and the score says so', async () => {
    const broken = await load();
    const before = await broken.score();
    expect(before).toMatchObject({ score: 50, grade: 'F', valid: true, toolCount: 2 });
    expect(before.issues.map(({ code }) => code)).toEqual(['invalid-tool-schemas']);
    expect(before.tools.map(({ name, score }) => [name, score])).toEqual([['listOrders', 75], ['createOrder', 45]]);
    await expect(listTools(broken)).rejects.toThrow("can't resolve reference ./money.yaml");

    const mended = await load(...moved);
    const after = await mended.score();
    expect(after.issues).toEqual([]);
    expect(after.tools.map(({ name, score }) => [name, score])).toEqual([['listOrders', 90], ['createOrder', 45]]);
    await expect(listTools(mended)).resolves.toEqual(['listOrders', 'createOrder']);
  });

  it('each fix it asks for takes the issue away, up to 100', async () => {
    const actions = [...moved];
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

/** A schema in a file of its own */
const ID_FILE = pathToFileURL(fixturePath('supplementary/multi-file/schemas/Id.yaml')).href;

/** What spoils a good document or mends it: overlay actions, options, or another document */
interface Change {
  document?: string;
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

/** A download, in Swagger 2.0 */
const INVOICE = `
swagger: '2.0'
info: { title: Shop, version: 1.0.0 }
host: shop.example
schemes: [https]
paths:
  /orders:
    get:
      operationId: getInvoices
      summary: Download the invoices of a customer.
      produces: [application/pdf]
      responses:
        '200': { description: OK }
        '400': { description: Refused, schema: { type: object, properties: { message: { type: string } } } }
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
const loadsWith = (load: LoadOptions): Change => ({ load });
const named = (toolNameGenerator: (path: string, method: string) => string): Change => generatesWith({ namingStrategy: { toolNameGenerator } });
/** `count` objects inside each other, the innermost with 60 properties */
const deep = (count: number): object =>
  count === 0
    ? { type: 'object', properties: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field${i}`, { type: 'string', description: 'A field of the order. '.repeat(40) }])) }
    : { type: 'object', description: 'A part of the order.', properties: { part: deep(count - 1) } };
const lines = { type: 'array', description: 'The lines.', items: { type: 'object', properties: { count: { type: 'integer' } } } };
const answer = { description: 'The order', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } };
const refusal = { description: 'Refused', content: { 'application/json': { schema: { type: 'object', properties: { message: { type: 'string' } } } } } };

/** A property that is a `$ref` with a description next to it, to a schema without one */
const DESCRIBED_REFERENCE = does(
  drop(SKU),
  set(BODY, { properties: { sku: { $ref: '#/components/schemas/Sku', description: 'What to order.' } } }),
);

/** What spoils the good document, and each fix, under the words of the hint it follows */
type Case = [spoil: Change, fixes: Record<string, Change | Change[]>];

/** What cuts off a part of the tools' schemas, and what brings it back: a depth, or a `$ref` a client target cannot write */
const TOO_LOW: Case = [generatesWith({ maxSchemaDepth: 1 }), { 'a low maxSchemaDepth': generatesWith({ maxSchemaDepth: 10 }) }];
const NOT_READ: Case = [
  { ...generatesWith({ target: 'claude' }), ...loadsWith({ dereference: false }) },
  { 'dereference: false cuts them off': loadsWith({ dereference: true }) },
];
/** The same for a document that is changed too */
const cutOff = (...changes: NonNullable<Change['actions']>): Case[] =>
  [TOO_LOW, NOT_READ].map(([spoil, fixes]) => [{ ...spoil, ...does(...changes) }, fixes]);

/** What leaves a `$ref` in the schemas of tools, and what takes it out */
const unread = (holder: string, name: string): Case[] => {
  const becomes = (schema: object): Change => does(drop(`${holder}.${name}`), set(holder, { [name]: schema }));
  return [
    [
      { ...becomes({ $ref: '#/components/schemas/Sku' }), ...loadsWith({ dereference: false }) },
      { 'Generate with dereference: true': loadsWith({ dereference: true }) },
    ],
    [
      { ...becomes({ $ref: ID_FILE }), ...loadsWith({ secureDefaults: true }) },
      {
        'let the generator read it (refResolution)': loadsWith({ refResolution: { allowedProtocols: ['file'] } }),
        'move that schema into the document': becomes({ type: 'string', description: 'What to order.' }),
      },
    ],
  ];
};

const SHOWN = 'in the text it shows: the summary';
const manyNames = Array.from({ length: 8_000 }, (_, i) => `field${i}`);
/** An answer of its own around one large schema */
const shopOf = (index: number) => ({
  description: 'ok',
  content: { 'application/json': { schema: { description: `Shop ${index}`, allOf: [{ $ref: '#/components/schemas/Shop' }] } } },
});
/** For every check, one case or more. The type asks for an entry when a check is added. */
const HINTS: Record<keyof typeof CHECKS, Case[]> = {
  'invalid-document': [
    [
      does(set(POST, { parameters: [{ name: 'shop', in: 'nowhere' }] })),
      { 'Fix every error validate() lists': does(drop(`${POST}.parameters`)) },
    ],
    // The error stands in a component, which the document can fix once
    [
      does(set('$.components', { parameters: { Shop: { in: 'query' } } }), set(POST, { parameters: [{ $ref: '#/components/parameters/Shop' }] })),
      { 'Fix every error validate() lists': does(set('$.components.parameters.Shop', { name: 'shop', description: 'Which shop.', schema: { type: 'string' } })) },
    ],
  ],
  'invalid-tool-schemas': unread('$.components.schemas.Order.properties', 'total').map(([spoil, fixes]) => [
    spoil,
    { 'Fix the invalid-input-schema and invalid-output-schema issues of the tools': Object.values(fixes).flat() },
  ]),
  'no-operations': [
    [
      does(set('$.paths.*.*', { deprecated: true })),
      {
        'Add operations under paths': does(set('$.paths', { '/shops': { get: { responses: { '200': answer } } } })),
        'select more of them: deprecated ones are left out by default': generatesWith({ includeDeprecated: true }),
      },
    ],
  ],
  'unread-schemas': [
    [
      does(
        set('$.components', { schemas: { Shop: { type: 'object', properties: Object.fromEntries(manyNames.map((name) => [name, { type: 'string' }])) } } }),
        set('$.paths', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`/shops/${i}`, { get: { tags: ['shops'], responses: { '200': shopOf(i) } } }]))),
      ),
      {
        'Make large schemas smaller': does(drop('$.components.schemas.Shop.properties'), set('$.components.schemas.Shop', { properties: { name: { type: 'string' } } })),
        'score the document in parts': generatesWith({ includeTags: ['orders', 'checkout'] }),
      },
    ],
  ],
  'large-tool-set': [
    [
      does(set('$.paths', Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/shops/${i}`, { get: { tags: ['shops'], responses: { '200': answer } } }])))),
      {
        'select them by tag': generatesWith({ includeTags: ['orders', 'checkout'] }),
        'path or method': [generatesWith({ includePaths: ['/orders'] }), generatesWith({ includeMethods: ['post'] })],
      },
    ],
  ],
  'no-tool': [
    [
      does(set(POST, { security: [{ key: [] }] }), set('$.components', { securitySchemes: {} })),
      { 'Fix what the message names': does(set('$.components.securitySchemes', { key: { type: 'http', scheme: 'bearer' } })) },
    ],
    [
      { ...does(set('$.paths', { '/shops': { $ref: './shops.yaml' } })), load: { secureDefaults: true } },
      { 'Fix what the message names': does(drop("$.paths['/shops']"), set('$.paths', { '/shops': { get: { operationId: 'listShops', responses: { '200': answer } } } })) },
    ],
  ],
  'missing-description': [
    [does(drop(`${POST}.summary`)), { 'Add a summary that says what the operation does': does(set(POST, { summary: 'Create an order for a customer.' })) }],
  ],
  'vague-description': [
    [
      does(set(POST, { summary: 'Create order', description: 'Use it once the customer has paid.' })),
      {
        [`Say when to use the tool ${SHOWN}`]: does(set(POST, { summary: 'Create an order once the customer has paid.' })),
        "descriptionStrategy 'combined' shows the spec's description too": generatesWith({ descriptionStrategy: 'combined' }),
      },
    ],
    [
      does(set(POST, { 'x-mcp': { description: 'Create order' } })),
      { 'x-mcp': does(set(POST, { 'x-mcp': { description: 'Create an order once the customer has paid.' } })) },
    ],
    [
      { ...does(set(POST, { description: 'Create order' })), ...generatesWith({ descriptionStrategy: 'descriptionOnly' }) },
      {
        'unless x-mcp or descriptionStrategy picks another text': does(set(POST, { description: 'Create an order once the customer has paid.' })),
        "descriptionStrategy 'combined' shows the spec's description too": generatesWith({ descriptionStrategy: 'combined' }),
      },
    ],
  ],
  'shared-description': [
    [
      does(set('$.paths.*.*', { summary: 'Work with the orders of a customer.' })),
      { [`Say what sets the tool apart from the others ${SHOWN}`]: does(set(POST, { summary: 'Create an order for a customer.' })) },
    ],
    [
      does(set('$.paths.*.*', { 'x-mcp': { description: 'Work with the orders of a customer.' } })),
      { 'x-mcp': does(set(POST, { 'x-mcp': { description: 'Create an order for a customer.' } })) },
    ],
  ],
  'missing-operation-id': [[does(drop(`${POST}.operationId`)), { 'Add a short operationId': does(set(POST, { operationId: 'createOrder' })) }]],
  'hashed-name': [
    [
      does(set(POST, { operationId: '注文' })),
      {
        'Write the operationId': does(set(POST, { operationId: 'createOrder' })),
        'with letters (A to Z) or digits': does(set(POST, { operationId: '注文2' })),
      },
    ],
    [does(set(POST, { 'x-mcp': { name: '注文' } })), { 'the name x-mcp sets': does(set(POST, { 'x-mcp': { name: 'order注文' } })) }],
  ],
  'duplicate-name': [
    [does(set(GET, { operationId: 'createOrder' })), { 'Give each operation an operationId that differs from the others': does(set(GET, { operationId: 'listOrders' })) }],
    [
      does(set(GET, { operationId: 'order/new' }), set(POST, { operationId: 'order new' })),
      { 'in its letters (A to Z) or digits': does(set(GET, { operationId: 'order/list' })) },
    ],
    [does(set('$.paths.*.*', { 'x-mcp': { name: 'order' } })), { 'its own name where x-mcp': does(set(GET, { 'x-mcp': { name: 'orders' } })) }],
    [named(() => 'order'), { 'or a toolNameGenerator sets it': named((_, method) => `${method}_order`) }],
  ],
  'cut-name': [
    [
      does(set(POST, { operationId: `createOrder${'ForACustomer'.repeat(5)}` })),
      {
        'Shorten what the message names': does(set(POST, { operationId: 'createOrder' })),
        'raise maxToolNameLength': generatesWith({ maxToolNameLength: 100 }),
      },
    ],
  ],
  'unsafe-get': [
    [
      does(set(GET, { operationId: 'cancelOrders', summary: 'Cancel the orders of a customer.' })),
      {
        'declare it as POST': does(drop(GET), set('$.paths', { '/orders/cancel': { post: { operationId: 'cancelOrders', summary: 'Cancel the orders of a customer.', responses: { '204': { description: 'Cancelled' }, '400': refusal } } } })),
        'set readOnlyHint to false in the annotations of x-mcp': does(set(GET, { 'x-mcp': { annotations: { readOnlyHint: false } } })),
        'start the text the tool shows with what it returns: the summary': does(set(GET, { summary: 'List the orders a customer can cancel.' })),
      },
    ],
  ],
  'invalid-input-schema': unread(`${BODY}.properties`, 'sku'),
  'credential-input': [
    [
      does(set(GET, { parameters: [{ name: 'X-API-Key', in: 'header', schema: { type: 'string' } }] })),
      {
        'Declare it as a security scheme and remove the parameter': does(
          set('$.components', { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-API-Key' } } }),
          set(GET, { security: [{ key: [] }] }),
          drop(`${GET}.parameters[?(@.name=='X-API-Key')]`),
        ),
      },
    ],
  ],
  'untyped-body': [
    ...cutOff(drop(`${BODY}.properties`), set(BODY, { anyOf: [{ $ref: '#/components/schemas/Order' }] })),
    [
      does(drop(`${BODY}.properties`)),
      {
        'List the properties of the body in its schema': does(set(BODY, { properties: { sku: { type: 'string', description: 'What to order.' } } })),
        'say what its additionalProperties take if it is a map': [
          does(set(BODY, { additionalProperties: { type: 'string' } })),
          does(set(BODY, { additionalProperties: { type: 'object', properties: { count: { type: 'integer' } } } })),
        ],
        'say "any value" in the description of the requestBody': does(set(`${POST}.requestBody`, { description: 'Any value the shop can store.' })),
        'Remove requestBody if the operation takes none': does(drop(`${POST}.requestBody`)),
      },
    ],
    [
      does(drop(`${BODY}.properties`), set(BODY, { additionalProperties: false }), set(`${POST}.requestBody`, { required: true })),
      {
        'List the properties of the body in its schema': does(set(BODY, { properties: { sku: { type: 'string', description: 'What to order.' } } })),
        'Remove requestBody if the operation takes none': does(drop(`${POST}.requestBody`)),
      },
    ],
  ],
  'untyped-inputs': [
    ...cutOff(drop(SKU), set(BODY, { properties: { sku: { $ref: '#/components/schemas/Order', description: 'What to order.' } } })),
    [
      does(drop(`${SKU}.type`)),
      {
        'Give each parameter and body property a type': does(set(SKU, { type: 'string' })),
        'Where any value is right, say "any value" in the description': does(set(SKU, { description: 'What to order, any value.' })),
      },
    ],
    [does(set(SKU, { type: 'int' })), { 'a type of JSON Schema (integer, not int)': does(set(SKU, { type: 'integer' })) }],
    [does(set(SKU, { type: 'array' })), { 'a list its items': does(set(SKU, { items: { type: 'string' } })) }],
    [
      does(set(SKU, { type: 'object' })),
      {
        'an object its properties': does(set(SKU, { properties: { code: { type: 'string' } } })),
        'a map what its additionalProperties take': does(set(SKU, { additionalProperties: { type: 'string' } })),
      },
    ],
    [
      does(set(SKU, { type: 'object', additionalProperties: { type: 'object' } })),
      { 'a map what its additionalProperties take': does(set(SKU, { additionalProperties: { properties: { code: { type: 'string' } } } })) },
    ],
    // The tool leaves out what the server sets, and then asks for an object of nothing
    [
      does(set(BODY, { properties: { times: { type: 'object', description: 'When it was made.', properties: { created: { type: 'string', readOnly: true } } } } })),
      { 'Mark a property readOnly when everything in it is': does(set(`${BODY}.properties.times`, { readOnly: true })) },
    ],
  ],
  'undescribed-inputs': [
    [does(drop(`${SKU}.description`)), { 'each property of the body': does(set(SKU, { description: 'What to order.' })) }],
    [
      does(drop(`${GET}.parameters[0].description`)),
      { 'Describe each parameter': does(set(`${GET}.parameters[0]`, { description: 'How many orders to return.' })) },
    ],
    [
      does(drop(BODY), set(`${POST}.requestBody.content['application/json']`, { schema: lines }), drop(`${BODY}.description`)),
      { 'a body that is a list, a text or a file, in its requestBody': does(set(`${POST}.requestBody`, { description: 'The lines.' })) },
    ],
    [
      does(drop(`${POST}.requestBody.content['application/json']`), set(`${POST}.requestBody`, { content: { 'image/png': {} } })),
      { 'a body that is a list, a text or a file, in its requestBody': does(set(`${POST}.requestBody`, { description: 'A photo of what to order.' })) },
    ],
    [
      DESCRIBED_REFERENCE,
      {
        'each property of the body': does(set('$.components.schemas.Sku', { description: 'What to order.' })),
        'OpenAPI 3.0 and Swagger 2.0 do not read a description next to a $ref: put the $ref in an allOf': does(
          drop(`${SKU}['$ref']`),
          set(SKU, { allOf: [{ $ref: '#/components/schemas/Sku' }] }),
        ),
      },
    ],
    [
      does(drop(SKU), set(BODY, { properties: { sku: { allOf: [{ $ref: '#/components/schemas/Sku' }] } } })),
      { 'each property of the body': ['$.components.schemas.Sku', SKU].map((place) => does(set(place, { description: 'What to order.' }))) },
    ],
  ],
  'missing-request-example': [
    [
      does(set(BODY, { properties: { lines } })),
      {
        'Add an example to the schema of the body': [
          does(set(BODY, { example: { sku: 'a', lines: [{ count: 1 }] } })),
          does(set(`${BODY}.properties.lines`, { example: [{ count: 1 }] })),
        ],
        'or to its media type and generate with includeExamples': {
          ...does(set(`${POST}.requestBody.content['application/json']`, { example: { sku: 'a', lines: [{ count: 1 }] } })),
          ...generatesWith({ includeExamples: true }),
        },
      },
    ],
    [
      { ...does(set(BODY, { properties: { lines }, example: { sku: 'a', lines: [{ count: 1 }] } })), ...generatesWith({ stripExamples: true }) },
      { 'stripExamples removes both': generatesWith({ stripExamples: false }) },
    ],
  ],
  'invalid-output-schema': unread('$.components.schemas.Order.properties', 'total'),
  'missing-success-response': [
    [
      does(drop(`${POST}.responses['201']`)),
      {
        'Declare the success response with its schema': does(set(`${POST}.responses`, { '201': answer })),
        'or 204 if it returns nothing': does(set(`${POST}.responses`, { '204': { description: 'Created' } })),
      },
    ],
  ],
  'missing-response-schema': [
    TOO_LOW,
    NOT_READ,
    [
      does(drop(`${POST}.responses['201'].content`)),
      {
        'Give the response a schema that lists its properties': does(set(`${POST}.responses['201']`, answer)),
        'If it returns nothing, declare 204': does(drop(`${POST}.responses['201']`), set(`${POST}.responses`, { '204': { description: 'Created' } })),
      },
    ],
    [
      does(drop(`${GET}.responses['200'].content`)),
      {
        'Give the response a schema that lists its properties': does(set(`${GET}.responses['200']`, answer)),
        'A file needs only its media type (application/pdf)': does(set(`${GET}.responses['200']`, { content: { 'application/pdf': {} } })),
      },
    ],
    [
      does(drop(`${POST}.responses['201'].content`), set(`${POST}.responses['201']`, { content: { 'application/json': {}, 'application/xml': answer.content['application/json'] } })),
      { 'in the media type the tool shows: application/json, if it has that': does(set(`${POST}.responses['201']`, answer)) },
    ],
    [{ document: INVOICE }, { 'and in Swagger 2.0 also schema: { type: file }': does(set(`${GET}.responses['200']`, { schema: { type: 'file' } })) }],
  ],
  'missing-error-response': [
    [
      does(drop(`${POST}.responses['400']`)),
      {
        'Declare the 4xx responses a caller can act on': does(set(`${POST}.responses`, { '409': refusal })),
        'or a default response, with a schema': does(set(`${POST}.responses`, { default: refusal })),
      },
    ],
  ],
  'missing-error-schema': [
    TOO_LOW,
    [
      does(drop('$.components.responses.Refused.content')),
      { 'Write one error schema that lists its properties': does(set('$.components.responses.Refused', refusal)) },
    ],
    [
      { ...NOT_READ[0], ...does(set(`${POST}.responses`, { '400': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } } }), drop(`${POST}.responses['400']['$ref']`)) },
      NOT_READ[1],
    ],
  ],
  'unpaginated-list': [
    [
      does(drop(`${GET}.parameters`)),
      {
        'Add a limit, page or cursor parameter': ['limit', 'page', 'cursor'].map((name) =>
          does(set(GET, { parameters: [{ name, in: 'query', description: 'Which orders.', schema: { type: 'string' } }] })),
        ),
        'or maxItems when the list is always short': does(set(LIST, { maxItems: 100 })),
      },
    ],
  ],
  'heavy-tool': [
    [
      does(set(SKU, { description: 'What to order. '.repeat(400) })),
      {
        'Shorten what the message names': does(set(SKU, { description: 'What to order.' })),
        'maxDescriptionLength help with many properties and long descriptions': generatesWith({ maxDescriptionLength: 100 }),
      },
    ],
    [
      does(set(BODY, { properties: { part: deep(3) } })),
      {
        'generate with a lower maxSchemaDepth': generatesWith({ maxSchemaDepth: 3 }),
        'maxProperties and maxDescriptionLength help with many properties': generatesWith({ maxProperties: 3 }),
      },
    ],
  ],
  'heavy-output-schema': [
    [
      does(set('$.components.schemas.Order.properties', { part: deep(3) })),
      { 'Generate with a lower maxSchemaDepth': generatesWith({ maxSchemaDepth: 3 }), 'or with maxProperties': generatesWith({ maxProperties: 5 }) },
    ],
    [
      does(set('$.components.schemas.Order', { description: 'An order. '.repeat(30000) })),
      { 'or maxDescriptionLength': generatesWith({ maxDescriptionLength: 100 }) },
    ],
  ],
};

const scoreWith = async (...changes: Change[]): Promise<ScoreReport> => {
  const actions = changes.flatMap((change) => change.actions ?? []);
  const overlays = actions.length === 0 ? [] : [{ overlay: '1.0.0', info: { title: 'Changes', version: '1' }, actions }];
  const { document = GOOD } = changes.find((change) => change.document !== undefined) ?? {};
  const load = Object.assign({ overlays }, ...changes.map((change) => change.load)) as LoadOptions;
  const options = Object.assign({}, ...changes.map((change) => change.options)) as GenerateOptions;
  return (await OpenAPIToolGenerator.fromYAML(document, load)).score(options);
};

describe('story: every hint takes its issue away when it is followed to the letter', () => {
  const codes = ({ issues, fixes }: ScoreReport) => new Set([...issues, ...fixes].map(({ code }) => code));

  it('from a document without an issue', async () => {
    expect(await scoreWith()).toMatchObject({ score: 100, issues: [], fixes: [] });
  });

  it.each(Object.entries(HINTS))('%s', async (code, cases) => {
    // Every fix is one the hint names, and every sentence of the hint has one
    const { hint } = CHECKS[code as keyof typeof CHECKS];
    const followed = cases.flatMap(([, fixes]) => Object.keys(fixes));
    expect(followed.filter((words) => !hint.includes(words))).toEqual([]);
    const sentences = hint.split(/(?<=\.) (?=[A-Z])/);
    expect(sentences.filter((sentence) => !followed.some((words) => sentence.includes(words)))).toEqual([]);

    for (const [spoil, fixes] of cases) {
      const before = await scoreWith(spoil);
      expect(codes(before)).toContain(code);
      for (const fix of Object.values(fixes).flat()) {
        const after = await scoreWith(spoil, fix);
        expect(codes(after)).not.toContain(code);
        expect(after.score).toBeGreaterThanOrEqual(before.score);
        expect(compareScores(before, after).solved.map((issue) => issue.code)).toContain(code);
        expect(compareScores(after, before).new.map((issue) => issue.code)).toContain(code);
      }
    }
  });
});

describe('story: a description next to a $ref', () => {
  it.each([['3.0.3', ['undescribed-inputs']], ['3.1.0', []], ['3.2.0', []]])('in OpenAPI %s: %j', async (openapi, issues) => {
    const { tools } = await scoreWith(does(set('$', { openapi })), DESCRIBED_REFERENCE);
    expect(tools.flatMap((tool) => tool.issues.map(({ code }) => code))).toEqual(issues);
  });
});

describe('story: what changed between two scores', () => {
  const report = async (name: string, load?: LoadOptions) => (await OpenAPIToolGenerator.fromFile(fixturePath(name), load)).score();
  const equivalence = (version: string) => `supplementary/equivalence/${version}.yaml`;

  it.each(['swagger-2.0', 'openapi-3.1', 'openapi-3.2'])('one API written in %s and in OpenAPI 3.0: nothing is new, nothing solved', async (version) => {
    const [before, after] = await Promise.all([report(equivalence('openapi-3.0')), report(equivalence(version))]);
    const changes = compareScores(before, after);

    expect(changes).toMatchObject({ sameRules: true, gain: 0, new: [], solved: [], added: [], removed: [] });
    expect(changes.open).toHaveLength([before, ...before.tools].flatMap(({ issues }) => issues).length);
  });

  it('a real API: exactly what an overlay takes away is new, and solved again without it', async () => {
    const [good, other, gone] = ['/gists', '/gists/public', '/gists/starred'].map((path) => `$.paths['${path}'].get`);
    const actions = [
      { target: good, update: { summary: null, description: null } },
      { target: other, update: { operationId: 'gists-of-everybody' } },
      { target: gone, remove: true },
    ];
    const overlays: OverlayDocument[] = [{ overlay: '1.0.0', info: { title: 'Changes', version: '1' }, actions }];
    const [before, after] = await Promise.all([report('github-trimmed-3.0.json'), report('github-trimmed-3.0.json', { overlays })]);
    const changes = compareScores(before, after);
    const places = (issues: typeof changes.new) => issues.map(({ code, pointer }) => [code, pointer]);

    expect(places(changes.new)).toEqual([['missing-description', '/paths/~1gists/get']]);
    expect(changes).toMatchObject({ solved: [], added: [], removed: ['/paths/~1gists~1starred/get'] });
    expect(places(compareScores(after, before).solved)).toEqual(places(changes.new));
    // The issues of the operation that went are in no list, and every other one is still open
    const kept = before.tools.filter(({ path, method }) => !(path === '/gists/starred' && method === 'get'));
    expect(changes.open).toHaveLength([before, ...kept].flatMap(({ issues }) => issues).length);
  });
});

describe('story: the score needs little more memory than the tools it reads', () => {
  const uses = (name: string) => ({ anyOf: Array.from({ length: 60 }, () => ({ $ref: `#/components/schemas/${name}` })) });
  const levels = (count: number, last: object): object => (count === 0 ? last : { anyOf: [levels(count - 1, last)] });
  const text = `${'.'.repeat(200)}${'x'.repeat(5000)}`;
  const fields = { a: { type: 'string' }, b: { type: 'string' } };

  // A note joined to a long text takes no room, until something reads the whole and so writes it out: here for 0.5 GB
  // The tools have more text than the default budget of a schema allows
  const maxSchemaNodes = 1e9;
  it.each<[string, GenerateOptions, object]>([
    ['leaves out properties', { maxSchemaNodes, maxProperties: 1 }, uses('Some')],
    ['cuts off what is too deep', { maxSchemaNodes, maxSchemaDepth: 10 }, levels(6, uses('Some'))],
  ])('when a note says 90,000 times that the tool %s', (_, options, schema) => {
    const operation = { parameters: [{ name: 'q', in: 'query', schema }], responses: { '200': answer } };
    const document = {
      openapi: '3.0.3',
      info: { title: 'Shop', version: '1.0.0' },
      paths: Object.fromEntries(Array.from({ length: 25 }, (_entry, i) => [`/p${i}`, { get: operation }])),
      components: { schemas: { One: { type: 'object', description: text, properties: fields }, Some: uses('One') } },
    };
    const script = `
      const { OpenAPIToolGenerator } = require(${JSON.stringify(join(__dirname, '..', 'dist'))});
      OpenAPIToolGenerator.fromJSON(${JSON.stringify(document)})
        .then((generator) => generator.score({ ...${JSON.stringify(options)}, maxTotalSchemaNodes: Infinity }))
        .then(({ toolCount, tokens }) => console.log(toolCount, tokens > 1e8));`;
    const { stdout } = spawnSync(process.execPath, ['--max-old-space-size=150', '-e', script], { encoding: 'utf8' });
    expect(stdout).toBe('25 true\n');
  });
});

describe('story: the score and Ajv agree on which tools a client can use', () => {
  const ajv = new Ajv2020({ strict: false, logger: false, validateFormats: false });
  const isUsable = (schema: AnySchemaObject | undefined): boolean => {
    try {
      if (schema !== undefined) ajv.compile(schema);
      return true;
    } catch {
      return false;
    } finally {
      ajv.removeSchema(); // It remembers every $id
    }
  };

  it('on what a $ref finds', () => {
    const size = { $anchor: 'size', type: 'string' };
    const pet = { $id: 'https://shop.example/pet', $defs: { size }, properties: { size: { $ref: '#/$defs/size' }, again: { $ref: '#size' } } };
    const cases: Array<[isUsable: boolean, $ref: string, more?: object]> = [
      [true, '#'],
      [true, '#/$defs/pet'],
      [true, '#/$defs/pet/$defs/size'],
      [true, '#/%24defs/pet'],
      [true, '#/$defs/a~1b', { $defs: { 'a/b': size } }],
      [true, '#/$defs/a%2Fb', { $defs: { 'a/b': size } }],
      [true, 'https://shop.example/pet'],
      [true, 'https://shop.example/pet#'],
      [true, 'https://shop.example/pet#size'],
      [true, 'https://shop.example/pet#/$defs/size'],
      [true, '#size', { items: size }],
      [true, 'pet#size', { $id: 'https://shop.example/order' }],
      [true, 'https://shop.example/p%65t#s%69ze'],
      [true, '#s%69ze', { items: size }],
      [true, 'https://shop.example/%c3%a9', { items: { $id: 'https://shop.example/%C3%A9' } }],
      [true, 'urn:shop:p%65t', { items: { $id: 'urn:shop:pet' } }],
      [true, '#/default', { default: 'Rex' }],
      [false, '#/default', { default: null }],
      [false, '#size'],
      [false, '#/$defs/size'],
      [false, '#/$defs%2Fpet'],
      [false, '#/$defs/pet/$defs/size/type/nothing'],
      [false, 'pet#size'],
      [false, 'https://shop.example/pet#nothing'],
      [false, 'https://shop.example/pet#/$defs/nothing'],
      [false, 'https://shop.example/order'],
      [false, 'https://shop.example%2Fpet'],
      [false, 'https://shop.example/pet#s%6Fze'],
    ];
    for (const [usable, $ref, more] of cases) {
      const schema: AnySchemaObject = { $defs: { pet }, ...more, properties: { a: { $ref } } };
      expect([schema, isUsable(schema), outsideReferences(schema)]).toEqual([schema, usable, usable ? [] : [$ref]]);
    }
  });

  it.each<[file: string, load: LoadOptions, unusable: number, tools: number]>([
    ['petstore-3.0.yaml', {}, 0, 19],
    ['petstore-3.0.yaml', { dereference: false }, 13, 19],
    ['discord-trimmed-3.1.json', { dereference: false }, 60, 60],
  ])('on the tools of %s, loaded with %j', async (file, load, unusable, count) => {
    const generator = await OpenAPIToolGenerator.fromFile(fixturePath(file), load);
    const { tools } = await generator.score();
    const verdicts = (await generator.generateTools()).map(({ name, inputSchema, outputSchema }) => {
      const has = (code: string) => tools.find((tool) => tool.name === name)!.issues.some((issue) => issue.code === code);
      return {
        name,
        ajv: [isUsable(inputSchema), isUsable(outputSchema)],
        score: [!has('invalid-input-schema'), !has('invalid-output-schema')],
      };
    });
    expect(verdicts.filter(({ ajv, score }) => ajv.join() !== score.join())).toEqual([]);
    expect([verdicts.filter(({ ajv }) => ajv.includes(false)).length, verdicts.length]).toEqual([unusable, count]);
  });
});

/** What `score()` says about four real APIs, next to the same facts counted from their files and what `lint()` finds */
describe.each([
  ['petstore-3.0.yaml', { score: 87, grade: 'B' }, 2],
  ['github-trimmed-3.0.json', { score: 96, grade: 'A' }, 0],
  ['discord-trimmed-3.1.json', { score: 73, grade: 'C' }, 5],
  ['netlify-trimmed-2.0.json', { score: 93, grade: 'A' }, 28],
])('story: %s', (file, expected, endlessLists) => {
  type Operation = { summary?: string; description?: string; operationId?: string; deprecated?: boolean; responses: object };
  const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
  let operations: Operation[];
  let report: ScoreReport;
  let lists: string[];

  beforeAll(async () => {
    const document = yaml.parse(loadFixture(file)) as { paths: Record<string, Record<string, Operation>> };
    operations = Object.values(document.paths)
      .flatMap((item) => METHODS.flatMap((method) => item[method] ?? []))
      .filter(({ deprecated }) => !deprecated);
    const generator = await OpenAPIToolGenerator.fromJSON(document);
    report = await generator.score();
    lists = (await generator.lint()).findings.filter(({ code }) => code === 'unpaginated-list').map(({ path }) => path);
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

  it('takes points for an endless list only where lint() finds one', () => {
    const endless = report.tools
      .filter(({ issues }) => issues.some(({ code }) => code === 'unpaginated-list'))
      .map(({ method, path }) => `${method!.toUpperCase()} ${path}`);
    expect(endless.filter((label) => !lists.includes(label))).toEqual([]);
    expect(endless.length).toBe(endlessLists);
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
      await new AsyncFunction('OpenAPIToolGenerator', 'compareScores', 'shown', code)(OpenAPIToolGenerator, compareScores, shown);
    }
    expect(shown).toHaveLength(13);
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
