/**
 * User story: "spec → running MCP server" — the flagship journey from
 * docs/examples.md, executed for real. Petstore tools registered on an actual
 * MCP SDK server; a real client lists and calls them; the call handler runs
 * SecurityResolver + buildHttpRequest and fetches a real loopback HTTP server
 * that asserts what arrived on the wire.
 */
import { OpenAPIToolGenerator, SecurityResolver, buildHttpRequest, createSecurityContext } from '../src';
import type { McpOpenAPITool } from '../src';
import { createLoopbackServer, type LoopbackHandler } from '../src/__tests__/helpers/loopback';
import { accepts } from './helpers/ajv';
import { loadFixture } from './helpers/fixtures';
import { sendBuiltRequest } from './helpers/http';
import { startMcpPair, type CallOutcome, type McpPair } from './helpers/mcp';

describe('story: spec → running MCP server', () => {
  let tools: McpOpenAPITool[];
  let pair: McpPair;
  let baseUrl: string;
  let handler: LoopbackHandler = (_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  };
  const loopback = createLoopbackServer(() => handler);
  const securityContext = createSecurityContext({ apiKey: 'e2e-key-123' });

  beforeAll(async () => {
    baseUrl = await loopback.listen();
    const generator = await OpenAPIToolGenerator.fromYAML(loadFixture('petstore-3.0.yaml'));
    tools = await generator.generateTools({ preferredStatusCodes: [200], includeAllResponses: false });

    pair = await startMcpPair(tools, async (tool, args) => {
      const security = await new SecurityResolver().resolve(tool.mapper, securityContext);
      const built = buildHttpRequest(tool, args, { baseUrl });
      const response = await sendBuiltRequest(built, security);
      const payload = (await response.json()) as Record<string, unknown>;
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        // structuredContent is validated against the advertised outputSchema —
        // it describes SUCCESS shapes, so error payloads go in content only
        ...(response.ok && { structuredContent: payload }),
        isError: !response.ok,
      };
    });
  });

  afterAll(async () => {
    await pair.shutdown();
    await loopback.close();
  });

  beforeEach(() => loopback.reset());

  it('advertises every generated tool intact through the protocol', async () => {
    const listed = await pair.client.listTools();
    expect(listed.tools).toHaveLength(tools.length);

    const names = listed.tools.map((t) => t.name);
    for (const tool of tools) {
      expect(names).toContain(tool.name);
    }

    const getPet = listed.tools.find((t) => t.name === 'getPetById')!;
    const generated = tools.find((t) => t.name === 'getPetById')!;
    // JSON round-trip through the transport must not alter the schema
    expect(getPet.inputSchema).toEqual(JSON.parse(JSON.stringify(generated.inputSchema)));
    expect(getPet.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
  });

  it('calls a GET tool end-to-end: path templating and api key land on the wire', async () => {
    const pet = { id: 42, name: 'Rex', photoUrls: ['https://example.com/rex.png'], status: 'available' };
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(pet));
    };

    const result = await pair.client.callTool({ name: 'getPetById', arguments: { petId: 42 } });

    const captured = loopback.requests.at(-1)!;
    expect(captured.method).toBe('GET');
    expect(captured.url).toBe('/pet/42');
    expect(captured.headers['api_key']).toBe('e2e-key-123');
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual(pet);
  });

  it('calls a POST tool end-to-end: JSON body arrives as sent', async () => {
    const order = { id: 7, petId: 42, quantity: 1, status: 'placed', complete: false };
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(order));
    };

    const result = await pair.client.callTool({
      name: 'placeOrder',
      arguments: { petId: 42, quantity: 1, status: 'placed' },
    });

    const captured = loopback.requests.at(-1)!;
    expect(captured.method).toBe('POST');
    expect(captured.url).toBe('/store/order');
    expect(captured.headers['content-type']).toBe('application/json');
    expect(JSON.parse(captured.body.toString())).toEqual({ petId: 42, quantity: 1, status: 'placed' });
    expect(result.structuredContent).toEqual(order);
  });

  it('surfaces HTTP failures as isError results', async () => {
    handler = (_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'no such pet' }));
    };

    const result = await pair.client.callTool({ name: 'getPetById', arguments: { petId: 999 } });
    expect(result.isError).toBe(true);
  });
});

/**
 * An API that documents its errors and leaves the schema of its success open,
 * as OpenAPI allows. Each real answer is checked against the output schema of
 * its tool, as an MCP client checks structured content.
 */
