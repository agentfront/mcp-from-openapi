/**
 * User story: "I copied the SDK example". The code under "Serving with the
 * Official MCP SDK" in the README, and the same example in the TSDoc of
 * `toSdkTool`, are read from where they are documented, compiled with
 * `strict`, and run: a real MCP server and client, and a real loopback HTTP
 * server as the API. Only `@modelcontextprotocol/server` (SDK v2) is replaced,
 * by `helpers/sdk-v2.ts`. The example names a client target; it runs without
 * one too, where more tools have an output schema (issue #117).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import * as library from '../src';
import { OpenAPIToolGenerator } from '../src';
import { createLoopbackServer } from '../src/__tests__/helpers/loopback';
import * as sdkV2 from './helpers/sdk-v2';
import { compileVirtual } from './helpers/tsc';

const ROOT = join(__dirname, '..');

/** The first code block of `file` after `marker`, without the ` * ` of a comment. */
function codeBlock(file: string, marker: string): string {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const [, block] = /^(?: \* )?```(?:ts|typescript)\n([^]*?)^(?: \* )?```$/m.exec(text.slice(text.indexOf(marker)))!;
  return file.endsWith('.ts') ? block.replace(/^ \* ?/gm, '') : block;
}

/** The example as a module: its imports, then the rest as a function of the two values it takes for given. */
function asModule(code: string): string {
  const { statements } = ts.createSourceFile('example.ts', code, ts.ScriptTarget.ES2022);
  const end = statements.filter(ts.isImportDeclaration).at(-1)!.end;
  return [
    code.slice(0, end),
    `import type { OpenAPIToolGenerator } from 'mcp-from-openapi';`,
    `import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';`,
    'export async function serve(generator: OpenAPIToolGenerator, server: McpServer): Promise<void> {',
    code.slice(end),
    '}',
  ].join('\n');
}

type Serve = (generator: OpenAPIToolGenerator, server: McpServer) => Promise<void>;

function load(source: string): Serve {
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  const modules: Record<string, unknown> = { 'mcp-from-openapi': library, '@modelcontextprotocol/server': sdkV2 };
  const exported: { serve?: Serve } = {};
  new Function('exports', 'require', ts.transpileModule(source, { compilerOptions }).outputText)(
    exported,
    (name: string) => modules[name],
  );
  return exported.serve!;
}

const json = (schema: object) => ({ description: 'OK', content: { 'application/json': { schema } } });
const operation = (operationId: string, responses: object) => ({ get: { operationId, responses } });
const object = (name: string) =>
  json({ type: 'object', required: [name], properties: { [name]: { type: 'string' } } });
const problem = json({ type: 'object', properties: { message: { type: 'string' } } });

/** An API whose operations differ in what `toSdkTool` can advertise as their output. */
const spec = (url: string) => ({
  openapi: '3.0.3',
  info: { title: 'Pets', version: '1.0.0' },
  servers: [{ url }],
  paths: {
    '/pet': operation('getPet', { 200: object('name') }),
    '/pet/any': operation('findPet', { 200: object('name'), 404: problem }),
    '/any': operation('getAny', { 200: { description: 'OK', content: { 'application/json': {} } } }),
    '/pets': operation('listPets', { 200: json({ type: 'array', items: { type: 'string' } }), 404: problem }),
    '/count': operation('countPets', { 200: json({ type: 'integer' }) }),
    '/reset': operation('resetPets', { 204: { description: 'Done' } }),
  },
});

const NOTE = "The request succeeded, but the answer does not match the tool's output schema:";
const text = (...texts: string[]) => texts.map((value) => ({ type: 'text', text: value }));

const EXAMPLES = [
  ['README.md', '## Serving with the Official MCP SDK'],
  ['src/sdk.ts', ' * Shape a generated tool for the official MCP TypeScript SDK'],
] as const;

