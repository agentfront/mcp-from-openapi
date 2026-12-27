/**
 * Tests for the agent-readiness score
 */

import { OpenAPIToolGenerator } from '../generator';
import { SCORE_RUBRIC_VERSION, SCORE_WEIGHTS } from '../score';
import type { ScoreReport, ToolScore } from '../score';
import type { GenerateOptions, LoadOptions } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const TEXT = { type: 'string', description: 'A text that says something.' };
const json = (schema: any, more: object = {}) => ({ description: 'x', content: { 'application/json': { schema, ...more } } });
const ERROR = json({ type: 'object', properties: { code: TEXT } });
const OK = json({ type: 'object', properties: { id: TEXT } });

/** An operation with nothing to improve; a test spoils one thing of it */
const good = (changes: object = {}): any => ({
  operationId: 'createOrder',
  summary: 'Create an order for a customer of the shop.',
  parameters: [{ name: 'shop', in: 'query', description: 'The shop.', schema: { type: 'string' } }],
  requestBody: json({ type: 'object', properties: { item: TEXT } }),
  responses: { '201': OK, '400': ERROR },
  ...changes,
});
/** The same for an operation that reads */
const goodRead = (changes: object = {}): any =>
  good({ operationId: 'listOrders', summary: 'List the orders of a customer of the shop.', requestBody: undefined, ...changes });
const documentOf = (paths: object, more: object = {}): any => ({
  openapi: '3.0.3',
  info: { title: 'Shop', version: '1.0.0' },
  servers: [{ url: 'https://shop.example' }],
  paths,
  ...more,
});

async function scoreOf(document: any, options?: GenerateOptions, load?: LoadOptions): Promise<ScoreReport> {
  return (await OpenAPIToolGenerator.fromJSON(document, load)).score(options);
}
/** The score of one operation */
async function toolScore(operation: any, { method = 'post', path = '/orders', options = {} as GenerateOptions } = {}): Promise<ToolScore> {
  const { tools } = await scoreOf(documentOf({ [path]: { [method]: operation } }), options);
  expect(tools).toHaveLength(1);
  return tools[0];
}
/** The issues of one operation as `code: points` */
async function lost(operation: any, where?: Parameters<typeof toolScore>[1]): Promise<Record<string, number>> {
  return Object.fromEntries((await toolScore(operation, where)).issues.map(({ code, points }) => [code, points]));
}