describe('story: a success response without a schema', () => {
  const problem = {
    description: 'Problem',
    content: { 'application/json': { schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } } } },
  };
  let answer: { status: number; body?: unknown };
  const loopback = createLoopbackServer(() => (_req, res) => {
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
  });
  let baseUrl: string;
  beforeAll(async () => {
    baseUrl = await loopback.listen();
  });
  afterAll(() => loopback.close());

  it.each(['3.0.4', '3.1.1', '3.2.0'])('describes every answer the API gives, not only the errors (OpenAPI %s)', async (openapi) => {
    const responses = { '200': { description: 'Any JSON', content: { 'application/json': {} } }, '204': { description: 'Nothing' }, '404': problem };
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi,
      info: { title: 'Open', version: '1' },
      paths: { '/state': { get: { operationId: 'state', responses } } },
    });
    const [tool] = await generator.generateTools();

    expect(tool.metadata.responseStatusCodes).toEqual([200, 204, 404]);
    for (const given of [
      { status: 200, body: { counts: [1, 2] } },
      { status: 200, body: ['a'] },
      { status: 200, body: 'text' },
      { status: 404, body: { title: 'Gone' } },
      { status: 204 },
    ]) {
      answer = given;
      const response = await sendBuiltRequest(buildHttpRequest(tool, {}, { baseUrl }));
      const text = await response.text();

      expect(response.status).toBe(given.status);
      expect({ given, accepted: accepts(tool.outputSchema, text === '' ? null : JSON.parse(text)) }).toEqual({ given, accepted: true });
    }
  });
});

/**
 * An operation whose success has nothing to return: the document describes a
 * body for the error only, and the SDK client must not hold the success to it.
 */
describe('story: a success without a body beside a described error', () => {
  const schema = { type: 'object', required: ['title'], properties: { title: { type: 'string' } } };
  const problem = { description: 'Problem', content: { 'application/json': { schema } } };
  const document = {
    openapi: '3.2.0',
    info: { title: 'Pets', version: '1' },
    servers: [{ url: 'https://api.example.com' }],
    paths: {
      '/pets': {
        get: {
          operationId: 'watchPets',
          responses: {
            '200': { description: 'Events', content: { 'text/event-stream': { itemSchema: { type: 'object' } } } },
            '400': problem,
          },
        },
        delete: { operationId: 'deletePets', responses: { '204': { description: 'Deleted' }, '404': problem } },
        put: { operationId: 'resetPets', responses: { '4XX': problem, '2XX': { description: 'Reset' } } },
      },
    },
  };

  it.each([undefined, 'claude', 'openai', 'gemini', 'strict'] as const)(
    'accepts the results of calls that succeed, and those of calls that fail (target %s)',
    async (target) => {
      const generator = await OpenAPIToolGenerator.fromJSON(document);
      const tools = await generator.generateTools({ target });
      let outcome: CallOutcome;
      const pair = await startMcpPair(tools, async () => outcome);
      try {
        expect((await pair.client.listTools()).tools).toHaveLength(3);
        for (const { name } of tools) {
          outcome = { content: [] };
          expect(await pair.client.callTool({ name })).toEqual({ content: [] });
          outcome = { content: [{ type: 'text', text: '{"title":"No pets"}' }], isError: true };
          expect(await pair.client.callTool({ name })).toMatchObject({ isError: true });
        }
      } finally {
        await pair.shutdown();
      }
    },
  );
});