describe.each([
  ...EXAMPLES.map(([file, marker]) => [file, 'as written', marker] as const),
  ...EXAMPLES.map(([file, marker]) => [file, 'without a client target', marker] as const),
])('story: the SDK example in %s, %s', (file, form, marker) => {
  const written = asModule(codeBlock(file, marker));
  const untargeted = form !== 'as written';
  const source = untargeted ? written.replace(/\{ target: ["']claude["'] \}/, '') : written;
  type Answer = { status: number; type?: string; body?: string };
  let answer: Answer | ((accept: string) => Answer);
  const loopback = createLoopbackServer(() => (req, res) => {
    const { status, type, body } = typeof answer === 'function' ? answer(req.headers.accept ?? '*/*') : answer;
    res.writeHead(status, type === undefined ? {} : { 'content-type': type });
    res.end(body);
  });
  const server = new McpServer({ name: 'server', version: '1.0.0' });
  const client = new Client({ name: 'client', version: '1.0.0' });
  let tools: Tool[];

  beforeAll(async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(spec(await loopback.listen()));
    await load(source)(generator, server);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    // A client that has listed the tools checks each result against the output schema
    ({ tools } = await client.listTools());
  });
  afterAll(async () => {
    await client.close();
    await server.close();
    await loopback.close();
  });
  beforeEach(() => loopback.reset());

  /** What the client gets when the API gives `given`, which it is asked for once. */
  async function call(name: string, given: typeof answer) {
    answer = given;
    const result = await client.callTool({ name, arguments: {} });
    expect(loopback.requests).toHaveLength(1);
    return result;
  }
  const jsonAnswer = (body: string, status = 200) => ({ status, type: 'application/json', body });

  it('compiles with `strict`', () => {
    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: ['node'],
      baseUrl: ROOT,
      paths: { 'mcp-from-openapi': ['src/index.ts'], '@modelcontextprotocol/server': ['e2e/helpers/sdk-v2.ts'] },
    };
    expect(compileVirtual('sdk-example.virtual.ts', source, { baseDir: __dirname, compilerOptions })).toEqual([]);
  });

  it('advertises the output schema of an object, and has none to advertise for an open answer', () => {
    const schemaOf = (name: string) => tools.find((tool) => tool.name === name)!.outputSchema;
    expect(source === written).toBe(!untargeted);
    expect(schemaOf('getPet')).toMatchObject({ type: 'object', required: ['name'] });
    expect(schemaOf('getAny')).toBeUndefined();
    // Beside a described error. The union of two successes is in mcp-server.e2e.ts: `McpServer` of SDK v1 takes no zod union
    expect(schemaOf('findPet') !== undefined).toBe(untargeted);
  });

  it('returns the value of a success when the tool has an output schema', async () => {
    const result = await call('getPet', jsonAnswer('{"name":"Rex"}'));
    expect(result).toEqual({ content: text('{"name":"Rex"}'), structuredContent: { name: 'Rex' } });
  });

  it('returns the value of a success beside a described error, as text with the target', async () => {
    const result = await call('findPet', jsonAnswer('{"name":"Rex"}'));
    expect(result).toEqual({
      content: text('{"name":"Rex"}'),
      ...(untargeted && { structuredContent: { name: 'Rex' } }),
    });
  });

  it.each([
    ['an object', 'getAny', jsonAnswer('{"name":"Rex"}'), '{"name":"Rex"}'],
    ['a list', 'listPets', jsonAnswer('["Rex"]'), '["Rex"]'],
    ['a single value', 'countPets', jsonAnswer('7'), '7'],
    ['an answer that is not JSON', 'getAny', { status: 200, type: 'text/plain', body: 'All good' }, 'All good'],
    ['a 204', 'resetPets', { status: 204 }, 'HTTP 204'],
  ])('returns the text of %s when the tool has none', async (_what, name, given, expected) => {
    expect(await call(name, given)).toEqual({ content: text(expected) });
  });

  it('asks for JSON, which an API that prefers XML gives only then', async () => {
    const preferXml = (accept: string) =>
      accept.includes('application/json')
        ? jsonAnswer('{"name":"Rex"}')
        : { status: 200, type: 'application/xml', body: '<name>Rex</name>' };
    const result = await call('getPet', preferXml);
    expect(result).toEqual({ content: text('{"name":"Rex"}'), structuredContent: { name: 'Rex' } });
  });

  it('takes anything else from an API that has no JSON, and refuses what was not asked for', async () => {
    const onlyCsv = (accept: string) =>
      /text\/csv|\*\/\*/.test(accept) ? { status: 200, type: 'text/csv', body: 'name\nRex' } : { status: 406 };
    expect(await call('getAny', onlyCsv)).toEqual({ content: text('name\nRex') });
  });

  describe.each(['getPet', 'getAny', 'findPet'])('a failure of the API (%s)', (name) => {
    it.each([
      ['with a JSON body', jsonAnswer('{"message":"No such pet"}', 404), '{"message":"No such pet"}'],
      ['with a page', { status: 502, type: 'text/html', body: '<h1>Bad gateway</h1>' }, '<h1>Bad gateway</h1>'],
      ['without a body', { status: 503 }, 'HTTP 503'],
    ])('%s is an error result with what the API said', async (_what, given, expected) => {
      expect(await call(name, given)).toEqual({ content: text(expected), isError: true });
    });
  });

  // The answer breaks the API's own description. MCP allows no success without the described value
  it.each([
    ['not JSON', { status: 200, type: 'text/html', body: '<h1>Sign in</h1>' }, '<h1>Sign in</h1>'],
    ['a list', jsonAnswer('["Rex"]'), '["Rex"]'],
    ['another object', jsonAnswer('{"name":7}'), '{"name":7}'],
    ['a 204', { status: 204 }, 'HTTP 204'],
  ])('passes on an answer the output schema does not describe: %s', async (_what, given, expected) => {
    expect(await call('getPet', given)).toEqual({ content: text(NOTE, expected), isError: true });
  });
});
