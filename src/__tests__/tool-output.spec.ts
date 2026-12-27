import { extractExtensionOverrides } from '../annotations';
import { GenerationError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import type { GenerateOptions, LoadOptions } from '../types';

const ok = { 204: { description: 'Done' } };
const api = (paths: object, more: object = {}, openapi = '3.2.0') => ({ openapi, info: { title: 'Pets', version: '1' }, paths, ...more });

const generate = async (document: object, options: GenerateOptions = {}, load: LoadOptions = {}) => {
  const generator = await OpenAPIToolGenerator.fromJSON(document, load);
  const tools = await generator.generateTools(options);
  return { generator, tools, findings: generator.getDiagnostics() };
};

describe('the name of a tool', () => {
  it.each(['constructor', 'toString', 'valueOf'])('has a suffix when every object has a member %s', async (operationId) => {
    const document = api({ '/pets': { get: { operationId, responses: ok }, post: { operationId, responses: ok } } });
    const { generator, tools } = await generate(document);
    const names = tools.map(({ name }) => name);
    expect(names).toEqual([expect.stringMatching(`^${operationId}_[0-9a-f]{8}$`), expect.stringMatching(`^${operationId}_[0-9a-f]{8}$`)]);
    expect(new Set(names).size).toBe(2);
    // The same name when it is made alone, also where a long one is cut
    expect((await generator.generateTool('/pets', 'get')).name).toBe(names[0]);
    expect((await generator.generateTool('/pets', 'get', { maxToolNameLength: 14 })).name).toMatch(/^[a-zA-Z]{5}_[0-9a-f]{8}$/);
    expect((await generator.generateTool('/pets', 'get', { maxToolNameLength: 12 })).name).toMatch(/^[0-9a-f]{8}$/);
  });

  it('must be a string when a strategy gives it', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(api({ '/pets': { get: { responses: ok } } }));
    const options = { namingStrategy: { conflictResolver: (name: string) => name, toolNameGenerator: () => 7 as unknown as string } };
    const failure = await generator.generateTool('/pets', 'get', options).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GenerationError);
    expect((failure as Error).message).toBe('namingStrategy.toolNameGenerator must return a string, returned 7 for GET /pets');
  });
});

describe('operations that make no tool', () => {
  const document = (count: number) =>
    api(
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`/pets/${i}`, { get: { responses: ok } }])),
      { security: [{ missing: [] }], components: { securitySchemes: { key: { type: 'http', scheme: 'basic' } } } },
    );

  it.each([
    [100, 100, /^Failed to generate tool for GET \/pets\/99:/],
    [103, 101, /^Failed to generate 3 more tools; getDiagnostics\(\) has the reasons$/],
  ])('of %i, prints %i lines', async (operations, lines, last) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { tools, findings } = await generate(document(operations));
      expect(tools).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(lines);
      expect(warn.mock.calls.at(-1)!.join(' ')).toMatch(last);
      expect(findings.filter(({ code }) => code === 'UNSATISFIABLE_SECURITY')).toHaveLength(operations);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('what the operations of a path have together', () => {
  const headers = Array.from({ length: 10 }, (_, i) => ({ name: `X-Forwarded-${i}`, in: 'header', schema: { type: 'string' } }));
  const many = (count: number, operation: object = { responses: ok }) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`M${i}`, operation]));

  it('counts each finding about a parameter, recorded or not', async () => {
    const { findings } = await generate(api({ '/pets': { parameters: headers, additionalOperations: many(1500) } }));
    expect(findings).toHaveLength(1001);
    // 15,000 about parameters, and the 1,001 the validator keeps of its own, less the first 1,000
    expect(findings[1000]).toMatchObject({ code: 'DIAGNOSTICS_TRUNCATED', message: expect.stringContaining('; 15001 warnings') });
  });

  it('asks the path filters for each path, and gives each operation its own name', async () => {
    const paths = { '/pets/{id}': { get: { responses: ok }, delete: { responses: ok } }, '/admin': { get: { responses: ok } } };
    const parameters = [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }];
    const document = api({ ...paths, '/pets/{id}': { ...paths['/pets/{id}'], parameters } });
    const { tools } = await generate(document, { excludePaths: ['/admin/**', '/admin'] });
    expect(tools.map(({ name }) => name)).toEqual(['get_pets_By_id', 'delete_pets_By_id']);
  });
});