describe('story: one operation does not take the other tools away', () => {
  /** The tools of a document with `GET /health` and `GET /pet`, which answers with `schema` and has the `fields` */
  const toolsWith = async (schema: unknown, fields: Record<string, unknown> = {}, schemas: Record<string, unknown> = {}) => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/health': { get: { operationId: 'health', responses: { '204': { description: 'Up' } } } },
        '/pet': {
          get: {
            operationId: 'getPet',
            responses: { '200': { description: 'The pet', content: { 'application/json': { schema } } } },
            ...fields,
          },
        },
      },
      components: { schemas },
    });
    return { tools: await generator.generateTools(), codes: generator.getDiagnostics().map(({ code }) => code) };
  };
  /** The names a real client lists */
  const listed = async (tools: McpOpenAPITool[]): Promise<string[]> => {
    const pair = await startMcpPair(tools, async () => ({ content: [] }));
    try {
      return (await pair.client.listTools()).tools.map(({ name }) => name);
    } finally {
      await pair.shutdown();
    }
  };

  // YAML reads `summary: 2024` as a number and an empty `summary:` as `null`
  it.each([2024, null])('lists every tool when a summary is %j (issue #122)', async (summary) => {
    const { tools, codes } = await toolsWith({ type: 'object' }, { summary });

    expect(await listed(tools)).toEqual(['health', 'getPet']);
    expect(codes).toEqual(['INVALID_FIELD_TYPE']);
  });

  // A value JSON Schema does not allow is left out, where the client would refuse the whole list over it
  it.each([
    { type: 'int' },
    { type: 'string', required: true },
    { type: 'string', enum: [] },
    { type: 'string', pattern: '(' },
    { type: 'string', minLength: '1' },
    { type: 'array', uniqueItems: 'yes' },
    { type: 'object', additionalProperties: 'no' },
    { allOf: { type: 'string' } },
    { dependencies: { id: { type: 'int' } } },
  ])('lists every tool when a schema holds %j (issue #115)', async (wrong) => {
    const { tools, codes } = await toolsWith({ type: 'object', properties: { id: { type: 'integer' }, wrong } });

    expect(await listed(tools)).toEqual(['health', 'getPet']);
    expect(codes).toEqual(['INVALID_SCHEMA']);
    expect(accepts(tools[1].outputSchema, { id: 'one' })).toBe(false);
  });

  // An empty line of YAML again, in place of the value of a keyword and not of a schema (issue #123)
  it.each(['properties', 'allOf', 'anyOf', 'required', 'enum', 'type', 'patternProperties', '$defs', 'description'])(
    'lists every tool when `%s:` is left empty (issue #115)',
    async (keyword) => {
      const empty = { [keyword]: null };
      for (const schema of [{ type: 'object', ...empty }, { type: 'object', properties: { name: empty } }]) {
        const body = { content: { 'application/json': { schema } } };
        const responses = { '200': { description: 'The pet', ...body } };
        const { tools, codes } = await toolsWith(schema, { requestBody: { required: true, ...body }, responses });

        expect(await listed(tools)).toEqual(['health', 'getPet']);
        expect(accepts(tools[1].outputSchema, { name: 'Rex' })).toBe(true);
        expect(codes.filter((code) => code === 'INVALID_SCHEMA')).toHaveLength(2);
      }
    },
  );

  // The regular expressions of OpenAPI 3.0 take any escape; the client's take none that does nothing
  it('keeps a pattern with a needless escape (issue #115)', async () => {
    const pattern = '^\\d{3}\\-\\d{4}$';
    const { tools, codes } = await toolsWith({ type: 'object', properties: { phone: { type: 'string', pattern } } });

    expect(await listed(tools)).toEqual(['health', 'getPet']);
    expect(codes).toEqual([]);
    expect(accepts(tools[1].outputSchema, { phone: '555-1234' })).toBe(true);
    expect(accepts(tools[1].outputSchema, { phone: '5551234' })).toBe(false);
  });

  // No mistake of the document, where a name is given once: the tool uses the component twice
  it.each([
    { $id: 'https://api.example.com/schemas/address' },
    { $anchor: 'address' },
    { $dynamicAnchor: 'address' },
    { id: 'https://api.example.com/schemas/address', $schema: 'http://json-schema.org/draft-04/schema#' },
    // A validator looks for names in an extension too
    { 'x-form': { $id: 'https://api.example.com/forms/address', widget: 'map' } },
  ])('lists every tool when one uses a component named by %j twice (issue #131)', async (names) => {
    const address = { $ref: '#/components/schemas/Address' };
    const { tools, codes } = await toolsWith(
      { type: 'object', properties: { home: address, work: address } },
      {},
      { Address: { ...names, type: 'object', properties: { city: { type: 'string' } } } },
    );

    expect(await listed(tools)).toEqual(['health', 'getPet']);
    expect(codes).toEqual([]);
    expect(accepts(tools[1].outputSchema, { home: { city: 'Rome' }, work: { city: 'Bern' } })).toBe(true);
    expect(accepts(tools[1].outputSchema, { home: { city: 'Rome' }, work: { city: 1 } })).toBe(false);
  });

  // In JSON Schema a `$ref` can name a schema, or a place in the schema with the `$id` around it
  it('checks a value against the schema an anchor names (issue #133)', async () => {
    const address = {
      $id: 'https://api.example.com/schemas/address',
      type: 'object',
      $defs: { zip: { type: 'string', maxLength: 5 } },
      properties: { zip: { $ref: '#/$defs/zip' } },
    };
    const { tools, codes } = await toolsWith(
      { type: 'object', properties: { size: { $ref: '#size' }, home: { $ref: '#/components/schemas/Address' } } },
      {},
      { Size: { $anchor: 'size', enum: ['S', 'M'] }, Address: address },
    );

    expect(await listed(tools)).toEqual(['health', 'getPet']);
    expect(codes).toEqual([]);
    expect(accepts(tools[1].outputSchema, { size: 'S', home: { zip: '12345' } })).toBe(true);
    expect(accepts(tools[1].outputSchema, { size: 'big' })).toBe(false);
    expect(accepts(tools[1].outputSchema, { home: { zip: '123456' } })).toBe(false);
  });

  // What an empty line of YAML (`name:`) makes of a schema
  it.each([
    ['a property', { type: 'object', properties: { name: null } }],
    ['a member of allOf', { type: 'object', allOf: [null] }],
    ['items', { type: 'object', properties: { tags: { type: 'array', items: null } } }],
    ['additionalProperties', { type: 'object', additionalProperties: null }],
    ['not', { type: 'object', not: null }],
  ])('lists every tool when %s is empty (issue #123)', async (_place, schema) => {
    const { tools, codes } = await toolsWith(schema);

    expect(await listed(tools)).toEqual(['health', 'getPet']);
    expect(accepts(tools[1].outputSchema, { name: 'Rex', tags: ['good', 1] })).toBe(true);
    expect(codes).toEqual(['INVALID_SCHEMA']);
  });
});