describe('generator.score()', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('gives a well-described operation every point', async () => {
    const report = await scoreOf(documentOf({ '/orders': { post: good() } }));

    expect(report).toEqual({
      rubricVersion: SCORE_RUBRIC_VERSION,
      score: 100,
      grade: 'A',
      valid: true,
      categories: { discovery: 100, inputs: 100, outputs: 100, size: 100 },
      toolCount: 1,
      tokens: report.tools[0].tokens,
      outputSchemaTokens: report.tools[0].outputSchemaTokens,
      issues: [],
      fixes: [],
      tools: [
        {
          name: 'createOrder',
          title: 'Create an order for a customer of the shop.',
          method: 'post',
          path: '/orders',
          pointer: '/paths/~1orders/post',
          score: 100,
          grade: 'A',
          categories: { discovery: 100, inputs: 100, outputs: 100, size: 100 },
          tokens: expect.any(Number),
          outputSchemaTokens: expect.any(Number),
          issues: [],
        },
      ],
    });
  });

  it('has 100 points to give', () => {
    expect(Object.values(SCORE_WEIGHTS).reduce((sum, points) => sum + points)).toBe(100);
  });

  it('counts the tokens of what a model reads, and those of the output schema apart', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(documentOf({ '/orders': { post: good() } }));
    const [{ name, description, inputSchema, outputSchema }] = await generator.generateTools();
    const [tool] = (await generator.score()).tools;

    expect(tool.tokens).toBe(Math.ceil(JSON.stringify({ name, description, inputSchema }).length / 4));
    expect(tool.outputSchemaTokens).toBe(Math.ceil(JSON.stringify(outputSchema).length / 4));
  });

  describe('discovery', () => {
    it.each([
      ['no summary and no description', { summary: undefined }, { 'missing-description': 20 }],
      ['a blank summary', { summary: '  ' }, { 'missing-description': 20 }],
      ['only the text a tool gets without one', { summary: undefined, description: 'POST /orders' }, { 'missing-description': 20 }],
      ['a blank description', { summary: undefined, description: ' ' }, { 'missing-description': 20 }],
      ['a short summary', { summary: 'Create an order now' }, { 'vague-description': 5 }],
      ['a summary of 20 characters', { summary: 'Create an order now.' }, {}],
      // A character of these says as much as two letters, or more
      ['a short summary in Chinese', { summary: '创建订单' }, { 'vague-description': 5 }],
      ['a sentence in Chinese', { summary: '客户付款后为其创建订单。' }, {}],
      ['a sentence in Japanese', { summary: '支払い後に注文を作成します。' }, {}],
      ['a sentence in Korean', { summary: '고객의 주문을 생성합니다.' }, {}],
      ['a description and no summary', { summary: undefined, description: 'Create an order in the shop.' }, {}],
      ['no operationId', { operationId: undefined }, { 'missing-operation-id': 10 }],
      ['an operationId too long for a name', { operationId: 'createOrder'.repeat(7) }, { 'cut-name': 3 }],
      ['an operationId with characters a name cannot have', { operationId: '__create  order__' }, {}],
      ['one that also ends like a cut name', { operationId: 'create__order_20240101' }, {}],
      ['one that does so after a slash', { operationId: 'order/20240101' }, {}],
      ['one without a character a name can have', { operationId: '注文を取得する' }, { 'hashed-name': 10 }],
      ['one that has some', { operationId: '注文を取得する.v2' }, {}],
      ['a name and a description of an extension', { operationId: undefined, summary: undefined, 'x-mcp': { name: 'order', description: 'Create an order in the shop.' } }, {}],
      ['an empty description of an extension', { 'x-mcp': { description: '' } }, { 'missing-description': 20 }],
    ])('reads %s', async (_, changes, issues) => {
      expect(await lost(good(changes))).toEqual(issues);
    });

    it('judges the description and the name the options make', async () => {
      const short = good({ summary: 'Create order', description: 'Create an order in the shop and return its id.' });
      expect(await lost(short, { options: { descriptionStrategy: 'combined' } })).toEqual({});

      const long = good({ operationId: 'createOrder'.repeat(7) });
      expect(await lost(long, { options: { maxToolNameLength: 100 } })).toEqual({});
      // Only the hash is left of it
      expect(await lost(good(), { options: { maxToolNameLength: 10 } })).toEqual({ 'cut-name': 3 });

      const named = { namingStrategy: { toolNameGenerator: () => 'order' } };
      expect(await lost(good({ operationId: undefined }), { options: named })).toEqual({});
      expect(await lost(good({ operationId: '注文' }), { options: named })).toEqual({});
    });

    it('says which name it is about', async () => {
      const message = async (changes: object) => (await toolScore(good(changes))).issues[0].message;
      const long = 'createOrder'.repeat(7);
      expect(await message({ operationId: long })).toBe('The operationId has 77 characters, so the name is cut and ends in a hash.');
      expect(await message({ 'x-mcp': { name: long } })).toBe('The name in x-mcp has 77 characters, so the name is cut and ends in a hash.');
      expect(await message({ operationId: '注文' })).toBe('The operationId has no character the name of a tool can have, so the name is a hash.');
      expect(await message({ 'x-mcp': { name: '注文' } })).toBe('The name in x-mcp has no character the name of a tool can have, so the name is a hash.');
    });

    describe('a tool that says it only reads', () => {
      const get = (summary: string, changes: object = {}) => goodRead({ summary, ...changes });
      const at = (operation: any, method = 'get', options: GenerateOptions = {}) => lost(operation, { method, options });

      it.each(['Revokes a token.', 'Publish an order for the shop.', 'Uninstalls your app from a shop.', 'update the order of a customer'])(
        'does not, when its description starts with "%s"',
        async (summary) => {
          expect(await at(get(summary, { operationId: 'orders' }))).toMatchObject({ 'unsafe-get': 10 });
        },
      );

      it('knows what changes something', async () => {
        const verbs =
          'Activates Adds Approves Archives Assigns Blocks Cancels Changes Clears Closes Creates Deactivates Deletes Denies Destroys ' +
          'Disables Dismisses Enables Imports Inserts Installs Invites Joins Locks Merges Modifies Moves Mutes Pauses Posts Publishes ' +
          'Purges Pushes Registers Rejects Removes Renames Replaces Resets Restarts Restores Resumes Revokes Rotates Saves Schedules ' +
          'Sends Sets Shares Starts Stops Suspends Syncs Terminates Transfers Triggers Uninstalls Unlocks Updates Uploads Deny Modify';
        const paths = Object.fromEntries(verbs.split(' ').map((verb) => [`/${verb}`, { get: get(`${verb} an order of the shop.`, { operationId: verb }) }]));
        const { tools } = await scoreOf(documentOf(paths));
        expect(tools.filter(({ issues }) => issues[0]?.code !== 'unsafe-get').map(({ name }) => name)).toEqual([]);
      });

      it.each([
        ...['Returns a token that was revoked.', 'Update history of an order.', 'Open orders of a customer.', 'Set of all orders of a shop.'],
        ...['Shares of the owners of a shop.', 'Posts a user has liked, newest first.', 'Changes the customer had made to an order.'],
        ...['Open a stream of new orders.', 'Submit a query and return the matching orders.'],
      ])(
        'does, when its description starts with "%s"',
        async (summary) => {
          // Whatever its name says: this one is `updateHistory`
          expect(await at(get(summary, { operationId: 'updateHistory' }))).toEqual({});
        },
      );

      it('says why, and is fine once the document or the options say otherwise', async () => {
        const publish = get('Publish an order for the shop.');
        expect((await toolScore(publish, { method: 'head' })).issues[0].message).toBe(
          'The tool says it is read-only, as its method is HEAD, so a client can run it without asking. ' +
            "Its description says it changes something: 'Publish an order for the shop.'.",
        );
        for (const readOnlyHint of [false, true]) {
          expect(await at({ ...publish, 'x-mcp': { annotations: { readOnlyHint } } })).toEqual({});
          expect(await at({ ...publish, 'x-mcp': { annotations: { readOnlyHint } } }, 'post')).toEqual({});
        }
        expect(await at(publish, 'get', { inferAnnotations: false })).toEqual({});
        expect(await at(publish, 'post')).toEqual({});
      });
    });

    it('finds tools that cannot be told apart by name or description', async () => {
      const { tools } = await scoreOf(documentOf({ '/a': { post: good() }, '/b': { post: good() }, '/c': { post: good({ operationId: 'c', summary: 'Something else, in enough words.' }) } }));

      expect(tools.map(({ issues }) => issues.map(({ code, points }) => [code, points]))).toEqual([
        [['shared-description', 5]],
        [['duplicate-name', 8], ['shared-description', 5]],
        [],
      ]);
      expect(tools[1].issues[0].message).toBe("Another tool already has the name 'createOrder', so this one ends in a hash.");
      expect(tools[0].issues[0].message).toBe(`1 other tool(s) have the same description, such as '${tools[1].name}'.`);
    });

    it('tells long descriptions apart by their length and their ends', async () => {
      const long = (start: string, end: string, length = 20000) => `${start}${'x'.repeat(length)}${end}`;
      const summaries = [long('a', 'a'), long('a', 'a'), long('a', 'b'), long('b', 'a'), long('a', 'a', 20001)];
      const paths = Object.fromEntries(summaries.map((summary, i) => [`/${i}`, { post: good({ operationId: `p${i}`, summary }) }]));
      const { tools } = await scoreOf(documentOf(paths));
      expect(tools.map(({ issues }) => issues.some(({ code }) => code === 'shared-description'))).toEqual([true, true, false, false, false]);
    });
  });

  describe('inputs', () => {
    const body = (schema: any, more?: object) => good({ requestBody: json(schema, more) });

    it.each([
      ['an object without properties', { type: 'object' }],
      ['an object with an empty map of properties', { type: 'object', properties: {}, description: 'The order.' }],
      ['an object open to any property', { type: ['object', 'null'], additionalProperties: true }],
      ['a list that does not say of what', { type: 'array', description: 'The orders.' }],
      ['a list that says how long it is, not of what', { type: 'array', minItems: 1, maxItems: 9, uniqueItems: true, description: 'The orders.' }],
      ['an object that says how many properties it has, not which', { type: 'object', minProperties: 1, maxProperties: 9 }],
      ['no constraint', {}],
      ['no schema', undefined],
      ['only alternatives that name nothing', { anyOf: [{ type: 'object' }, { type: 'array', items: {} }, { type: 'null' }] }],
      ['only parts that name nothing', { type: 'object', allOf: [{ oneOf: [{ type: 'object' }, {}] }], minProperties: undefined }],
    ])('charges a body with %s', async (_, schema) => {
      expect(await lost(body(schema))).toEqual({ 'untyped-body': 20 });
    });

    it('charges a body that maxSchemaDepth leaves nothing of', async () => {
      const either = { anyOf: [{ type: 'object', properties: { item: TEXT } }, { type: 'object', properties: { id: TEXT } }] };
      expect(await lost(body(either))).toEqual({});
      expect(await lost(body(either), { options: { maxSchemaDepth: 2 } })).toMatchObject({ 'untyped-body': 20 });
    });

    it.each([
      ['a map to texts', { type: 'object', additionalProperties: { type: 'string' }, description: 'Labels.' }],
      ['a text', { type: 'string', description: 'The order as CSV.' }],
      ['an object that needs a property', { type: 'object', required: ['id'], description: 'The order.', example: { id: 1 } }],
    ])('takes a body that is %s', async (_, schema) => {
      expect(await lost(body(schema))).toEqual({});
    });

    it.each([
      ...['Any value.', 'Any JSON is allowed.', 'any valid JSON type', 'Any data to keep.', 'Any keys.', 'Any object.', 'Any property.', 'Any properties.'],
      ...['Arbitrary metadata to keep with the order.', 'A set of key-value pairs.', 'Key value pairs.', 'A key/value map.', 'Free-form notes.', 'Can be anything.'],
      ...['Any value is right.', 'An object with any keys you like.', 'Contains `key:value` pairs.', 'Input keys and values of the job.'],
      ...['A set of key\u2013value pairs.', 'The name/value pairs to keep.'],
      ...['The value. Has to be a valid, non-empty [JSON](https://www.json.org) value.', 'Must be a [valid](https://www.json.org), non-empty JSON blob.'],
      ...['A valid JSON object.', 'Valid JSON', 'Must contain valid JSON.', 'Any properties are allowed.', 'Any keys can be used.', 'Any key you like.'],
    ])('asks for no type where any value is right: "%s"', async (description) => {
      const schemas = [{}, { type: 'object' }, { type: 'object', additionalProperties: true }];
      const parameters = schemas.map((schema, i) => ({ name: `p${i}`, in: 'query', description, schema }));
      const properties = Object.fromEntries(schemas.map((schema, i) => [`p${i}`, { ...schema, description }]));
      expect(await lost(good({ parameters, requestBody: json({ type: 'object', properties }) }))).toEqual({});
      for (const schema of schemas) expect(await lost(good({ requestBody: { ...json(schema), description } }))).toEqual({});
    });

    it.each([
      ...['The options of the order.', 'Matches many of the values.', 'Not valid once it is sent.', 'The keys to turn on.'],
      ...['The order, as valid JSON.', 'Any other keys are rejected.', 'Any properties not sent stay.', 'Orders with any of the values.', 'The name and value of a tag.'],
      ...['If any data is invalid, the call fails.', "Don't send any value.", 'Not editable: any value returns 400.', 'Fails if anything is missing.'],
      ...['A valid JSON object with the order.', 'Valid JSON is what the shop expects.', 'Any properties you omit stay.', 'Any keys are removed.'],
    ])(
      'asks for one where the description says something else: "%s"',
      async (description) => {
        expect(await lost(good({ requestBody: { ...json({}), description } }))).toEqual({ 'untyped-body': 20 });
        expect(await lost(good({ parameters: [{ name: 'more', in: 'query', description, schema: {} }], requestBody: undefined }))).toEqual({ 'untyped-inputs': 15 });
      },
    );

    it('finds that any value is right in each part of a schema that can say so', async () => {
      const $ref = '#/components/schemas/Any';
      const parts = [
        ...[{ $ref }, { allOf: [{ $ref }] }, { nullable: true, allOf: [{ $ref }] }, { anyOf: [{ $ref }, { type: 'object' }] }],
        ...[{ type: 'array', items: { $ref } }, { type: 'object', additionalProperties: { $ref } }],
      ];
      const at = async (description: string) => {
        const components = { schemas: { Any: { type: 'object', description } } };
        const operations = parts.flatMap((schema) => [
          good({ parameters: [{ name: 'more', in: 'query', schema: { description: 'What to keep.', ...schema } }], requestBody: undefined }),
          body({ type: 'object', properties: { more: { allOf: [schema], description: 'What to keep.' } } }),
          good({ requestBody: { content: json(schema).content }, responses: { '200': json(schema), '400': json(schema) } }),
        ]);
        const { tools } = await scoreOf(documentOf(Object.fromEntries(operations.map((post, i) => [`/${i}`, { post }])), { components }));
        const found = tools.flatMap(({ issues }) => issues.map(({ code }) => code)).filter((code) => /^untyped|-schema$/.test(code));
        return [...new Set(found)].sort();
      };
      expect(await at('Arbitrary keys of the shop.')).toEqual([]);
      expect(await at('The keys of the shop.')).toEqual(['missing-error-schema', 'missing-response-schema', 'untyped-body', 'untyped-inputs']);
    });

    it('finds it wherever it stands in a description, up to 1,000 characters', async () => {
      const at = async (description: string) => Object.keys(await lost(good({ parameters: [{ name: 'more', in: 'query', description, schema: {} }] })));
      const text = 'What to keep with the order. '.repeat(30);
      expect(await at(text)).toContain('untyped-inputs');
      expect(await at(`${text}Any value.`)).not.toContain('untyped-inputs');
      // Or only at its start, after the line breaks and blanks a YAML file can leave there
      expect(await at('What to keep, as valid JSON.')).toContain('untyped-inputs');
      expect(await at(`\n${' '.repeat(300)}Valid JSON.`)).not.toContain('untyped-inputs');
      // Longer ones are not read, and say something
      expect(await at(text.padEnd(1000, '.'))).toContain('untyped-inputs');
      expect(await at(text.padEnd(1001, '.'))).not.toContain('untyped-inputs');
    });

    it('does not take a description for a type when a depth cut took out what it is about', async () => {
      const deep = (description: string) => ({ type: 'object', description, properties: { a: { type: 'object', properties: { b: TEXT } } } });
      const at = (description: string) =>
        lost(good({ requestBody: json({ type: 'object', properties: { settings: deep(description) } }), responses: { '200': json(deep(description)), '400': ERROR } }), {
          options: { maxSchemaDepth: 1 },
        });
      expect(await at('Key/value pairs of the shop.')).toMatchObject({ 'untyped-inputs': 8 });
      // Too long to read
      expect(await at('The settings. '.repeat(100))).not.toHaveProperty('untyped-inputs');
    });

    it('charges little for a body that does little harm', async () => {
      const closed = json({ type: 'object', properties: {}, additionalProperties: false });
      expect(await lost(good({ requestBody: { ...closed, required: true } }))).toEqual({ 'untyped-body': 5 });
      // One the call can leave out is no input at all
      expect(await lost(good({ requestBody: closed }))).toEqual({});

      // Where no body is expected, unless it is required
      const content = json({ type: 'object' });
      expect(await lost(good({ requestBody: content }), { method: 'delete' })).toEqual({ 'untyped-body': 5 });
      expect(await lost(good({ requestBody: { ...content, required: true } }), { method: 'delete' })).toEqual({ 'untyped-body': 20 });
      for (const method of ['options', 'trace']) expect(await lost(good({ requestBody: content }), { method })).toMatchObject({ 'untyped-body': 5 });
      for (const method of ['put', 'patch']) expect(await lost(good({ requestBody: content }), { method })).toEqual({ 'untyped-body': 20 });
    });

    it('is not misled by definitions nothing uses', async () => {
      const at = (keywords: object) => {
        const schema = { type: 'object', ...keywords };
        const filter = { name: 'filter', in: 'query', description: 'Which orders.', schema };
        return lost(good({ parameters: [filter], requestBody: undefined, responses: { '200': json(schema), '400': ERROR } }));
      };
      const unused = { state: { type: 'string' } };
      for (const keywords of [{ $defs: unused }, { definitions: unused }]) {
        expect(await at(keywords)).toEqual({ 'untyped-inputs': 15, 'missing-response-schema': 5 });
        expect(await at({ ...keywords, patternProperties: { '^x': { type: 'string' } } })).toEqual({});
      }
    });

    it('is not misled by a client target that closes every object', async () => {
      const open = { name: 'filter', in: 'query', description: 'Which orders.', schema: { type: 'object' } };
      for (const target of [undefined, 'claude', 'openai', 'gemini', 'strict'] as const) {
        const at = (operation: any) => lost(operation, { options: { target } });
        expect(await at(good({ parameters: [open], requestBody: undefined }))).toEqual({ 'untyped-inputs': 15 });
        for (const schema of [{ type: 'object' }, { type: 'object', properties: {}, required: [] }]) {
          expect(await at(body(schema))).toEqual({ 'untyped-body': 20 });
          const closed = { ...json({ ...schema, additionalProperties: false }), required: true };
          expect(await at(good({ requestBody: closed }))).toEqual({ 'untyped-body': 5 });
        }
        const labels = { type: 'object', description: 'Labels.', additionalProperties: { type: 'string' } };
        expect(await at(good({ parameters: [{ ...open, schema: labels }] }))).toEqual({});
      }
    });

    it.each([
      ['a file without a schema', 'application/octet-stream', {}, { 'undescribed-inputs': 6 }],
      ['a described file', 'image/*', { schema: { description: 'The photo.' } }, {}],
      ['a described text', 'text/plain', { schema: { description: 'The note.' } }, {}],
      ['an XML object with a property that says nothing', 'application/xml', { schema: { type: 'object', properties: { a: { description: 'x' } } } }, { 'untyped-inputs': 8 }],
      ['an XML object that names nothing', 'application/xml', { schema: { type: 'object', description: 'The order.' } }, { 'untyped-body': 20 }],
      ['anything, in any format', '*/*', { schema: { description: 'The order.' } }, { 'untyped-body': 20 }],
    ])('reads a body that is %s', async (_, mediaType, media, issues) => {
      expect(await lost(good({ requestBody: { content: { [mediaType]: media } } }))).toEqual(issues);
    });

    it('charges inputs without a type or a description by their share', async () => {
      const parameters = [
        { name: 'a', in: 'query', description: 'Typed.', schema: { type: 'string' } },
        { name: 'b', in: 'query', description: 'The size.', schema: { default: 1, 'x-note': 'no type' } },
        { name: 'c', in: 'query', schema: { type: 'string' } },
      ];
      const tool = await toolScore(good({ parameters, requestBody: undefined }));

      expect(tool.issues).toEqual([
        expect.objectContaining({ code: 'untyped-inputs', points: 5, message: '1 of 3 input(s) do not say what they take: b.' }),
        expect.objectContaining({
          code: 'undescribed-inputs',
          points: 4,
          message: '1 of 3 input(s) have no description, or one that only repeats the name: c.',
        }),
      ]);
      expect(tool.categories.inputs).toBe(70);
      expect(await lost(good({ parameters: [parameters[1]], requestBody: undefined }))).toEqual({ 'untyped-inputs': 15 });
    });

    it.each([
      ['an empty one', ''],
      ['punctuation', '-'],
      ['the name in other letters', 'Order ID.'],
      ['something else than text', 5],
    ])('takes %s for no description', async (_, description) => {
      const parameters = [{ name: 'order_id', in: 'query', description, schema: { type: 'string' } }];
      const { tools } = await scoreOf(documentOf({ '/orders': { post: good({ parameters, requestBody: undefined }) } }), {}, { validate: false });
      expect(tools[0].issues.map(({ code, points }) => [code, points])).toEqual([['undescribed-inputs', 12]]);
    });

    it('takes a range for a description', async () => {
      const parameters = [{ name: 'size', in: 'query', description: '1-100', schema: { type: 'string' } }];
      expect(await lost(good({ parameters }))).toEqual({});
    });

    it('looks past the blanks a description starts with', async () => {
      const at = (description: string) => lost(good({ parameters: [{ name: 'size', in: 'query', description, schema: { type: 'string' } }] }));
      const blanks = ' '.repeat(900);
      expect(await at(`${blanks}How many of them.`)).toEqual({});
      expect(await at(`${blanks}Size.`)).toEqual({ 'undescribed-inputs': 6 });
    });

    it('takes the note of a depth cut for no description, and what stands before it for one', async () => {
      const filter = (description?: string) => ({ type: 'object', description, properties: { a: { type: 'object', properties: { b: TEXT } } } });
      const issuesOf = async (schema: object) => {
        const { issues } = await toolScore(body({ type: 'object', properties: { filter: schema } }), { options: { maxSchemaDepth: 1 } });
        return issues.filter(({ category }) => category === 'inputs').map(({ code }) => code);
      };
      expect(await issuesOf(filter())).toEqual(['untyped-inputs', 'undescribed-inputs']);
      expect(await issuesOf(filter('Which orders.'))).toEqual(['untyped-inputs']);
    });

    it('charges at least one point', async () => {
      const properties = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, i === 0 ? {} : TEXT]));
      expect(await lost(body({ type: 'object', properties }))).toMatchObject({ 'untyped-inputs': 1, 'undescribed-inputs': 1 });
    });

    it('takes an ID in a path for described when the path says of what', async () => {
      const at = (path: string, name: string) => {
        const parameters = [{ name, in: 'path', required: true, schema: { type: 'string' } }];
        return lost(good({ parameters, requestBody: undefined }), { path });
      };
      const named = [
        ...[['/shops/{shop_id}', 'shop_id'], ['/shops/{shopId}/orders', 'shopId'], ['/v1/tax-policies/{tax_policy_uuid}', 'tax_policy_uuid']],
        ...[['/dns_zones/{zone_id}', 'zone_id'], ['/modules/{module_name}', 'module_name'], ['/shop/{shop-key}/', 'shop-key']],
        ...[['/shops/{tax_shop_id}', 'tax_shop_id'], ['/shop-events/{my_shop_event_id}', 'my_shop_event_id'], ['/tax/shops/{taxShopId}', 'taxShopId']],
        ...[['/shops/{shop_id}.json', 'shop_id'], ["/shops('{shop_id}')/orders", 'shop_id'], ['/shops/{shop_id}:close', 'shop_id']],
        ...[['/people/{person_id}', 'person_id'], ['/children/{childId}', 'childId'], ['/indices/{index_name}', 'index_name']],
        ...[['/quizzes/{quiz_id}', 'quiz_id'], ['/shelves/{shelf_id}', 'shelf_id'], ['/matrices/{matrix_id}', 'matrix_id'], ['/vertices/{vertex_id}', 'vertex_id']],
      ];
      for (const [path, name] of named) expect([path, await at(path, name)]).toEqual([path, {}]);
      // `id` alone does not say of what, nor `shop` what of it
      const unnamed = [
        ...[['/shops/{id}', 'id'], ['/shops/{shop}', 'shop'], ['/{shop_id}', 'shop_id'], ['/orders/{shop_id}', 'shop_id'], ['/shops/{shop_state}', 'shop_state']],
        ...[['/shop-events/{shop_id}', 'shop_id'], ['/tax-shops/{pet_shop_id}', 'pet_shop_id'], ['/shops/v1:{shop_id}', 'shop_id'], ['/{id}', 'id']],
      ];
      for (const [path, name] of unnamed) expect([path, await at(path, name)]).toEqual([path, { 'undescribed-inputs': 12 }]);
      // Nor is it about a query parameter of the same name
      const both = ['path', 'query'].map((where) => ({ name: 'shop_id', in: where, required: true, schema: { type: 'string' } }));
      expect(await lost(good({ parameters: both, requestBody: undefined }), { path: '/shops/{shop_id}' })).toEqual({ 'undescribed-inputs': 6 });
    });

    it('finds the description of an input in what its schema combines', async () => {
      const Address = { type: 'object', description: 'Where to send it.', properties: { city: TEXT }, example: { city: 'Haifa' } };
      const at = async (address: object, openapi = '3.1.0') => {
        const operation = body({ type: 'object', properties: { address } });
        const { tools } = await scoreOf(documentOf({ '/orders': { post: operation } }, { openapi, components: { schemas: { Address } } }));
        return tools[0].issues.map(({ code }) => code);
      };
      const $ref = '#/components/schemas/Address';
      expect(await at({ $ref })).toEqual([]);
      expect(await at({ nullable: true, allOf: [{ $ref }] }, '3.0.3')).toEqual([]);
      expect(await at({ anyOf: [{ $ref }, { type: 'null' }] })).toEqual([]);
      expect(await at({ oneOf: [{ type: 'string' }, { allOf: [{ $ref }] }] })).toEqual([]);
      expect(await at({ anyOf: [{ type: 'string', description: 'Address' }, { type: 'null' }] })).toEqual(['undescribed-inputs']);
    });

    it('reads a body with alternatives property by property, as the agent fills it in', async () => {
      const card = { type: 'object', properties: { kind: TEXT, number: { type: 'string' }, extra: { description: 'More.' } } };
      const bank = { type: 'object', properties: { kind: TEXT, number: TEXT, iban: { type: 'string' } } };
      const tool = await toolScore(body({ description: 'How to pay.', oneOf: [card, bank] }));
      expect(tool.issues.map(({ message }) => message)).toEqual([
        // `shop`, and four names in the two alternatives, of which one describes `number`
        '1 of 5 input(s) do not say what they take: body.extra.',
        '1 of 5 input(s) have no description, or one that only repeats the name: body.iban.',
      ]);
    });

    it('takes a property for described and typed when one part of the body does so and another narrows it', async () => {
      const payment = { type: 'object', properties: { kind: TEXT } };
      const at = async (schema: object) => (await toolScore(body(schema))).issues.map(({ message }) => message);
      for (const narrowed of [{ enum: ['card'] }, { example: 'card' }, { type: 'null' }, {}]) {
        const card = { allOf: [payment, { type: 'object', properties: { kind: narrowed } }] };
        expect(await at(card)).toEqual([]);
        expect(await at({ oneOf: [card, payment] })).toEqual([]);
        expect(await at({ ...payment, oneOf: [{ properties: { kind: narrowed } }] })).toEqual([]);
      }
      const nameless = { type: 'object', properties: { kind: {} } };
      expect(await at({ oneOf: [nameless, nameless] })).toEqual([
        '1 of 2 input(s) do not say what they take: body.kind.',
        '1 of 2 input(s) have no description, or one that only repeats the name: body.kind.',
      ]);
    });

    it('takes the note of maxProperties for no description', async () => {
      const filter = { type: 'object', properties: { a: TEXT, b: TEXT, c: TEXT } };
      const at = (schema: object, maxProperties: number) =>
        lost(good({ requestBody: undefined, parameters: [{ name: 'filter', in: 'query', schema }] }), { options: { maxProperties } });
      for (const most of [1, 2, 3]) {
        expect(await at(filter, most)).toEqual({ 'undescribed-inputs': 12 });
        expect(await at({ ...filter, description: 'Which orders.' }, most)).toEqual({});
      }
    });

    it('says when a parameter is declared on the path, where its fix belongs', async () => {
      const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
      const [note, key] = ['note', 'api_key'].map((name) => ({ name, in: 'query', schema: { type: 'string' } }));
      const item = { parameters: [id, note, key], post: good({ parameters: [note], requestBody: undefined }) };
      const { tools } = await scoreOf(documentOf({ '/orders/{id}': item }));
      expect(tools[0].issues.map(({ message }) => message)).toEqual([
        '2 of 2 input(s) have no description, or one that only repeats the name: id (declared on the path), note.',
        'The agent has to fill in a credential itself: api_key (declared on the path).',
      ]);
    });

    it('says so too of the properties of a whole query', async () => {
      const content = { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: { state: { type: 'string' } } } } };
      const parameters = [{ name: 'q', in: 'querystring', description: 'What to return.', content }];
      const at = async (onPath: object, changes: object) => {
        const { tools } = await scoreOf(documentOf({ '/orders': { ...onPath, get: goodRead(changes) } }, { openapi: '3.2.0' }));
        return tools[0].issues.map(({ message }) => message.replace(/^.*: /, ''));
      };
      expect(await at({}, { parameters })).toEqual(['q.state.']);
      expect(await at({ parameters }, { parameters: undefined })).toEqual(['q.state (declared on the path).']);
    });

    it('cuts a long name', async () => {
      const [untyped, key] = [{ name: 'n'.repeat(101), in: 'query', schema: {} }, { name: `${'k'.repeat(100)}_api_key`, in: 'header', schema: TEXT }];
      const { issues } = await toolScore(good({ parameters: [untyped, key], requestBody: undefined }));
      expect(issues.map(({ message }) => message.replace(/^.*: /, ''))).toEqual([`${'n'.repeat(100)}....`, `${'n'.repeat(100)}....`, `${'k'.repeat(100)}....`]);
    });

    it.each([
      ['an object without properties', { type: 'object' }],
      ['a list that does not say of what', { type: 'array' }],
      ['a list of objects without properties', { type: 'array', items: { type: 'object' } }],
      ['a map to anything', { type: 'object', additionalProperties: {} }],
      ['a map that is open by name', { type: 'object', additionalProperties: true }],
    ])('sees a property of the body that is %s', async (_, schema) => {
      const properties = { item: TEXT, options: { ...schema, description: 'The options.' } };
      // One of three inputs, with the `shop` parameter
      expect(await lost(body({ type: 'object', properties }))).toEqual({ 'untyped-inputs': 5 });
    });

    it.each([
      ['an enum', { enum: ['a', 'b'] }],
      ['a list of texts', { type: 'array', items: { type: 'string' } }],
      ['a map to numbers', { type: 'object', additionalProperties: { type: 'number' } }],
      ['an object that is always empty', { type: 'object', additionalProperties: false }],
      ['always null', { type: 'null' }],
    ])('takes a property of the body that is %s', async (_, schema) => {
      const properties = { item: TEXT, options: { ...schema, description: 'The options.' } };
      const { tools } = await scoreOf(documentOf({ '/orders': { post: body({ type: 'object', properties }) } }, { openapi: '3.1.0' }));
      expect(tools[0].issues).toEqual([]);
    });

    it('sees a property the body requires without describing it', async () => {
      const { issues } = await toolScore(body({ type: 'object', properties: { item: TEXT }, required: ['sku'] }));
      // One of three inputs, with the `shop` parameter
      expect(issues.map(({ code, points, message }) => [code, points, message.replace(/^.*: /, '')])).toEqual([
        ['untyped-inputs', 5, 'sku.'],
        ['undescribed-inputs', 4, 'sku.'],
      ]);
    });

    it('does not ask what a part of the body takes that is the body again: no tool can spell it out', async () => {
      const $ref = '#/components/schemas/Category';
      const at = async (children: object, category: object = {}, options?: GenerateOptions, parameters: object[] = []) => {
        const own = { name: TEXT, children: { description: 'The categories below it.', ...children } };
        const schemas = { Category: { type: 'object', properties: own, ...category }, Lists: { type: 'array', items: { $ref: '#/components/schemas/Lists' } } };
        const paths = { '/categories': { post: good({ parameters, requestBody: json({ $ref }) }) } };
        const { tools } = await scoreOf(documentOf(paths, { openapi: '3.1.0', components: { schemas } }), options);
        return tools[0].issues.flatMap(({ code, points }) => (code.startsWith('untyped') ? `${code} ${points}` : []));
      };
      const list = { type: 'array', items: { $ref } };
      for (const children of [
        ...[list, { type: 'object', additionalProperties: { $ref } }, { type: 'object', additionalProperties: list }],
        ...[{ $ref }, { allOf: [{ $ref }] }, { allOf: [list] }, { anyOf: [list, { type: 'null' }] }, { oneOf: [list, { type: 'null' }] }],
      ]) {
        expect(await at(children)).toEqual([]);
        // A body that stays whole, and one of parts
        expect(await at(children, { minProperties: 1 })).toEqual([]);
        expect(await at(children, { properties: undefined, allOf: [{ properties: { name: TEXT } }, { properties: { children: { description: 'Those below it.', ...children } } }] })).toEqual([]);
        for (const target of ['claude', 'openai', 'gemini', 'strict'] as const) expect(await at(children, {}, { target })).toEqual([]);
      }

      // One part of the body can say what it takes for all
      const parts = [{ properties: { children: list } }, { properties: { name: TEXT, children: { description: 'Those below it.' } } }];
      expect(await at({}, { properties: undefined, allOf: parts })).toEqual([]);

      // Lists of lists without an end say nothing, and a depth cut takes out what a list of others says
      const others = { type: 'array', items: { type: 'object', properties: { children: TEXT } } };
      for (const children of [{ type: 'array' }, { $ref: '#/components/schemas/Lists' }]) {
        expect(await at(children)).toEqual(['untyped-inputs 8']);
        expect(await at(children, { minProperties: 1 })).toEqual(['untyped-inputs 8']);
      }
      expect([await at(others), await at(others, {}, { maxSchemaDepth: 1 })]).toEqual([[], ['untyped-inputs 8']]);
      // Nor does a parameter that only has the name
      const parameter = { name: 'children', in: 'query', description: 'The categories to show.', content: { 'application/json': { schema: {} } } };
      expect(await at(list, {}, {}, [parameter])).toEqual(['untyped-inputs 5']);
    });

    it('sees a parameter without a schema, though its tool has an input for it', async () => {
      const operation = good({ parameters: [{ name: 'shop', in: 'query', description: 'The shop.' }], requestBody: undefined });
      expect(await lost(operation)).toEqual({ 'untyped-inputs': 15 });

      const shared = { parameters: [{ name: 'shop', in: 'query', description: 'The shop.' }], post: good({ parameters: undefined, requestBody: undefined }) };
      const { tools } = await scoreOf(documentOf({ '/orders': shared }));
      expect(tools[0].issues.map(({ code }) => code)).toEqual(['untyped-inputs']);

      const content = { 'text/csv': {} };
      expect(await lost(good({ parameters: [{ name: 'shop', in: 'query', description: 'The shop.', content }] }))).toEqual({});
    });

    const parameter = (name: string, where: string, description?: string, changes: object = {}) =>
      good({ parameters: [{ name, in: where, description, schema: { type: 'string' } }], ...changes });

    it.each([
      ['api_key', 'header', undefined],
      ['shop-api-key', 'header', 'Your key.'],
      ['X-Auth-Token', 'header', undefined],
      ['Shop-Partner-Subscription-Key', 'header', undefined],
      ['token', 'header', undefined],
      ['access_token', 'cookie', undefined],
      ['access_token', 'query', undefined],
      ['apiKey', 'query', undefined],
      ['token', 'query', 'Authentication token. Requires scope: `orders:read`'],
      ['key', 'query', 'API key. Identifies your project.'],
      ['applicationKey', 'query', 'Your API key.'],
      ['SHOP-APPLICATION-KEY', 'header', undefined],
      ['X-Token', 'header', undefined],
      ['x_api_key', 'query', undefined],
    ])('finds that %s in the %s is a credential (%s)', async (name, where, description) => {
      // The agent should not see it, so it needs no description
      expect((await toolScore(parameter(name, where, description))).issues).toEqual([
        expect.objectContaining({ code: 'credential-input', points: 10, message: `The agent has to fill in a credential itself: ${name}.` }),
      ]);
    });

    it.each([
      ['session', 'cookie', 'The session to go on with.'],
      ['Idempotency-Key', 'header', 'Makes a second try harmless.'],
      ['token', 'query', 'The token of the package.'],
      ['key', 'query', 'The key of the setting.'],
      ['key', 'query', 'The author key, as in the list of authors.'],
      ['applicationKey', 'query', 'The product whose groups to search.'],
      ['app_key', 'query', 'The app whose orders to return.'],
      ['token_type', 'query', 'The kind of access token to return.'],
      ['workspace_api_key', 'query', 'Only what this key did.'],
      ['next_token', 'query', 'Where to go on.'],
    ])('takes %s in the %s for no credential (%s)', async (name, where, description) => {
      expect(await lost(parameter(name, where, description))).toEqual({});
    });

    it('knows how credentials are named and described', async () => {
      const at = async (where: string, names: string[], description?: string) => {
        const parameters = names.map((name) => ({ name, in: where, description, schema: { type: 'string' } }));
        return (await toolScore(good({ parameters }))).issues.map(({ code, message }) => [code, message.split(': ')[1]]);
      };
      const keys = ['access_key', 'api_key', 'app_key', 'application_key', 'auth_key', 'subscription_key', 'x_secret_access_key', 'authorization'];
      const tokens = ['access', 'api', 'auth', 'authentication', 'bearer', 'oauth', 'private'].map((kind) => `${kind}_token`);
      expect(await at('cookie', keys)).toEqual([['credential-input', `${keys.join(', ')}.`]]);
      expect(await at('cookie', tokens)).toEqual([['credential-input', `${tokens.join(', ')}.`]]);
      const texts = ['access token', 'API key', 'api-key', 'Bearer token', 'auth token', 'OAuth token', 'OAuth2 token', 'authentication token', 'Authorization token'];
      for (const text of texts) expect([text, await at('query', ['token'], `The ${text} to use.`)]).toEqual([text, [['credential-input', 'token.']]]);
    });

    it('takes a client_secret in the query for a credential next to a client_id only', async () => {
      const at = (...names: string[]) =>
        lost(good({ parameters: names.map((name) => ({ name, in: 'query', description: 'From the shop.', schema: { type: 'string' } })) }));
      expect(await at('client_id', 'client_secret')).toEqual({ 'credential-input': 10 });
      expect(await at('clientSecret', 'clientId')).toEqual({ 'credential-input': 10 });
      // The secret of one thing, such as a payment, which no security scheme can hold
      expect(await at('client_secret', 'shop')).toEqual({});
    });

    it('takes a query parameter the description of the tool names for what the call is about', async () => {
      const at = (summary: string, name: string, where = 'query') => lost(parameter(name, where, 'The access token.', { summary }));
      for (const name of ['token', 'access_token', 'accessToken']) {
        expect(await at('Revoke an access token of the shop.', name)).toEqual({});
        expect(await at('Revoke all that was given to a customer.', name)).toEqual({ 'credential-input': 10 });
        // In a header or a cookie it still says who calls
        expect(await at('Revoke an access token of the shop.', name, 'header')).toEqual({ 'credential-input': 10 });
      }
      // Nor does a tool about tokens name `token`
      expect(await at('Lists tokenized cards of the shop.', 'token')).toEqual({ 'credential-input': 10 });
    });

    it('takes a token in the path or the body for what the call is about: no security scheme can be there', async () => {
      const token = { type: 'string', description: 'The access token of the shop to connect.' };
      expect(await lost(body({ type: 'object', properties: { access_token: token } }))).toEqual({});
      const path = [{ name: 'token', in: 'path', required: true, description: 'The invitation.', schema: { type: 'string' } }];
      expect(await lost(good({ parameters: path }), { path: '/orders/{token}' })).toEqual({});
    });

    it.each([
      ['a format', { type: 'string', format: 'snowflake' }],
      ['null', { type: ['string', 'null'], format: 'uuid' }],
      ['other types', { type: ['string', 'integer', 'boolean', 'null'] }],
      ['other alternatives', { anyOf: [{ type: 'string' }, { type: 'integer' }, { enum: [true] }, { type: 'null' }] }],
    ])('takes the note a client target makes of %s for no description', async (_, schema) => {
      for (const target of ['claude', 'openai', 'gemini', 'strict'] as const) {
        const at = async (description?: string) => {
          const parameters = [{ name: 'id', in: 'query', description, schema }];
          const { tools } = await scoreOf(documentOf({ '/orders': { post: good({ parameters }) } }, { openapi: '3.1.0' }), { target });
          return tools[0].issues.map(({ code, points }) => [code, points]);
        };
        expect(await at()).toEqual([['undescribed-inputs', 6]]);
        expect(await at('Which order.')).toEqual([]);
      }
    });

    it('takes the note a client target puts in place of a $ref for no description', async () => {
      const properties = { item: { $ref: './item.yaml' }, note: { description: 'What to add.', allOf: [{ $ref: './note.yaml' }] } };
      const document = documentOf({ '/orders': { post: body({ type: 'object', properties }) } });
      for (const target of ['claude', 'openai', 'gemini', 'strict'] as const) {
        const { tools } = await scoreOf(document, { target }, { secureDefaults: true });
        expect(tools[0].issues.map(({ message }) => message)).toEqual([
          '2 of 3 input(s) do not say what they take: item, note.',
          '1 of 3 input(s) have no description, or one that only repeats the name: item.',
        ]);
      }
    });

    it('leaves out credentials, which are not the agent\'s to fill in', async () => {
      const document = documentOf(
        { '/orders': { post: good({ security: [{ key: [] }] }) } },
        { components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } } },
      );
      const { tools } = await scoreOf(document, { includeSecurityInInput: true });
      expect(tools[0].issues).toEqual([]);
    });

    it('asks for an example of a body with nested objects, as the agent sees it', async () => {
      const line = { type: 'object', description: 'A line.', properties: { sku: TEXT } };
      const nested = { type: 'object', properties: { lines: { type: 'array', description: 'The lines.', items: line } } };
      const example = { lines: [{ sku: 'a' }] };

      expect(await lost(body(nested))).toEqual({ 'missing-request-example': 3 });
      expect(await lost(body({ type: 'object', properties: { line } }))).toEqual({ 'missing-request-example': 3 });
      const map = { type: 'object', description: 'The lines, by number.', additionalProperties: line };
      expect(await lost(body({ type: 'object', properties: { map } }))).toEqual({ 'missing-request-example': 3 });
      expect(await lost(body(nested, { example }))).toEqual({ 'missing-request-example': 3 });
      expect(await lost(body(nested, { example }), { options: { includeExamples: true } })).toEqual({});
      expect(await lost(body({ type: 'object', properties: { line: { ...line, example: { sku: 'a' } } } }))).toEqual({});

      // One of a parameter is none of the body
      const parameters = [{ name: 'shop', in: 'query', description: 'The shop.', schema: { type: 'string', example: 'a' } }];
      expect(await lost({ ...body(nested), parameters })).toEqual({ 'missing-request-example': 3 });

      // A body that stays whole: it is its properties that can be nested, and its own example counts
      const whole = { ...nested, additionalProperties: true };
      expect(await lost(body(whole))).toEqual({ 'missing-request-example': 3 });
      expect(await lost(body({ ...whole, example }))).toEqual({});
      const nullable = { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'A note.' };
      expect(await lost(body({ type: 'object', properties: { item: TEXT, nullable }, additionalProperties: true }))).toEqual({});
    });

    it('reads the parameters, bodies and responses a document refers to, with dereference on or off', async () => {
      const ref = (kind: string) => ({ $ref: `#/components/${kind}/Shop` });
      const operation = good({ parameters: [], requestBody: ref('requestBodies'), responses: { '200': ref('responses'), '400': ref('responses') } });
      const components = {
        parameters: { Shop: { name: 'shop', in: 'query', schema: {} } },
        requestBodies: { Shop: json({ type: 'object' }) },
        responses: { Shop: { description: 'x' } },
      };
      const document = documentOf({ '/orders': { parameters: [ref('parameters')], post: operation } }, { components });
      for (const dereference of [true, false]) {
        const { tools } = await scoreOf(document, {}, { dereference });
        expect(tools[0].issues.map(({ code, message }) => `${code}: ${message}`)).toEqual([
          "untyped-body: The body names no field: the agent gets an input 'body' it cannot fill in.",
          'untyped-inputs: 1 of 1 input(s) do not say what they take: shop (declared on the path).',
          'undescribed-inputs: 1 of 1 input(s) have no description, or one that only repeats the name: shop (declared on the path).',
          'missing-response-schema: The success response (200) does not say what it returns.',
          'missing-error-schema: The error responses (400) do not say what they return.',
        ]);
      }
    });

    it('finds a $ref that leads out of the schema, which no client can follow', async () => {
      const properties = { item: { $ref: '#/components/schemas/Item' }, note: { $ref: './note.yaml' }, more: { type: 'array', description: 'More of them.', items: { $ref: './note.yaml' } } };
      const document = documentOf({ '/orders': { post: good({ requestBody: json({ type: 'object', properties }) }) } }, { components: { schemas: { Item: TEXT } } });
      const start = 'The input schema has a $ref to something outside it, which no client can follow:';

      const report = await scoreOf(document, {}, { dereference: false });
      expect(report.valid).toBe(true);
      expect(report.tools[0].issues).toEqual([
        {
          code: 'invalid-input-schema',
          severity: 'error',
          category: 'inputs',
          points: 30,
          message: `${start} #/components/schemas/Item, ./note.yaml.`,
          hint: expect.stringContaining('dereference: true'),
        },
      ]);
      expect(report.tools[0].score).toBe(70);
      expect(report.score).toBe(50);
      expect(report.issues).toEqual([
        expect.objectContaining({ code: 'invalid-tool-schemas', points: 20, message: expect.stringContaining('1 tool(s) have a schema no client can read: createOrder.') }),
      ]);

      // What stays in the document is read unless told otherwise
      const [secure] = (await scoreOf(document, {}, { secureDefaults: true })).tools;
      expect(secure.issues.map(({ message }) => message)).toEqual([`${start} ./note.yaml.`]);
    });

    it('takes a mistake in a schema for what it costs the tool: the keyword', async () => {
      const operation = good({
        parameters: [{ name: 'limit', in: 'query', description: 'How many.', schema: { type: 'int' } }],
        requestBody: json({ type: 'object', properties: { item: { ...TEXT, minLength: '1', required: true } } }),
      });
      const report = await scoreOf(documentOf({ '/orders': { post: operation } }));
      expect(report).toMatchObject({ valid: true, score: 92, issues: [] });
      expect(report.tools[0].issues).toEqual([
        expect.objectContaining({
          code: 'untyped-inputs',
          message: '1 of 2 input(s) do not say what they take: limit.',
          hint: expect.stringContaining('a type of JSON Schema (integer, not int)'),
        }),
      ]);
    });

    it('leaves out an input a client target leaves out: nothing is right for it', async () => {
      const parameters = [{ name: 'shop', in: 'query', description: 'The shop.', schema: TEXT }, { name: 'old', in: 'query', schema: false }];
      const { tools } = await scoreOf(documentOf({ '/orders': { post: good({ parameters }) } }, { openapi: '3.1.0' }), { target: 'openai' });
      expect(tools[0].issues).toEqual([]);
    });

    it('finds the description of a body that is one input', async () => {
      const { content } = json({ type: 'array', items: TEXT });
      expect(await lost(good({ requestBody: { content } }))).toEqual({ 'undescribed-inputs': 6 });
      expect(await lost(good({ requestBody: { content, description: 'The lines of the order.' } }))).toEqual({});
    });
  });

  describe('outputs', () => {
    const PLAIN = { description: 'x' };

    it.each([
      ['no response', {}, { 'missing-success-response': 15, 'missing-error-response': 10 }],
      ['nothing', undefined, { 'missing-success-response': 15, 'missing-error-response': 10 }],
      ['responses that are not an object', [], { 'missing-success-response': 15, 'missing-error-response': 10 }],
      ['only errors', { '400': ERROR }, { 'missing-success-response': 15 }],
      ['only a success', { '200': OK }, { 'missing-error-response': 10 }],
      ['a success without content', { '200': PLAIN, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['a success with a 3 in its code', { '203': PLAIN, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['a success with an open schema', { '2XX': json({}), '400': ERROR }, { 'missing-response-schema': 5 }],
      ['a success that is some object', { '200': json({ type: 'object', nullable: true }), '400': ERROR }, { 'missing-response-schema': 5 }],
      ['a map to numbers', { '200': json({ type: 'object', additionalProperties: { type: 'number' } }), '400': ERROR }, {}],
      ['errors that are some object', { '200': OK, '400': json({ type: 'object' }) }, { 'missing-error-schema': 5 }],
      ['a success of any type', { '200': { description: 'x', content: { '*/*': {} } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['errors without content', { '200': OK, '400': PLAIN, '5XX': PLAIN }, { 'missing-error-schema': 5 }],
      ['one described error of two', { '200': OK, '400': PLAIN, '500': ERROR }, {}],
      ['an error that says it is empty', { '200': OK, '404': { description: 'x', content: {} } }, {}],
      ['nothing to return', { '204': PLAIN, default: ERROR }, {}],
      ['a success that says it is empty', { '200': { description: 'x', content: {} }, default: ERROR }, {}],
      ['an object that is always empty', { '200': json({ type: 'object', additionalProperties: false }), default: ERROR }, {}],
      ['an answer that is always null', { '200': json({ type: 'null' }), default: ERROR }, {}],
      ['a redirect', { '302': PLAIN, default: ERROR }, {}],
      ['a redirect once the result is there', { '202': PLAIN, '302': PLAIN, '404': ERROR }, {}],
      ['a redirect instead of a success that says nothing', { '200': PLAIN, '302': PLAIN, '404': ERROR }, { 'missing-response-schema': 5 }],
      ['the same beside a 202', { '200': PLAIN, '202': PLAIN, '302': PLAIN, '404': ERROR }, { 'missing-response-schema': 5 }],
      ['only that nothing changed', { '304': PLAIN, '404': ERROR }, { 'missing-success-response': 15 }],
      ['a default response only', { default: ERROR }, {}],
      ['an image', { '200': { description: 'x', content: { 'image/png': {} } }, '4XX': ERROR }, {}],
      ['XML without a schema', { '200': { description: 'x', content: { 'text/xml': {} } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['XML in UTF-8 without a schema', { '200': { description: 'x', content: { 'application/xml; charset=utf-8': {} } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['XML in capitals without a schema', { '200': { description: 'x', content: { 'Application/XML ; charset=utf-8': {} } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['SOAP without a schema', { '200': { description: 'x', content: { 'application/soap+xml': {} } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['a feed', { '200': { description: 'x', content: { 'application/atom+xml': {} } }, '400': ERROR }, {}],
      ['a format named like XML', { '200': { description: 'x', content: { 'application/xml-dtd': {} } }, '400': ERROR }, {}],
      // Of several media types the tool shows one: JSON, if there is any
      ['an image beside JSON without a schema', { '200': { description: 'x', content: { 'image/png': {}, ...json({}).content } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['described XML beside JSON without a schema', { '200': { description: 'x', content: { 'application/xml': OK.content['application/json'], 'application/json': {} } }, '400': ERROR }, { 'missing-response-schema': 5 }],
      ['XML without a schema beside described JSON', { '200': { description: 'x', content: { 'application/xml': {}, ...OK.content } }, '400': ERROR }, {}],
      ['a key that is no status', { '200': OK, '400': ERROR, 'x-note': PLAIN }, {}],
    ])('reads %s', async (_, responses, issues) => {
      const { tools } = await scoreOf(documentOf({ '/orders': { post: good({ responses }) } }), {}, { validate: false });
      expect(Object.fromEntries(tools[0].issues.map(({ code, points }) => [code, points]))).toEqual(issues);
    });

    it('charges a read most for an answer it does not describe: the answer is all it is for', async () => {
      const reads = (responses: object) => goodRead({ responses });
      expect(await lost(reads({ '200': PLAIN, '400': ERROR }), { method: 'get' })).toEqual({ 'missing-response-schema': 12 });
      expect(await lost(reads({ '200': json({ type: 'object' }), '400': ERROR }), { method: 'get' })).toEqual({ 'missing-response-schema': 12 });
      expect(await lost(reads({ '200': { ...PLAIN, content: {} }, '400': ERROR }), { method: 'get' })).toEqual({});
    });

    it('takes a write of Swagger 2.0 that declares no schema at its word: it returns nothing', async () => {
      const at = async (method: string, response: object) => {
        const responses = { '200': response, '400': { description: 'x', schema: { type: 'string' } } };
        const operation = goodRead({ parameters: [], responses });
        const document = { swagger: '2.0', info: { title: 'Shop', version: '1' }, host: 'shop.example', paths: { '/orders': { [method]: operation } } };
        const { tools } = await scoreOf(document);
        return Object.fromEntries(tools[0].issues.map(({ code, points }) => [code, points]));
      };
      expect(await at('post', { description: 'Accepted. The response has no body.' })).toEqual({});
      // A read that returns nothing is an omission, and `{ type: object }` says nothing about what is there
      expect(await at('get', { description: 'The order.' })).toEqual({ 'missing-response-schema': 12 });
      expect(await at('post', { description: 'The order.', schema: { type: 'object' } })).toEqual({ 'missing-response-schema': 5 });
    });

    it('takes no keyword for an answer that does not say which values there are', async () => {
      const how = { $comment: 'x', deprecated: true, description: 'The order.', externalDocs: { url: 'https://shop.example' }, title: 'Order', xml: {} };
      const many = { maxItems: 9, maxProperties: 9, minItems: 1, minProperties: 1, nullable: true, readOnly: true, uniqueItems: true, writeOnly: false };
      const schema = { ...how, ...many, default: {}, example: {}, examples: [{}], 'x-note': 'x' };
      expect(await lost(good({ responses: { '200': json(schema), '400': ERROR } }))).toEqual({ 'missing-response-schema': 5 });
      for (const says of [{ pattern: 'a' }, { const: 1 }]) {
        expect(await lost(good({ responses: { '200': json({ ...schema, ...says }), '400': ERROR } }))).toEqual({});
      }
    });

    it('names the responses it is about', async () => {
      const tool = await toolScore(good({ responses: { '200': PLAIN, '400': PLAIN, '404': PLAIN } }));
      expect(tool.issues.map(({ message }) => message)).toEqual([
        'The success response (200) does not say what it returns.',
        'The error responses (400, 404) do not say what they return.',
      ]);
    });

    it('expects no body in the answer to a HEAD request', async () => {
      const operation = goodRead({ responses: { '200': PLAIN, '404': PLAIN } });
      expect(await lost(operation, { method: 'head' })).toEqual({});
    });

    it('reads a stream, and gives a response it could not read the benefit of the doubt', async () => {
      const events = { description: 'x', content: { 'application/jsonl': { itemSchema: { type: 'object' } } } };
      const stream = documentOf({ '/orders': { post: good({ responses: { '200': events, '400': ERROR } }) } }, { openapi: '3.2.0' });
      expect((await scoreOf(stream)).tools[0].issues).toEqual([]);
      for (const content of [{ 'application/json': { itemSchema: { type: 'object' } } }, { 'application/json': {}, ...events.content }]) {
        stream.paths['/orders'].post.responses['200'] = { description: 'x', content };
        expect((await scoreOf(stream)).tools[0].issues).toEqual([]);
      }
      // A boolean is a schema, `null` is none
      for (const [itemSchema, codes] of [[true, []], [false, []], [null, ['missing-response-schema']]] as const) {
        stream.paths['/orders'].post.responses['200'] = { description: 'x', content: { 'application/json': { itemSchema } } };
        expect((await scoreOf(stream, {}, { validate: false })).tools[0].issues.map(({ code }) => code)).toEqual(codes);
      }

      const unread = { $ref: './ok.yaml' };
      for (const response of [unread, { description: 'x', content: { 'application/json': unread } }]) {
        const elsewhere = documentOf({ '/orders': { post: good({ responses: { '200': response, '400': response } }) } }, { openapi: '3.2.0' });
        expect((await scoreOf(elsewhere, {}, { secureDefaults: true })).tools[0].issues).toEqual([]);
      }
    });

    it('finds a $ref that leads out of the output schema, which no client can follow', async () => {
      const document = documentOf({ '/orders': { post: good({ responses: { '200': json({ $ref: './order.yaml' }), '400': ERROR } }) } });
      const { tools } = await scoreOf(document, {}, { secureDefaults: true });
      expect(tools[0].issues).toEqual([
        expect.objectContaining({
          code: 'invalid-output-schema',
          points: 25,
          message: 'The output schema has a $ref to something outside it, which no client can follow: ./order.yaml.',
        }),
      ]);
      expect(tools[0].categories.outputs).toBe(0);
    });

    it('judges what a depth cut leaves of a response', async () => {
      const deep = json({ type: 'object', properties: { order: { type: 'object', properties: { id: TEXT } } } });
      const list = json({ type: 'array', items: OK.content['application/json'].schema });
      const at = (maxSchemaDepth: number, responses: object) => lost(good({ responses }), { options: { maxSchemaDepth } });

      expect(await at(1, { '200': deep, default: ERROR })).toEqual({});
      expect(await at(1, { '200': list, default: ERROR })).toEqual({ 'missing-response-schema': 5 });
      expect(await at(1, { default: list })).toEqual({ 'missing-response-schema': 5, 'missing-error-schema': 5 });
      // Under the `anyOf` of several responses, everything is one level deeper
      expect(await at(2, { '200': deep, '400': ERROR })).toEqual({});
      expect(await at(1, { '200': deep, '400': ERROR })).toEqual({ 'missing-response-schema': 5, 'missing-error-schema': 5 });

      // Also where a client target has no `anyOf`, or closes what is left
      for (const target of ['claude', 'openai', 'strict'] as const) {
        const options = { maxSchemaDepth: 1, target };
        expect(await lost(good({ responses: { '200': deep, '400': ERROR } }), { options })).toMatchObject({ 'missing-response-schema': 5, 'missing-error-schema': 5 });
        expect(await lost(good({ responses: { default: list } }), { options })).toMatchObject({ 'missing-response-schema': 5, 'missing-error-schema': 5 });
      }
    });

    it('sees what an answer says wherever a client target puts it', async () => {
      const [a, b] = ['a', 'b'].map((name) => ({ type: 'object', properties: { [name]: TEXT } }));
      const empty = json({ type: 'object', properties: {}, additionalProperties: false });
      // The last one is too long to read, and says something
      const any = [{ description: 'Any value.' }, { type: 'object', description: 'Any JSON object.' }, { description: 'A lot. '.repeat(150) }].map((schema) => json(schema));
      const PLAIN_ERROR = { default: { description: 'x', content: {} } };
      const EMPTY_ERROR = { '400': { description: 'x', content: {} } };
      for (const target of [undefined, 'claude', 'openai', 'gemini', 'strict'] as const) {
        const at = (responses: object, options = {}) => lost(good({ responses }), { options: { target, ...options } });
        for (const either of [json({ oneOf: [a, b] }), json({ anyOf: [a, b] })]) {
          expect(await at({ '200': either, ...PLAIN_ERROR })).toEqual({});
          expect(await at({ '204': PLAIN, '400': either })).toEqual({});
          expect(await at({ '200': either, '400': either })).toEqual({});
          expect(await at({ '200': either, ...PLAIN_ERROR }, { maxSchemaDepth: 1 })).toEqual({ 'missing-response-schema': 5 });
        }
        // Some targets leave out what the schema of an answer says of itself
        for (const one of [empty, ...any]) {
          for (const error of [PLAIN_ERROR, EMPTY_ERROR, { '400': one }]) expect(await at({ '200': one, ...error })).toEqual({});
        }
      }
    });

    it('reads the description of a response as the tool shows it: where its schema has none', async () => {
      const at = (response: object, openapi = '3.1.0') =>
        scoreOf(documentOf({ '/orders': { post: good({ responses: { '200': response, '400': response } }) } }, { openapi })).then(({ tools }) => tools[0].issues.map(({ code }) => code));
      const missing = ['missing-response-schema', 'missing-error-schema'];
      const [any, order] = ['Any JSON value: what was stored.', 'What was stored.'];
      for (const schema of [{}, true, { type: 'object' }, { type: 'array', description: '' }, { type: 'object', description: 5 }]) {
        expect(await at({ ...json(schema), description: any })).toEqual([]);
        expect(await at({ ...json(schema), description: order })).toEqual(missing);
      }
      expect(await at({ content: json({}).content, summary: any }, '3.2.0')).toEqual([]);
      expect(await at({ ...json({ description: order }), description: any })).toEqual(missing);
      // Without a schema the tool shows nothing of the response
      for (const media of [{}, { schema: null }]) {
        expect(await at({ description: any, content: { 'application/json': media } })).toEqual(missing);
      }
    });

    describe('of a document that takes long to read', () => {
      const orders = { type: 'array', items: { type: 'object', properties: { id: TEXT } } };
      const $ref = '#/components/schemas/Any';
      const alike = (count: number, schema: object) => Array.from({ length: count }, () => schema);
      /** As many operations, each with as many responses with a schema of their own */
      const pathsWith = (method: string, operations: number, responses: number, schema: object) =>
        Object.fromEntries(
          Array.from({ length: operations }, (_, i) => {
            // From 206 on, as 204 and 205 say that nothing is returned
            const declared = Object.fromEntries(Array.from({ length: responses }, (_, j) => [206 + j, json({ ...schema, title: `${i} ${j}` })]));
            return [`/shops${i}/orders`, { [method]: goodRead({ operationId: `a${i}`, parameters: [], responses: declared }) }];
          }),
        );
      const codesOf = async (paths: object, schemas: object) => {
        const { tools } = await scoreOf(documentOf(paths, { components: { schemas } }), { includeAllResponses: false }, { secureDefaults: true });
        return tools.map(({ issues }) => issues.filter(({ category }) => category === 'outputs').map(({ code }) => code));
      };

      it.each([
        ['post', 'missing-response-schema', { allOf: [{ $ref }] }, {}],
        ['get', 'unpaginated-list', { type: 'object', allOf: [{ properties: { orders } }, { $ref }] }, {}],
        ['get', 'unpaginated-list', { type: 'object', properties: { orders, more: { $ref } } }, {}],
        ['get', 'unpaginated-list', { type: 'object', properties: { more: { type: 'array', items: { $ref } }, orders } }, {}],
      ])('gives the responses it does not read the benefit of the doubt: %s, %s', async (method, code, schema, alternative) => {
        const schemas = { Any: { anyOf: alike(1500, alternative) } };
        const others = {
          '/x': { post: good({ operationId: 'x', responses: { '200': PLAIN } }) },
          '/y': { post: good({ operationId: 'y', responses: { '200': json({ $ref: './y.yaml' }) } }) },
        };
        const few = await codesOf({ ...pathsWith(method, 2, 1, schema), ...others }, schemas);
        expect(few.slice(0, 2)).toEqual([expect.arrayContaining([code]), expect.arrayContaining([code])]);
        expect(few.slice(2)).toEqual([['missing-error-response', 'missing-response-schema'], ['invalid-output-schema', 'missing-error-response']]);

        const many = await codesOf({ ...pathsWith(method, 15, 20, schema), ...others }, schemas);
        expect(many[0]).toContain(code);
        expect(many.slice(-3)).toEqual([[], [], ['invalid-output-schema']]);
      });

      it('gives the inputs it does not read the same', async () => {
        const schemas = { Any: { anyOf: alike(5000, {}) } };
        const parameters = [{ name: 'more', in: 'query', description: 'What to keep.', schema: { $ref } }];
        const paths = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`/shops${i}`, { post: good({ operationId: `a${i}`, parameters }) }]));
        const { tools } = await scoreOf(documentOf(paths, { components: { schemas } }));
        const untyped = tools.map(({ issues }) => issues.some(({ code }) => code === 'untyped-inputs'));
        // One after the other, until 300 for each operation and 300,000 are read
        expect(untyped.lastIndexOf(true)).toBe(untyped.indexOf(false) - 1);
        expect(untyped.indexOf(false)).toBe(Math.floor((300 * (100 + 1000)) / 5003));
      });

      it('stops looking for the body in a part of it, and gives that part the same', async () => {
        const operation = (i: number) => good({ operationId: `a${i}`, parameters: [], requestBody: json({ type: 'object', properties: { item: TEXT, more: { $ref } } }) });
        const at = async (length: number) => {
          const paths = Object.fromEntries(Array.from({ length }, (_, i) => [`/shops${i}`, { post: operation(i) }]));
          const { tools } = await scoreOf(documentOf(paths, { components: { schemas: { Any: { description: 'What to keep.', anyOf: alike(4500, {}) } } } }));
          return tools.filter(({ issues }) => issues.some(({ code }) => code === 'untyped-inputs')).length;
        };
        expect(await at(3)).toBe(3);
        // The 4,500 are read in the tool, then in the document
        expect(await at(100)).toBe(Math.floor((300 * (100 + 1000)) / (2 * 4500)));
      });

      it.each(['first', 'last'])('stops within a schema too: a list that comes %s of many', async (place) => {
        const more = Object.fromEntries(alike(2000, { type: 'array', items: { $ref } }).map((schema, i) => [`more${i}`, schema]));
        const schemas = {
          Any: { anyOf: alike(5000, {}) },
          Page: { type: 'object', properties: place === 'first' ? { orders, ...more } : { ...more, orders } },
        };
        const started = Date.now();
        expect(await codesOf(pathsWith('get', 1, 90, { allOf: [{ $ref: '#/components/schemas/Page' }] }), schemas)).toEqual([[]]);
        // About 0.2 s, and minutes when nothing ends the reading
        expect(Date.now() - started).toBeLessThan(10_000);
      }, 300_000);
    });

    it('reads schemas that hold themselves', async () => {
      const document = documentOf(
        { '/orders': { get: good({ requestBody: undefined, responses: { '200': json({ $ref: '#/components/schemas/Loop' }), '400': ERROR } }) } },
        { components: { schemas: { Loop: { type: 'object', allOf: [{ $ref: '#/components/schemas/Loop' }], additionalProperties: { $ref: '#/components/schemas/Loop' } } } } },
      );
      const { tools } = await scoreOf(document);
      expect(tools[0].issues.map(({ code }) => code)).toContain('missing-response-schema');
    });

    describe('lists', () => {
      const list = { type: 'array', items: { type: 'object', properties: { id: TEXT } } };
      const reads = (schema: any, parameters: any[] = []) =>
        goodRead({ parameters, responses: { '200': json(schema), '400': ERROR } });
      const query = (name: string) => ({ name, in: 'query', description: 'x', schema: { type: 'string' } });
      const ABOUT = Object.fromEntries(
        (
          'first_url has_more is_last last_updated next_update prev_url previous_url shop_count shop_id total totalCount total_elements total_entries ' +
          'total_hits total_items total_pages total_records total_results total_rows total_size code infos kind _links response_metadata ' +
          'meta_data more object ok prev previous schemas self status success timestamp type uri url perPage offset'
        )
          .split(' ')
          .map((name) => [name, {}]),
      );

      it.each([
        ['the answer', list],
        ["'orders'", { type: 'object', properties: { total: { type: 'integer' }, orders: list } }],
        ["'orders'", { allOf: [{ type: 'object', properties: { total: { type: 'integer' } } }, { type: 'object', properties: { orders: list } }] }],
        ["'orders'", { type: 'object', properties: { top: { ...list, maxItems: 5 }, orders: list } }],
        // As JSON:API has a page
        ["'data'", { type: 'object', properties: { included: list, data: list, links: { type: 'object', properties: { next: TEXT } } } }],
        // What tells about the list or the call makes no thing of a page
        ["'found'", { type: 'object', properties: { found: list, ...ABOUT } }],
        // Nor does what else belongs to it, when the path names the list
        ["'orders'", { type: 'object', properties: { shop: TEXT, currency: TEXT, orders: list } }],
        ["'open-order'", { type: 'object', properties: { shop: TEXT, 'open-order': list } }],
      ])('finds that %s has no limit', async (name, schema) => {
        const tool = await toolScore(reads(schema), { method: 'get' });
        expect(tool.issues).toEqual([
          expect.objectContaining({
            code: 'unpaginated-list',
            points: 5,
            message: `Nothing limits how many items ${name} holds, and no input pages through them.`,
          }),
        ]);
      });

      it('looks for the list at the end of a long path', async () => {
        const schema = { type: 'object', properties: { shop: TEXT, orders: list } };
        const at = (path: string) => lost(reads(schema), { method: 'get', path });
        const long = '/customers-of-the-shop'.repeat(20);
        expect(await at(`${long}/orders`)).toEqual({ 'unpaginated-list': 5 });
        expect(await at(`${long}/profile`)).toEqual({});
      });

      it.each([
        ['a list that has a limit', { ...list, maxItems: 5 }],
        ['a list with a fixed length', { type: 'array', prefixItems: [TEXT, TEXT], items: false }],
        ['a list that has a limit in an object', { type: 'object', properties: { orders: { ...list, maxItems: 5 } } }],
        ['a list of texts in an object', { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } } }],
        ['one thing', { type: 'object', properties: { name: TEXT } }],
        ['one thing with a list inside', { type: 'object', properties: { id: TEXT, lines: list } }],
        ['one thing without an id', { type: 'object', properties: { plan: TEXT, has_trial: {}, invoices: list } }],
        ['one thing that only has a total', { type: 'object', properties: { items: list, total_price: {} } }],
        ['a report of several lists', { type: 'object', properties: { added: list, removed: list } }],
        ['one thing next to what went wrong', { type: 'object', properties: { result: { type: 'object' }, errors: list, messages: list } }],
        ['a list of objects that name nothing', { type: 'object', properties: { jobs: { type: 'array', items: { type: 'object' } } } }],
        ['a report with a list of objects that name nothing', { type: 'object', properties: { includes: list, jobs: { type: 'array', items: { type: 'object' } } } }],
        ['a list with a limit in a part of its schema', { type: 'array', items: list.items, allOf: [{ maxItems: 5 }] }],
        // As one API has it in every answer, also where it returns one thing
        ['anything the call can return', { type: 'object', properties: { result: { anyOf: [{ type: 'object' }, { type: 'array', items: { type: 'object' } }, { type: 'string' }] } } }],
      ])('takes %s', async (_, schema) => {
        expect(await lost(reads(schema), { method: 'get' })).toEqual({});
      });

      it.each([
        ...['limit', 'per_page', 'pageToken', 'maxResults', '$top', 'starting_after', 'page[size]', 'PageNumber', 'pagesize'],
        ...['nextToken', 'continuationToken', 'max-keys', 'startIndex', 'start_cursor', 'offset', 'since', 'items_per_page'],
        ...['next_record_id', 'next', 'group_next_token', 'maxPageSize', 'pagination[page]', 'pagination[pageSize]', 'paging'],
        ...['page[after]', 'page[before]', 'pageBefore', 'take', 'range', 'n', 'length', 'continue', 'last_id', 'olderThan', 'top_k'],
        ...['MaxResultCount', 'SkipCount', 'maxpagesize', 'sysparm_limit', 'number_of_records', 'nextLink', 'page_info', 'key-marker'],
        // In an object, whatever its name
        ...['filter[limit]', 'searchCriteria[pageSize]', 'options.limit', 'pageable.sort'],
        // In other languages
        ...['pagina', 'numeroPagina', 'itens_por_pagina', 'paginagrootte', 'seite', 'Seitengroesse', 'nb_par_page', 'limite'],
      ])(
        'knows %s as an input that pages',
        async (name) => {
          expect(await lost(reads(list, [query(name)]), { method: 'get' })).toEqual({});
        },
      );

      it('knows how paging is named in an object', async () => {
        const names =
          'after before continue continuation count first last length marker max n next num range rows since size skip start take top top_k top_n ' +
          'page cur_page current_page max_page next_page start_page starting_page page_count page_current page_cursor page_index page_info page_key ' +
          'page_length page_limit page_no page_num page_number page_offset page_size page_start page_token pagesize pagecursor pagelimit ' +
          'pageoffset pageable paginate pagination ' +
          'paging pagination_mode paginationtoken paginationkey per_page items_per_page perpage cursor before_cursor cursor_mark key_marker offset page_offset record_offset ' +
          'result_offset row_offset start_offset sysparm_offset offset_token limit item_limit items_limit max_limit page_limit page_size_limit ' +
          'query_limit record_limit records_limit result_limit results_limit row_limit rows_limit sysparm_limit starting_after ending_before ' +
          'search_after newer_than older_than start_at start_from start_index startindex start_key start_position start_row after_id before_id ' +
          'first_id last_id last_seen_id max_id min_id since_id until_id continuation_token continuation_key pagination_token resume_token ' +
          'scroll_id skip_token sync_token next_cursor nextcursor next_id next_key next_link next_token next_url next_uri next_record_id group_next_token batch_size ' +
          'chunk_size fetch_size max_count max_entries max_items max_keys max_num max_records max_results max_rows max_size max_results_count ' +
          'nb_items num_results number_of_records record_count records_count result_count results_count skip_count';
        const of = (name: string) => ({ ...query('filter'), schema: { type: 'object', properties: { [name]: TEXT } } });
        const paths = Object.fromEntries(names.split(' ').map((name) => [`/${name}`, { get: { ...reads(list, [of(name)]), operationId: name, summary: `Lists by ${name}, newest first.` } }]));
        const { tools } = await scoreOf(documentOf(paths));
        expect(tools.filter(({ issues }) => issues.some(({ code }) => code === 'unpaginated-list')).map(({ path }) => path)).toEqual([]);
      });

      it('knows them in a header, and as a property of an object', async () => {
        const at = (parameter: object) => lost(reads(list, [{ ...query('x'), ...parameter }]), { method: 'get' });
        for (const name of ['X-Page', 'X-Page-Size', 'X-Limit', 'X-Per-Page', 'Range']) expect(await at({ name, in: 'header' })).toEqual({});
        expect(await at({ name: 'X-Shop', in: 'header' })).toEqual({ 'unpaginated-list': 5 });

        const filter = (properties: object) => at({ name: 'filter', schema: { type: 'object', properties: { shop: TEXT, ...properties } } });
        expect(await filter({ limit: { type: 'integer' } })).toEqual({});
        expect(await filter({ from: TEXT, to: TEXT })).toEqual({});
        expect(await filter({ from: TEXT })).toEqual({ 'unpaginated-list': 5 });
      });

      it.each([
        ...['account_id', 'country', 'topic', 'homepage', 'discount', 'page_id', 'token', 'token_type', 'maxPrice'],
        ...['start_date', 'last_name', 'created_after', 'timezone_offset', 'show_files_hidden_by_limit', 'filter[shop]', 'max_price', '[]'],
        ...['pagina_id', 'limite_credito', 'homepagina'],
      ])('does not take %s for one', async (name) => {
        expect(await lost(reads(list, [query(name)]), { method: 'get' })).toEqual({ 'unpaginated-list': 5 });
      });

      it('finds a list that can be null, and one that parts of the answer describe', async () => {
        const at = async (schema: object, options: GenerateOptions = {}) => {
          const { tools } = await scoreOf(documentOf({ '/orders': { get: reads(schema) } }, { openapi: '3.1.0' }), options);
          return tools[0].issues.map(({ code }) => code);
        };
        expect(await at({ ...list, type: ['array', 'null'] })).toEqual(['unpaginated-list']);
        expect(await at({ type: 'object', properties: { orders: { ...list, type: ['null', 'array'] } } })).toEqual(['unpaginated-list']);
        const parts = [{ properties: { orders: list } }, { properties: { orders: { description: 'Newest first.' } } }];
        expect(await at({ type: 'object', allOf: parts })).toEqual(['unpaginated-list']);
        expect(await at({ type: 'object', allOf: [...parts].reverse() })).toEqual(['unpaginated-list']);
      });

      it('looks past what an answer says about the call', async () => {
        const envelope = { type: 'object', properties: { errors: list, included: list, messages: list, result: list } };
        const { issues } = await toolScore(reads(envelope), { method: 'get' });
        expect(issues.map(({ code, message }) => [code, message.split(',')[0]])).toEqual([
          ['unpaginated-list', "Nothing limits how many items 'result' holds"],
        ]);
        for (const name of ['errors', 'included', 'links', 'messages', 'meta', 'warnings']) {
          expect([name, await lost(reads({ type: 'object', properties: { ok: TEXT, [name]: list } }), { method: 'get' })]).toEqual([name, {}]);
        }
      });

      it('takes a period and the ids to return for a limit', async () => {
        const inputs = (...names: string[]) =>
          names.map((name) => ({
            name: name.replace(/[!*]/g, ''),
            in: 'query',
            required: name.endsWith('!'),
            description: 'What to return.',
            schema: name.includes('*') ? { type: 'array', items: { type: 'string' } } : { type: 'string' },
          }));
        const at = (...names: string[]) => lost(reads(list, inputs(...names)), { method: 'get' });

        const periods = [
          ...[['from', 'to'], ['start_time', 'end_time'], ['date_from', 'date_to'], ['createdAfter', 'createdBefore'], ['min_timestamp', 'max_timestamp']],
          ...[['timeMin', 'timeMax'], ['created[gte]', 'created[lte]'], ['startdate', 'enddate'], ['dateFrom', 'dateTo'], ['oldest', 'latest']],
          ...[['starts_after', 'starts_before'], ['call_start_after_unix', 'call_start_before_unix'], ['begin', 'end'], ['made_gt', 'made_lt']],
          ...[['made_since', 'made_until'], ['date_min', 'date_max'], ['min_date', 'max_date'], ['time_begin', 'time_end'], ['begin_date', 'end_date']],
          ...[['from_date', 'duration'], ['startTime', 'durationMinutes']],
        ];
        const things = ['code', 'id', 'ids', 'key', 'names', 'slugs', 'symbols', 'status_name', 'uuids'].map((name) => [`${name}*!`]);
        const calendar = [
          ...['date', 'dates', 'day', 'days', 'hours', 'month', 'order_month', 'quarter', 'week', 'year', 'period', 'periods'],
          ...['date_range', 'timeframe', 'timespan', 'time_window'],
        ].map((name) => [`${name}!`]);
        for (const names of [...periods, ...things, ...calendar, ['ids!'], ['orderIds!'], ['id[]', 'ids[]!']]) expect([names, await at(...names)]).toEqual([names, {}]);
        const halves = [['from'], ['to', 'end_time'], ['date_from'], ['starts_before'], ['call_start_before_unix'], ['total', 'fromage'], ['start_date!'], ['as_of_date!'], ['duration!']];
        for (const names of [...halves, ['min_price', 'max_price'], ['ids'], ['id!'], ['symbols*'], ['tags*!'], ['statuses*!'], ['code_types*!'], ['month'], ['today!'], ['date_format!']]) {
          expect(await at(...names)).toEqual({ 'unpaginated-list': 5 });
        }
      });

      it('finds a period in the path and ids in a header, but takes the date of a request for no period', async () => {
        const at = (path: string, ...more: object[]) => {
          const own = Array.from(path.matchAll(/\{(\w+)\}/g), ([, name]) => ({ ...query(name), in: 'path', required: true }));
          return lost(reads(list, [...own, ...more]), { method: 'get', path });
        };
        for (const path of ['/calendar/{year}/{month}/events', '/days/{date}/events', '/from/{start_date}/to/{end_date}/events']) {
          expect([path, await at(path)]).toEqual([path, {}]);
        }
        for (const path of ['/from/{start_date}/events', '/shops/{ids}/events', '/shops/{shop}/events']) {
          expect([path, await at(path)]).toEqual([path, { 'unpaginated-list': 5 }]);
        }
        for (const where of ['header', 'cookie']) {
          expect(await at('/events', { ...query('X-Shop-Date'), in: where, required: true })).toEqual({ 'unpaginated-list': 5 });
          expect(await at('/events', { ...query('X-Shop-Ids'), in: where, required: true })).toEqual({});
        }
      });

      it('finds a limit in the properties of a whole query and of a whole body', async () => {
        const at = async (method: string, page: object) => {
          const filter = { type: 'object', properties: { ...page, shop: TEXT } };
          const [operation, content] = [reads(list), { 'application/x-www-form-urlencoded': { schema: filter } }];
          const asked = method === 'get'
            ? { parameters: [{ name: 'q', in: 'querystring', description: 'What to return.', content }] }
            : { requestBody: json({ anyOf: [filter, { ...filter, required: ['shop'] }], example: {} }) };
          const { tools } = await scoreOf(documentOf({ '/orders': { [method]: { ...operation, ...asked } } }, { openapi: '3.2.0' }));
          return tools[0].issues.map(({ code, message }) => `${code}: ${message}`);
        };
        const endless = 'unpaginated-list: Nothing limits how many items the answer holds, and no input pages through them.';
        const content = { 'application/x-www-form-urlencoded': { schema: { type: 'object', required: ['ids'], properties: { ids: TEXT } } } };
        for (const [required, codes] of [[true, []], [false, ['unpaginated-list']]] as const) {
          const byIds = reads(list, [{ name: 'q', in: 'querystring', required, description: 'What to return.', content }]);
          const { tools } = await scoreOf(documentOf({ '/orders': { get: byIds } }, { openapi: '3.2.0' }));
          expect(tools[0].issues.map(({ code }) => code)).toEqual(codes);
        }

        for (const method of ['get', 'query']) {
          expect(await at(method, { limit: TEXT })).toEqual([]);
          expect(await at(method, {})).toEqual([endless]);
        }
        // Each property is an input of its own
        expect(await at('get', { limit: { type: 'integer' } })).toEqual([
          'undescribed-inputs: 1 of 2 input(s) have no description, or one that only repeats the name: q.limit.',
        ]);
      });

      it('takes ids for a limit only where every call has to give them', async () => {
        const ids = { type: 'array', description: 'What to return.', items: { type: 'string' } };
        const by = (name: string, ...required: string[]) => ({ type: 'object', properties: { ids, [name]: TEXT }, required });
        const isLimited = async (schema: object, required = true) => {
          const operation = { ...reads(list), requestBody: { ...json(schema, { example: {} }), required } };
          const { tools } = await scoreOf(documentOf({ '/orders': { query: operation } }, { openapi: '3.2.0' }));
          return !tools[0].issues.some(({ code }) => code === 'unpaginated-list');
        };
        const [asks, leaves] = [by('shop', 'ids', 'shop'), by('shop')];
        const limited = [
          asks,
          { anyOf: [asks, by('customer', 'ids')] },
          { oneOf: [by('shop', 'ids'), { allOf: [leaves, { required: ['ids'] }] }, by('customer', 'customer', 'ids')] },
          { required: ['ids'], anyOf: [leaves, by('customer')] },
          { minProperties: 1, allOf: [leaves, { anyOf: [by('customer', 'ids')] }] },
        ];
        for (const schema of limited) {
          expect([schema, await isLimited(schema)]).toEqual([schema, true]);
          // Who sends no body names nothing
          expect([schema, await isLimited(schema, false)]).toEqual([schema, false]);
        }
        const endless = [
          leaves,
          { anyOf: [asks, by('customer', 'customer')] },
          { oneOf: [leaves, asks] },
          { minProperties: 1, allOf: [leaves, { anyOf: [by('customer', 'ids'), by('country')] }] },
        ];
        for (const schema of endless) expect([schema, await isLimited(schema)]).toEqual([schema, false]);
      });

      it('goes by the path: a list below one thing is one, the lists inside one thing are not', async () => {
        // In a query, `page` would page through the notes
        const page = { name: 'page', in: 'path', required: true, description: 'x', schema: { type: 'string' } };
        const inside = { type: 'object', properties: { notes: list } };
        expect(await lost(reads(list, [page]), { method: 'get', path: '/pages/{page}/notes' })).toEqual({ 'unpaginated-list': 5 });
        expect(await lost(reads(inside, [page]), { method: 'get', path: '/pages/{page}/' })).toEqual({});
        expect(await lost(reads(list), { method: 'get', path: '/' })).toEqual({ 'unpaginated-list': 5 });
      });

      it('leaves writes alone', async () => {
        expect(await lost(reads(list), { method: 'post' })).toEqual({});
      });

      it('leaves a redirect alone, which lists where else to go', async () => {
        const responses = { '300': json(list), '400': ERROR };
        expect(await lost(goodRead({ parameters: [], responses }), { method: 'get' })).toEqual({});
      });

      it('takes a credential of the document for no paging', async () => {
        const document = documentOf(
          { '/orders': { get: { ...reads(list), security: [{ key: [] }] } } },
          { components: { securitySchemes: { key: { type: 'apiKey', in: 'query', name: 'key' } } } },
        );
        const { tools } = await scoreOf(document, { includeSecurityInInput: true });
        expect(tools[0].issues.map(({ code }) => code)).toEqual(['unpaginated-list']);
      });
    });
  });

  describe('size', () => {
    const wide = (count: number) => {
      const properties = Object.fromEntries(Array.from({ length: count }, (_, i) => [`property_${i}`, TEXT]));
      return json({ type: 'object', properties });
    };

    /** An operation whose tool takes exactly `tokens`, padded in its summary */
    const sized = async (tokens: number) => {
      const summary = 'Create an order for a customer. ';
      const { tokens: least } = await toolScore(good({ summary }));
      return good({ summary: summary.padEnd(summary.length + 4 * (tokens - least), 'x') });
    };

    it.each([[1000, 0], [1001, 1], [2000, 4], [4000, 7], [7000, 10], [8000, 10], [50000, 10]])(
      'charges a tool of %d tokens %d points',
      async (tokens, points) => {
        const tool = await toolScore(await sized(tokens));
        expect(tool.tokens).toBe(tokens);
        expect(tool.issues.map(({ code, points: lose }) => [code, lose])).toEqual(points === 0 ? [] : [['heavy-tool', points]]);
      },
    );

    it('names the largest part of a heavy tool', async () => {
      const messageOf = async (operation: any) => (await toolScore(operation)).issues.find(({ code }) => code === 'heavy-tool')!.message;
      expect(await messageOf(await sized(1500))).toMatch(
        /^The tool takes about 1500 tokens of each conversation it is in; up to 1000 cost nothing\. The largest part is the description, with about 1\d{3}\.$/,
      );
      const lines = { ...wide(100).content['application/json'].schema, description: 'The lines.', example: {} };
      expect(await messageOf(good({ requestBody: json({ type: 'object', properties: { item: TEXT, lines } }) }))).toContain("is input 'lines', with");
      const either = { oneOf: [{ type: 'object', properties: { lines } }, { type: 'object', properties: { item: TEXT } }] };
      expect(await messageOf(good({ requestBody: json(either) }))).toContain("is input 'body.lines', with");
    });

    it('charges a heavy output schema, which maxProperties and maxSchemaDepth make lighter', async () => {
      const heavy = (count: number) =>
        good({ responses: { '200': json({ type: 'array', items: wide(count).content['application/json'].schema }), '400': ERROR } });
      const tool = await toolScore(heavy(800));
      expect(tool.issues).toEqual([
        expect.objectContaining({
          code: 'heavy-output-schema',
          points: 2,
          message: `The output schema takes about ${tool.outputSchemaTokens} tokens of every list of tools that carries it; up to 10000 cost nothing.`,
        }),
      ]);
      expect(await lost(heavy(8000), { options: { maxSchemaNodes: 100000 } })).toEqual({ 'heavy-output-schema': 5 });
      expect(await lost(heavy(800), { options: { maxProperties: 10 } })).toEqual({});
      // Cut too far, it says nothing any more
      expect(await lost(heavy(800), { options: { maxSchemaDepth: 1 } })).toMatchObject({ 'missing-response-schema': 5 });
    });
  });

  describe('the report', () => {
    it('grades from A to F, and never takes more than a category has', async () => {
      const spoil = [
        {},
        { summary: undefined },
        { operationId: undefined },
        { responses: { '200': OK } },
        { responses: {} },
        { requestBody: json({ type: 'object' }), parameters: [{ name: 'a', in: 'query', schema: {} }] },
      ];
      const graded: Array<[number, string]> = [];
      let operation = good();
      for (const changes of spoil) {
        operation = { ...operation, ...changes };
        const { tools } = await scoreOf(documentOf({ '/orders': { post: operation } }), {}, { validate: false });
        graded.push([tools[0].score, tools[0].grade]);
      }
      expect(graded).toEqual([[100, 'A'], [80, 'B'], [70, 'C'], [60, 'D'], [45, 'F'], [15, 'F']]);
    });

    it.each([
      [90, 'A', 'B', { responses: { '200': OK } }],
      [80, 'B', 'C', { summary: undefined }],
      [70, 'C', 'D', { summary: undefined, responses: { '200': OK } }],
      [60, 'D', 'F', { summary: undefined, operationId: undefined, responses: { '200': OK } }],
    ])('grades %d with %s, and one point less with %s', async (score, grade, below, changes) => {
      // Past 1,000 tokens, which costs the first point
      const heavy = [{ name: 'shop', in: 'query', description: 'The shop. '.padEnd(4000, 'x'), schema: { type: 'string' } }];
      expect(await toolScore(good(changes))).toMatchObject({ score, grade });
      expect(await toolScore(good({ ...changes, parameters: heavy }))).toMatchObject({ score: score - 1, grade: below });
    });

    it('ranks fixes by what they gain, and the gain is what fixing them everywhere gives', async () => {
      const paths = {
        '/a': { post: good({ operationId: 'a', summary: 'Create the first thing of all.' }) },
        '/b': { post: good({ operationId: 'b', summary: undefined, responses: { '200': OK } }) },
        '/c': { post: good({ operationId: 'c', summary: 'Create the third thing of all.', responses: { '200': OK } }) },
      };
      const report = await scoreOf(documentOf(paths));

      expect(report.score).toBe(87);
      expect(report.categories).toEqual({ discovery: 78, inputs: 100, outputs: 73, size: 100 });
      expect(report.fixes).toEqual([
        { code: 'missing-description', tools: 1, gain: 6.7, hint: expect.any(String) },
        { code: 'missing-error-response', tools: 2, gain: 6.7, hint: expect.any(String) },
      ]);

      paths['/b'].post.responses = paths['/a'].post.responses;
      paths['/c'].post.responses = paths['/a'].post.responses;
      expect((await scoreOf(documentOf(paths))).score).toBe(93);
    });

    it('sorts fixes that gain the same by their code', async () => {
      const { fixes } = await scoreOf(documentOf({ '/a': { post: good({ operationId: undefined, responses: { '200': OK } }) } }));
      expect(fixes.map(({ code, gain }) => [code, gain])).toEqual([['missing-error-response', 10], ['missing-operation-id', 10]]);
    });

    it('leaves out the title of a tool that has none, and counts no output schema where there is none', async () => {
      const image = { description: 'x', content: { 'image/png': {} } };
      const tool = await toolScore(good({ summary: undefined, description: 'Draw an order of the shop.', responses: { '200': image, '400': image } }));
      expect(tool).toMatchObject({ score: 100, outputSchemaTokens: 0 });
      expect(tool).not.toHaveProperty('title');
    });

    it('gains less than the points of an issue where a category has none left', async () => {
      const key = { name: 'X-API-Key', in: 'header', schema: { type: 'string' } };
      const [open, closed] = [{ name: 'a', in: 'query', schema: {} }, { name: 'a', in: 'query', schema: { type: 'string' } }];
      const at = async (parameters: object[], requestBody?: object) => scoreOf(documentOf({ '/orders': { post: good({ parameters, requestBody }) } }));

      // 20 + 15 + 12 + 10 points of 30: without the body, the other three still cost more than there are
      const before = await at([open, key], json({ type: 'object' }));
      expect(before.tools[0].issues.map(({ points }) => points)).toEqual([20, 15, 12, 10]);
      expect(before.score).toBe(70);
      expect(before.fixes.every(({ gain }) => gain === 0)).toBe(true);

      const after = await at([open, key]);
      expect(after.score).toBe(70);
      expect(after.fixes.map(({ code, gain }) => [code, gain])).toEqual([['untyped-inputs', 8], ['undescribed-inputs', 5], ['credential-input', 3]]);
      expect((await at([closed, key])).score).toBe(78);
    });

    it('lists the operations generateTools() selects, in its order, with its names', async () => {
      const document = documentOf({
        '/b': { post: good({ operationId: 'b' }), get: good({ operationId: 'read', requestBody: undefined }) },
        '/a': { post: good({ operationId: 'a', deprecated: true }) },
      });
      const generator = await OpenAPIToolGenerator.fromJSON(document);
      for (const options of [{}, { includeDeprecated: true }, { includeMethods: ['get' as const] }]) {
        const names = (await generator.generateTools(options)).map(({ name }) => name);
        const report = await generator.score(options);
        expect(report.tools.map(({ name }) => name)).toEqual(names);
        expect(report.toolCount).toBe(names.length);
      }
    });

    it('reads the responses the tool is made from, whatever a naming callback does to them', async () => {
      const responses = { '200': OK, '400': ERROR };
      const silent = good({ operationId: 'b', summary: 'Cancel an order of a customer.', responses: undefined });
      const paths = { '/a': { post: good({ operationId: 'a', responses }) }, '/b': { post: silent } };
      const toolNameGenerator = (_path: string, _method: string, operationId?: string, operation?: any): string => {
        if (operation.responses) delete operation.responses['200'];
        return `shop_${operationId}`;
      };
      const options = { namingStrategy: { conflictResolver: (name: string) => name, toolNameGenerator } };
      const { tools } = await scoreOf(documentOf(paths), options, { validate: false });
      expect(tools.map(({ name, issues }) => [name, issues.map(({ code }) => code)])).toEqual([
        ['shop_a', []],
        ['shop_b', ['missing-success-response', 'missing-error-response']],
      ]);
    });

    it('gives an operation that makes no tool a score of 0 and the reason', async () => {
      const document = documentOf(
        { '/a': { post: good() }, '/b': { post: good({ operationId: 'b', security: [{ nothing: [] }] }) } },
        { components: { securitySchemes: {} } },
      );
      const report = await scoreOf(document);

      expect(report).toMatchObject({ score: 50, toolCount: 1, categories: { discovery: 50, inputs: 50, outputs: 50, size: 50 } });
      expect(report.tools[1]).toEqual({
        method: 'post',
        path: '/b',
        pointer: '/paths/~1b/post',
        score: 0,
        grade: 'F',
        categories: { discovery: 0, inputs: 0, outputs: 0, size: 0 },
        tokens: 0,
        outputSchemaTokens: 0,
        issues: [{ code: 'no-tool', severity: 'error', points: 100, message: expect.stringContaining('POST /b: none of its Security Requirements can be satisfied'), hint: expect.any(String) }],
      });
      expect(report.fixes).toEqual([{ code: 'no-tool', tools: 1, gain: 50, hint: expect.any(String) }]);
    });

    it('counts a path that was not read as one operation without a tool', async () => {
      const paths = { '/a': { post: good() }, '/b': { $ref: 'https://shop.example/b.yaml' }, '/c': { $ref: './c.yaml' } };
      const report = await scoreOf(documentOf(paths), {}, { secureDefaults: true });

      expect(report).toMatchObject({ score: 33, grade: 'F', toolCount: 1, issues: [], fixes: [{ code: 'no-tool', tools: 2, gain: 66.7 }] });
      expect(report.tools.map(({ method, path, score }) => [method, path, score])).toEqual([['post', '/a', 100], [undefined, '/b', 0], [undefined, '/c', 0]]);
      expect(report.tools[1]).toMatchObject({
        pointer: '/paths/~1b',
        issues: [{ code: 'no-tool', message: 'Path "/b" is a reference that was not resolved; its operations make no tools' }],
      });
      expect(report.tools[1]).not.toHaveProperty('method');

      // Unless the options leave the path out
      const at = async (options: GenerateOptions) => (await scoreOf(documentOf(paths), options, { secureDefaults: true })).tools.map(({ path }) => path);
      expect(await at({ includePaths: ['/a', '/b'] })).toEqual(['/a', '/b']);
      expect(await at({ excludePaths: ['/b', '/c'] })).toEqual(['/a']);

      // Nor does it say that there is no operation when none was read
      const { score, issues, tools } = await scoreOf(documentOf({ '/b': paths['/b'] }), {}, { secureDefaults: true });
      expect([score, issues, tools.length]).toEqual([0, [], 1]);
    });

    it.each([true, false])('scores a document that validation refuses, with at most 50 (validate: %s)', async (validate) => {
      const document = documentOf({ '/orders': { post: good() } }, { info: { title: 'No version' } });
      const generator = await OpenAPIToolGenerator.fromJSON(document, { validate });
      if (validate) await expect(generator.generateTools()).rejects.toThrow('Invalid OpenAPI document');

      const report = await generator.score();
      expect(report).toMatchObject({ score: 50, grade: 'F', valid: false, categories: { discovery: 100, inputs: 100 } });
      expect(report.issues).toEqual([
        {
          code: 'invalid-document',
          severity: 'error',
          points: 50,
          message: expect.stringMatching(/^The document has 1 validation error\(s\), .* The first: .* \(at \/info\/version\)$/),
          hint: expect.stringContaining('validate()'),
        },
      ]);
    });

    it('says so when the document has more errors than validation lists', async () => {
      const parameters = Array.from({ length: 1100 }, () => ({}));
      const { issues } = await scoreOf(documentOf({ '/orders': { post: good({ parameters }) } }));
      expect(issues[0].message).toMatch(/^The document has more than 1000 validation error\(s\), /);
    });

    it('names the place of an error behind a $ref, as validate() does', async () => {
      const Id = { name: 'id', in: 'path', description: 'The order.', schema: { type: 'string' } };
      const operation = goodRead({ parameters: [{ $ref: '#/components/parameters/Id' }] });
      const document = documentOf({ '/orders/{id}': { get: operation } }, { components: { parameters: { Id } } });
      const generator = await OpenAPIToolGenerator.fromJSON(document);
      const place = '/paths//orders/{id}/get/parameters/0/required';
      expect(await generator.validate()).toMatchObject({ valid: false, errors: [{ path: place }] });

      const { valid, issues } = await generator.score();
      expect([valid, issues[0].message]).toEqual([false, expect.stringContaining(`The first: Path parameter 'id' must be required (at ${place})`)]);
      await expect(generator.generateTools()).rejects.toMatchObject({ context: { errors: [{ path: place }] } });
    });

    it('puts the errors that limit the score before every other fix', async () => {
      const broken = { name: 'limit', in: 'query', description: 'How many.', schema: { $ref: './limit.yaml' } };
      const paths = { '/a': { post: good({ summary: undefined, parameters: [broken] }) }, '/b': { post: good({ operationId: 'b', summary: undefined }) } };
      const report = await scoreOf(documentOf(paths, { info: { title: 'No version' } }), {}, { secureDefaults: true });
      expect(report.fixes.map(({ code, tools, gain }) => [code, tools, gain])).toEqual([
        // The two tools earn 50 and 80
        ['invalid-document', 2, 15],
        ['invalid-tool-schemas', 1, 15],
        ['missing-description', 2, 20],
        ['invalid-input-schema', 1, 15],
      ]);
    });

    it('does not lift a document that earns less than 50', async () => {
      const poor = { responses: {}, requestBody: json({ type: 'object' }) };
      const report = await scoreOf(documentOf({ '/orders': { post: poor } }, { info: { title: 'No version' } }));
      expect(report.score).toBe(25);
      expect(report.issues[0]).toMatchObject({ code: 'invalid-document', points: 0 });
    });

    it('says when no operation is left', async () => {
      for (const document of [documentOf({}), documentOf({ '/a': { post: good({ deprecated: true }) } })]) {
        const report = await scoreOf(document, {}, { validate: false });
        expect(report).toMatchObject({ score: 0, grade: 'F', toolCount: 0, tokens: 0, tools: [] });
        expect(report.issues.at(-1)).toMatchObject({ code: 'no-operations', points: 100 });
        expect(report.fixes.at(-1)).toEqual({ code: 'no-operations', tools: 0, gain: 100, hint: expect.any(String) });
      }
    });

    it('warns about a set of tools too large to load at once, at no cost', async () => {
      const paths = (count: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`/p${i}`, { post: good({ operationId: `p${i}`, summary: `Create an order of the kind ${i}.` }) }]),
        );
      expect((await scoreOf(documentOf(paths(40)))).issues).toEqual([]);
      const report = await scoreOf(documentOf(paths(41)));
      expect(report.score).toBe(100);
      expect(report.issues).toEqual([expect.objectContaining({ code: 'large-tool-set', points: 0, message: expect.stringContaining('41 tool(s)') })]);

      // Few tools can be too many tokens
      const heavy = Object.fromEntries(
        ['a', 'b', 'c'].map((name) => [`/${name}`, { post: good({ operationId: name, summary: `Create ${name} for a customer. `.padEnd(14000, name) }) }]),
      );
      const { issues, toolCount, tokens } = await scoreOf(documentOf(heavy));
      expect(issues).toEqual([expect.objectContaining({ code: 'large-tool-set', message: expect.stringContaining(`3 tool(s) take about ${tokens} tokens`) })]);
      expect([toolCount, tokens > 10000]).toEqual([3, true]);
    });

    it('records the diagnostics generation records, with validation on and off', async () => {
      // Without `servers` there is something only validation notes
      const document = documentOf({ '/orders': { post: good(), query: good({ operationId: 'search' }) } }, { servers: undefined });
      for (const validate of [true, false]) {
        const [scored, generated] = await Promise.all([1, 2].map(() => OpenAPIToolGenerator.fromJSON(document, { validate })));
        await scored.score();
        await generated.generateTools();
        expect(scored.getDiagnostics()).toEqual(generated.getDiagnostics());
        expect(scored.getDiagnostics().map(({ code }) => code).includes('NO_SERVERS')).toBe(validate);
        expect(scored.getDiagnostics()).not.toEqual([]);
      }
    });

    it('throws what lint() throws for a document that cannot be read', async () => {
      const document = documentOf({ '/orders': { post: good({ requestBody: { $ref: 'https://shop.example/body.yaml' } }) } });
      const load = () => OpenAPIToolGenerator.fromJSON(document, { refResolution: { allowedHosts: ['other.example'] } });
      const error = await (await load()).lint().catch((reason: unknown) => reason);
      expect(error).toMatchObject({ name: 'ParseError', context: { rule: 'host-not-allowed' } });
      await expect((await load()).score()).rejects.toEqual(error);
    });

    it('throws when its tools pass maxTotalSchemaNodes, as generateTools() does', async () => {
      const document = documentOf({ '/orders': { post: good() } });
      await expect(scoreOf(document, { maxTotalSchemaNodes: 1 })).rejects.toMatchObject({ name: 'SchemaError', context: { maxTotalSchemaNodes: 1 } });
    });

    it('escapes the text of the document in every message', async () => {
      const red = '\u001b[31m';
      const query = (name: string, schema: object = {}, description?: string) => ({ name, in: 'query', description, schema });
      const list = { type: 'array', items: { type: 'object', properties: { id: TEXT } } };
      const paths = {
        '/a': { get: goodRead({ operationId: 'a', summary: `Cancel the ${red} order.`, parameters: [query(`a${red}`), query(`b${red}`, TEXT, 'x'.repeat(5000))] }) },
        '/b': { get: goodRead({ operationId: 'b', summary: `The ${red}`, responses: { '200': json({ type: 'object', properties: { [`c${red}`]: list } }) } }) },
        [`/${red}`]: { $ref: './c.yaml' },
        '/d': { post: good({ operationId: `d${red}`, requestBody: json({ type: 'object', properties: { [`d${red}`]: { $ref: `./${red}.yaml` } } }), parameters: [{ ...query(`${red}_api_key`), in: 'cookie' }] }) },
      };
      const report = await scoreOf(documentOf(paths, { info: { title: 'x' }, [red]: 1 }), {}, { secureDefaults: true, validate: false });
      const issues = [report, ...report.tools].flatMap((one) => one.issues);
      const escaped = issues.filter(({ message }) => message.includes('\\u001b[31m')).map(({ code }) => code);
      expect([...new Set(escaped)].sort()).toEqual([
        ...['credential-input', 'heavy-tool', 'invalid-input-schema', 'no-tool', 'undescribed-inputs'],
        ...['unpaginated-list', 'unsafe-get', 'untyped-inputs', 'vague-description'],
      ]);
      const printed = [...issues.flatMap(({ message, hint }) => [message, hint]), ...report.tools.flatMap(({ name, pointer }) => [name, pointer])];
      expect(printed.filter((text) => text?.includes('\u001b'))).toEqual([]);
    });

    it('reads a field that holds something else than it should', async () => {
      // Nothing makes a text of this object: `String()` throws
      const description = { toString: 1, valueOf: 1 };
      const parameters = [{ name: 'token', in: 'query', schema: { type: 'string', description } }];
      expect(await lost(good({ parameters, requestBody: undefined }))).toEqual({ 'undescribed-inputs': 12 });

      // Not a body with the properties `0`, `1` and `2`
      const text = { type: 'object', properties: 'abc' };
      expect(await lost(good({ requestBody: json(text) }))).toEqual({ 'untyped-body': 20 });
      const { content } = json({ ...text, propertyNames: { maxLength: 9 } });
      const { issues } = await toolScore(good({ parameters: [], requestBody: { content } }));
      expect(issues.map(({ code, message }) => [code, message.replace(/^.*: /, '')])).toEqual([
        ['undescribed-inputs', 'body.'],
      ]);

      // Nor does a response say what it returns, also one the tool leaves out
      expect(await lost(good({ responses: { '201': json(text), '400': ERROR } }))).toEqual({ 'missing-response-schema': 5 });
      const failure = good({ responses: { ...good().responses, '400': json(text) } });
      expect(await lost(failure, { options: { includeAllResponses: false } })).toEqual({ 'missing-error-schema': 5 });

      // As the tool has it: no title and no description of a number
      expect(await lost(good({ summary: 2024 }))).toEqual({ 'missing-description': 20 });
      expect(await lost(good({ summary: undefined, description: 2024 }))).toEqual({ 'missing-description': 20 });
      expect(await lost(good({ summary: 2024, description: 'Create an order for a customer.' }))).toEqual({});
    });

    it('takes no longer for an endless text that every property of every tool uses', async () => {
      const endless = (unit: string) => unit.repeat(160_000 / unit.length);
      const Text = { title: endless('x'), description: endless('any '), $anchor: endless('x') };
      const Any = { description: endless('valid ') };
      const properties = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`p${i}`, { $ref: `#/components/schemas/${i % 2 ? 'Text' : 'Any'}` }]));
      const components = {
        schemas: { Text, Any, Body: { type: 'object', properties } },
        parameters: {
          Next: { name: endless('next_a_'), in: 'query', schema: { type: 'string' } },
          Token: { name: 'token', in: 'query', description: endless('auth '), schema: { type: 'string' } },
        },
      };
      const parameters = [{ $ref: '#/components/parameters/Next' }, { $ref: '#/components/parameters/Token' }];
      const requestBody = json({ $ref: '#/components/schemas/Body' });
      const paths = Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`/p${i}`, { post: good({ operationId: `p${i}`, summary: `Create an order of the kind ${i}.`, parameters, requestBody }) }]),
      );
      const generator = await OpenAPIToolGenerator.fromJSON(documentOf(paths, { components }));
      // The tools hold 1.2 billion characters, more than a run may by default
      const options = { maxTotalSchemaNodes: Infinity };
      await expect(generator.score()).rejects.toThrow('more than 500000000 characters of text');
      const { length } = await generator.generateTools(options);

      const started = Date.now();
      const report = await generator.score(options);
      expect(report.toolCount).toBe(length);
      expect(report.tokens).toBeGreaterThan(1e8);
      // About 0.1 s. Read whole, the texts take 20 s, and minutes at each use
      expect(Date.now() - started).toBeLessThan(10_000);

      // No pattern of the score's own reads a whole text, however fast it is
      const patternsOfLongTexts = async (call: () => Promise<unknown>): Promise<string[]> => {
        const exec = jest.spyOn(RegExp.prototype, 'exec');
        try {
          await call();
          const { calls, contexts } = exec.mock;
          return calls.flatMap(([read], i) => (String(read).length > 1000 ? [String(contexts[i])] : []));
        } finally {
          exec.mockRestore();
        }
      };
      const ofGeneration = await patternsOfLongTexts(() => generator.generateTools(options));
      expect(new Set(await patternsOfLongTexts(() => generator.score(options)))).toEqual(new Set(ofGeneration));
    }, 120_000);

    describe('of a small document made to be slow', () => {
      const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
      const listOf = (count: number, item: unknown) => Array.from({ length: count }, () => item);
      const mapOf = (count: number, entry: (i: number) => [string, unknown]) => Object.fromEntries(Array.from({ length: count }, (_, i) => entry(i)));
      /** The operations of `paths` times as many methods, which share a parameter with `wide` times as many uses of a schema */
      const shared = (paths: number, one: object, wide: number, more: { name?: string; operation?: object; also?: object[]; root?: object } = {}) => {
        const parameters = [{ name: more.name ?? 'q', in: 'query', schema: { anyOf: [...(more.also ?? []), S('All')] } }];
        const additionalOperations = mapOf(paths, (i) => [`A${i}`, more.operation ?? {}]);
        const schemas = { One: one, Some: { anyOf: listOf(wide, S('One')) }, All: { anyOf: listOf(wide, S('Some')) } };
        const components = { schemas, pathItems: { Path: { parameters, additionalOperations } } };
        return documentOf(mapOf(paths, (i) => [`/p${i}`, { $ref: '#/components/pathItems/Path' }]), { openapi: '3.2.0', components, ...more.root });
      };
      const letters = Array.from({ length: 980 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
      const nested = (depth: number) => JSON.parse(`${'{"%":'.repeat(depth)}{}${'}'.repeat(depth)}`);
      const codes = Array.from({ length: 300 }, (_, i) => String(i < 94 ? 206 + i : 306 + i));

      it.each<[string, () => object, LoadOptions]>([
        ['a $ref to a host of many letters', () => shared(1, { $ref: `https://${letters}/` }, 70), { secureDefaults: true }],
        [
          'a pointer of many segments that are no escapes',
          () => shared(4, { $ref: `o:x#/x${'/%'.repeat(480)}` }, 70, { also: [{ $id: 'o:x', x: nested(481) }] }),
          { secureDefaults: true },
        ],
      ])('reads %s once', async (_, document, load) => {
        const generator = await OpenAPIToolGenerator.fromJSON(document(), load);
        const { length } = await generator.generateTools();
        const started = Date.now();
        expect((await generator.score()).toolCount).toBe(length);
        // At most 2 s with coverage, and minutes when each use is read
        expect(Date.now() - started).toBeLessThan(20_000);
      }, 300_000);

      it('refuses one with a long media type in every response before it reads them', async () => {
        const response = { description: 'x', content: { [`application/${'\u0130'.repeat(10_000)}+json`]: {} } };
        const root = { 'x-all': mapOf(300, (i) => [codes[i], { $ref: '#/x-one' }]), 'x-one': response };
        const generator = await OpenAPIToolGenerator.fromJSON(shared(20, TEXT, 1, { operation: { responses: { $ref: '#/x-all' } }, root }));
        await expect(generator.score()).rejects.toThrow('The operations of the document share more than 500000 values');
      });

      it('reads a description that repeats the name once', async () => {
        const text = '\u0130.'.repeat(100);
        const parameters = [{ name: text, in: 'query', schema: { anyOf: listOf(1000, S('One')) } }];
        const document = documentOf({ '/orders': { get: goodRead({ parameters }) } }, { components: { schemas: { One: { description: text } } } });
        const generator = await OpenAPIToolGenerator.fromJSON(document);
        // Counted, as time tells little here: 1,000 uses take only a few times as long as one
        const read = jest.spyOn(String.prototype, 'toLowerCase');
        try {
          const { tools } = await generator.score();
          expect(tools[0].issues.map(({ code }) => code)).toContain('undescribed-inputs');
          const uses = read.mock.contexts.filter((one) => String(one).startsWith(text.slice(0, 10)));
          expect(uses.length).toBeGreaterThan(0);
          expect(uses.length).toBeLessThan(10);
        } finally {
          read.mockRestore();
        }
      });
    });

    it('keeps its messages short, whatever the names in them look like when they are escaped', async () => {
      const invisible = '\u200b'.repeat(101);
      const parameters = Array.from({ length: 10 }, (_, i) => ({ name: `${invisible}${i}`, in: 'query', schema: {} }));
      const { issues } = await toolScore(goodRead({ parameters, summary: `Removes a ${invisible.repeat(10)}` }), { method: 'get' });
      expect(issues.map(({ code, message }) => [code, message.length < 1500])).toEqual([
        ['untyped-inputs', true],
        ['undescribed-inputs', true],
        ['unsafe-get', true],
      ]);
    });
  });

  describe('Swagger 2.0', () => {
    const swagger: any = {
      swagger: '2.0',
      info: { title: 'Shop', version: '1.0.0' },
      host: 'shop.example',
      schemes: ['https'],
      paths: {
        '/orders': {
          post: {
            operationId: 'createOrder',
            summary: 'Create an order for a customer of the shop.',
            consumes: ['application/json'],
            produces: ['application/json'],
            parameters: [{ name: 'order', in: 'body', schema: { type: 'object' } }],
            responses: { '200': { description: 'x', schema: { type: 'object', properties: { id: TEXT } } } },
          },
        },
      },
    };

    it('scores the tools of the converted document', async () => {
      const { valid, tools } = await scoreOf(swagger);
      expect(valid).toBe(true);
      expect(tools[0].issues.map(({ code }) => code)).toEqual(['untyped-body', 'missing-error-response']);
    });

    it('needs it dereferenced, as lint() does', async () => {
      const generator = await OpenAPIToolGenerator.fromJSON(swagger, { dereference: false });
      await expect(generator.score()).rejects.toMatchObject({ name: 'ParseError' });
    });
  });
});