describe('the responses of an operation', () => {
  it('describe a range once, however it is written', async () => {
    const answer = (type: string) => ({ description: type, content: { 'application/json': { schema: { type } } } });
    const responses = { 200: answer('string'), '2XX': answer('integer'), '2xx': answer('boolean') };
    const { tools, findings } = await generate(api({ '/pets': { get: { operationId: 'list', responses } } }, { servers: [{ url: 'https://pets.example' }] }));
    expect(tools[0].metadata).toMatchObject({ responseStatusCodes: [200], responseStatusRanges: ['2XX'] });
    expect(tools[0].outputSchema?.anyOf).toHaveLength(2);
    expect(findings).toEqual([
      {
        severity: 'warning',
        code: 'INVALID_RESPONSE_KEY',
        message: 'GET /pets: the response key "2xx" repeats the range 2XX; the response is ignored',
        path: '/paths/~1pets/get/responses/2xx',
      },
    ]);
  });
});

describe('the security of a document that is no list', () => {
  it('is reported when the document has no schemes, and the tools have no credentials', async () => {
    const document = api({ '/pets': { get: { operationId: 'list', responses: ok } } }, { security: 'key', servers: [{ url: 'https://pets.example' }] });
    const { tools, findings } = await generate(document, {}, { validate: false });
    expect(tools[0].mapper).toEqual([]);
    expect(findings).toEqual([
      expect.objectContaining({
        code: 'INVALID_FIELD_TYPE',
        path: '/security',
        message: '/security must be an array of Security Requirement Objects, found "key"; the tools have no credentials',
      }),
    ]);
  });
});

describe('what an extension says of a tool', () => {
  it('is copied like `_meta`, without the names that reach a prototype', async () => {
    const frontmcp = JSON.parse('{"cache":{"ttl":60,"__proto__":{"a":1}},"tags":["pets"],"constructor":{"a":1}}');
    const { tools } = await generate(api({ '/pets': { get: { responses: ok, 'x-frontmcp': frontmcp } } }));
    expect(tools[0].metadata.frontmcp).toEqual({ cache: { ttl: 60 }, tags: ['pets'] });
    expect(Object.keys((tools[0].metadata.frontmcp as Record<string, object>)['cache'])).toEqual(['ttl']);
  });

  it('gives at most 32 icons, each an image with a plain type and sizes', () => {
    const src = 'https://pets.example/icon.png';
    const iconsOf = (icons: unknown[]) => extractExtensionOverrides({ 'x-mcp': { icons } } as never).icons;
    expect(iconsOf(Array.from({ length: 40 }, () => ({ src })))).toHaveLength(32);
    expect(iconsOf([{ src: 'data:text/html,hello' }, { src: 'data:image/svg+xml,hello' }])).toEqual([{ src: 'data:image/svg+xml,hello' }]);
    expect(iconsOf([{ src, mimeType: 'image/svg+xml', sizes: ['any', '48x48'] }])).toEqual([
      { src, mimeType: 'image/svg+xml', sizes: ['any', '48x48'] },
    ]);
    expect(iconsOf([{ src, mimeType: 'image' }, { src, sizes: ['4\n8'] }, { src, sizes: new Array(33).fill('any') }])).toEqual([
      { src },
      { src },
      { src },
    ]);
  });
});

describe('hints about a response', () => {
  it('are read from a schema of more properties than a function takes arguments', async () => {
    const properties = Object.fromEntries(Array.from({ length: 130_000 }, (_, i) => [`p${i}`, {}]));
    const schema = { type: 'object', properties: { ...properties, last: { type: 'array' } } };
    const responses = { 200: { description: 'ok', content: { 'application/json': { schema } } } };
    const { tools } = await generate(api({ '/pets': { get: { responses } } }), { maxSchemaNodes: 1_000_000 }, { validate: false });
    expect(tools[0].metadata.responseHints?.unboundedArray).toBe(true);
  });
});
