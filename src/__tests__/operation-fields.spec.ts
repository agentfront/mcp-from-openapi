import { OpenAPIToolGenerator } from '../generator';
import { dottedNaming } from '../naming-presets';
import { operationTextDiagnostics, readOperationFields } from '../operation-fields';
import { buildHttpRequest } from '../request-builder';
import type { GenerateOptions, LoadOptions, McpOpenAPITool } from '../types';

const PET = '/paths/~1pets~1{id}/get';

/** A document with two operations: `get` has `fields` over its own, and `root` is merged into the document */
const documentWith = (
  fields: Record<string, unknown> = {},
  { openapi = '3.0.3', pathItem = {}, root = {} }: Record<string, any> = {},
) => ({
  openapi,
  info: { title: 'Pets', version: '1' },
  servers: [{ url: 'http://127.0.0.1' }],
  paths: {
    '/pets': { get: { operationId: 'listPets', responses: { 204: { description: 'None' } } } },
    '/pets/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      ...pathItem,
      get: {
        operationId: 'getPet',
        summary: 'Get a pet',
        tags: ['pets'],
        parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
        responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } },
        ...fields,
      },
    },
  },
  ...root,
});

const generate = async (document: object, options: GenerateOptions = {}, load: LoadOptions = { validate: false }) => {
  const generator = await OpenAPIToolGenerator.fromJSON(document, load);
  const tools = await generator.generateTools(options);
  const findings = generator.getDiagnostics().map(({ code, path, message }) => ({ code, path, message }));
  return { tools, findings, tool: tools.find(({ metadata }) => metadata.path === '/pets/{id}') as McpOpenAPITool };
};
const wrongType = (path: string, message: string) => ({ code: 'INVALID_FIELD_TYPE', path, message });

describe('an operation field of another type than the specification gives it (issue #144)', () => {
  // Read by YAML from `operationId: 2024`, `true`, an empty line, `[a]`
  const notText: Array<[unknown, string]> = [
    [2024, '2024'],
    [0, '0'],
    [true, 'true'],
    [null, 'null'],
    [['a'], 'an array'],
    [{ a: 1 }, 'an object'],
  ];

  it.each(notText)('reads an operationId of %j as absent', async (operationId, found) => {
    for (const openapi of ['3.0.3', '3.1.0', '3.2.0']) {
      for (const dereference of [true, false]) {
        const { tools, tool, findings } = await generate(
          documentWith({ operationId }, { openapi }),
          { emitMeta: true, descriptionStrategy: 'full' },
          { validate: false, dereference },
        );
        expect(tools).toHaveLength(2);
        expect(tool.name).toBe('get_pets_By_id');
        expect(tool.metadata.operationId).toBeUndefined();
        expect(tool.description).toBe('Get a pet\n\nGET /pets/{id}');
        expect(JSON.stringify(tool._meta)).not.toContain('operationId');
        expect(findings).toEqual([
          wrongType(`${PET}/operationId`, `operationId must be a string, found ${found}; it is read as absent`),
        ]);
      }
    }
  });

  it('gives the place in a Swagger 2.0 document', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        swagger: '2.0',
        info: { title: 'Pets', version: '1' },
        host: '127.0.0.1',
        schemes: ['http'],
        paths: { '/pets': { get: { operationId: 2024, responses: { 204: { description: 'None' } } } } },
      },
      { validate: false },
    );
    expect((await generator.generateTools()).map(({ name }) => name)).toEqual(['get_pets']);
    expect(generator.getDiagnostics()).toEqual([
      expect.objectContaining({ code: 'INVALID_FIELD_TYPE', path: '/paths/~1pets/get/operationId', document: 'source' }),
    ]);
  });

  it('names two operations with the same operationId that is no text apart', async () => {
    const document = documentWith({ operationId: 2024 });
    document.paths['/pets'].get.operationId = 2024 as unknown as string;
    const { tools, findings } = await generate(document);

    expect(tools.map(({ name }) => name)).toEqual(['get_pets', 'get_pets_By_id']);
    expect(findings).toHaveLength(2);
  });

  it('keeps the name an extension gives', async () => {
    const { tool } = await generate(documentWith({ operationId: 2024, 'x-mcp': { name: 'readPet' } }));
    expect(tool.name).toBe('readPet');
  });

  it('is still refused by validation, except for summary and description', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(documentWith({ operationId: 2024 }), { validate: false });
    expect((await generator.validate()).errors).toEqual([
      expect.objectContaining({ code: 'INVALID_FIELD_TYPE', path: `${PET}/operationId` }),
    ]);
  });

  // They hold something the tool would not ask for
  it.each([2024, true, 'text', { limit: 10 }])('makes no tool of parameters %j and says why', async (parameters) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reading = expect.stringMatching(/^parameters must be an array, found .*; the operation makes no tool$/);
    const document = documentWith({ parameters });
    const { tools, findings } = await generate(document);
    expect(tools.map(({ name }) => name)).toEqual(['listPets']);
    expect(findings).toEqual([wrongType(`${PET}/parameters`, reading)]);

    const pathLevel = await generate(documentWith({}, { pathItem: { parameters } }));
    expect(pathLevel.tools.map(({ name }) => name)).toEqual(['listPets']);
    expect(pathLevel.findings).toEqual([wrongType('/paths/~1pets~1{id}/parameters', reading)]);

    const generator = await OpenAPIToolGenerator.fromJSON(document, { validate: false });
    await expect(generator.generateTool('/pets/{id}', 'get')).rejects.toMatchObject({
      message: reading,
      context: { path: '/pets/{id}', method: 'get', pointer: `${PET}/parameters` },
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each([0, false, '', {}])('reads parameters of %j, which hold nothing, as absent', async (parameters) => {
    const reading = expect.stringMatching(/^parameters must be an array, found .*; it is read as absent$/);
    const { tool, findings } = await generate(documentWith({ parameters }));
    expect(tool.mapper.map(({ key }) => key)).toEqual(['id']);
    expect(findings).toEqual([wrongType(`${PET}/parameters`, reading)]);

    const pathLevel = await generate(documentWith({}, { pathItem: { parameters } }));
    expect(pathLevel.tool.mapper.map(({ key }) => key)).toEqual(['q']);
    expect(pathLevel.findings).toEqual([wrongType('/paths/~1pets~1{id}/parameters', reading)]);
  });

  it.each<[unknown, string[], string, string]>([
    ['internal', ['internal'], 'internal.getPet', 'the tag "internal"'],
    ['internal, beta', ['internal', 'beta', 'internal, beta'], 'internal.getPet', '3 tags'],
    [' ,internal, ', ['internal', ',internal,'], 'internal.getPet', '2 tags'],
    [2024, ['2024'], 'n2024.getPet', 'the tag "2024"'],
    [{ internal: null }, ['internal'], 'internal.getPet', 'the tag "internal"'],
    [{ internal: true, public: false }, ['internal'], 'internal.getPet', 'the tag "internal"'],
    [{ name: 'internal' }, ['internal', 'name'], 'internal.getPet', '2 tags'],
    // What a PHP array with a gap becomes in JSON
    [{ 1: 'internal' }, ['internal', '1'], 'internal.getPet', '2 tags'],
  ])('reads tags of %j as the names they hold', async (tags, names, toolName, reading) => {
    const { tool, findings } = await generate(documentWith({ tags }), { namingStrategy: dottedNaming() });
    expect(tool.metadata.tags).toEqual(names);
    expect(tool.name).toBe(toolName);
    expect(findings).toEqual([
      wrongType(`${PET}/tags`, expect.stringMatching(new RegExp(`^tags must be an array, found .*; it is read as ${reading}$`))),
    ]);

    for (const name of names) {
      expect((await generate(documentWith({ tags }), { excludeTags: [name] })).tool).toBeUndefined();
      expect((await generate(documentWith({ tags }), { includeTags: [name] })).tool).toBeDefined();
      const filterFn = (operation: { tags?: string[] }) => !operation.tags?.includes(name);
      expect((await generate(documentWith({ tags }), { filterFn })).tool).toBeUndefined();
    }
  });

  it.each([0, false, '', '  ', {}, { public: false }])('reads tags of %j, which hold no name, as none', async (tags) => {
    const { tool, findings } = await generate(documentWith({ tags }), { namingStrategy: dottedNaming() });
    expect(tool.name).toBe('pets.getPet');
    expect(tool.metadata.tags).toEqual([]);
    expect(findings).toEqual([
      wrongType(`${PET}/tags`, expect.stringMatching(/^tags must be an array, found .*; it is left out$/)),
    ]);
  });

  it('reads a tag that is not text as the names it holds', async () => {
    // Read once: thousands of references to one large map would be millions of names
    const shared = { $ref: '#/x-tag' };
    const document = documentWith(
      { tags: ['pets', 2024, null, ['animals'], shared, shared] },
      { root: { 'x-tag': { internal: null } } },
    );
    const { tool, findings } = await generate(document, { includeTags: ['animals'] });
    expect(tool.metadata.tags).toEqual(['pets', '2024', 'animals', 'internal']);
    expect(findings).toEqual([
      wrongType(`${PET}/tags/1`, 'A tag must be a string, found 2024; it is read as the tag "2024"'),
      wrongType(`${PET}/tags/2`, 'A tag must be a string, found null; it is left out'),
      wrongType(`${PET}/tags/3`, 'A tag must be a string, found an array; it is read as the tag "animals"'),
      wrongType(`${PET}/tags/4`, 'A tag must be a string, found an object; it is read as the tag "internal"'),
      wrongType(`${PET}/tags/5`, 'A tag must be a string, found an object; it is left out'),
    ]);
  });

  // YAML reads `007` as 7 and `True` as true
  it.each<[unknown, string[]]>([
    [2024, ['2024', '2024.0']],
    [7, ['7', '007']],
    [true, ['true', 'True']],
  ])('leaves out an operationId of %j by its text, but includes no operation by it', async (operationId, ids) => {
    const document = documentWith({ operationId });
    for (const id of ids) {
      expect((await generate(document, { excludeOperations: ['other', id] })).tools.map(({ name }) => name)).toEqual(['listPets']);
      expect((await generate(document, { includeOperations: [id] })).tools).toEqual([]);
    }
    expect((await generate(document, { excludeOperations: ['get_pets_By_id', '1', 'false'] })).tools).toHaveLength(2);
    expect((await generate(documentWith({ operationId: '7' }), { excludeOperations: ['007'] })).tools).toHaveLength(2);

    const filterFn = (operation: { operationId?: string }) => operation.operationId !== ids[0];
    expect((await generate(document, { filterFn })).tools.map(({ name }) => name)).toEqual(['listPets']);
  });

  it.each([null, 2024, 'gone'])('reads a response of %j as one without content', async (response) => {
    const document = documentWith({ responses: { 204: response, '4XX': { description: 'Refused' }, 'x-note': 1 } });
    const { tool, findings } = await generate(document);
    expect(tool.metadata.responseStatusCodes).toEqual([204]);
    expect(tool.metadata.responseStatusRanges).toEqual(['4XX']);
    expect((tool.outputSchema as { anyOf: unknown[] }).anyOf[0]).toEqual({ type: 'null', 'x-status-code': 204 });
    expect(findings).toEqual([
      wrongType(
        `${PET}/responses/204`,
        expect.stringMatching(/^A response must be an object, found .*; it is read as a response without content$/),
      ),
    ]);
  });

  it('gives filterFn and toolNameGenerator the operation as it is read', async () => {
    const fields = { operationId: 2024, summary: 2024, description: null, tags: [1, 'pets'], parameters: 0 };
    const seen: unknown[] = [];
    const see = ({ operationId, summary, description, tags, parameters }: Record<string, any>) =>
      seen.push({ operationId, summary, description, tags, parameters });
    await generate(documentWith(fields), {
      includePaths: ['/pets/*'],
      filterFn: (operation) => see(operation) > 0,
      namingStrategy: {
        conflictResolver: (name) => name,
        toolNameGenerator: (_path, _method, operationId, operation) => {
          expect(operationId).toBeUndefined();
          see(operation!);
          return 'pet';
        },
      },
    });
    // Only a filter gets the text of the operationId: it names no tool
    expect(seen).toEqual([{ operationId: '2024', tags: ['1', 'pets'] }, { tags: ['1', 'pets'] }]);
  });

  it('finds nothing in fields that are absent or, for a list, null', async () => {
    const { tool, findings } = await generate(documentWith({ operationId: undefined, tags: null, parameters: null }));
    expect(tool.name).toBe('get_pets_By_id');
    expect(findings).toEqual([]);
  });

  it('returns an operation without such a field as it is', () => {
    const operation = documentWith().paths['/pets/{id}'].get;
    const read = readOperationFields(operation as never, '');
    expect(read.operation).toBe(operation);
    expect(read.diagnostics).toEqual([]);
    expect(operationTextDiagnostics({ operationId: 1 }, '')).toEqual([]);
  });
});

describe('a security field of another type than the specification gives it', () => {
  const secured = (scopes: unknown, scheme: unknown = 'bearer') =>
    documentWith(
      { security: [{ login: scopes }, { token: [] }] },
      {
        root: {
          components: {
            securitySchemes: {
              login: { type: 'openIdConnect', openIdConnectUrl: 'http://127.0.0.1/login' },
              token: { type: 'http', scheme },
            },
          },
        },
      },
    );

  // Validation does not look at either: these tools were lost with the default options too
  it.each([{ validate: true }, { validate: false }])('reads scopes that are text as one scope (%j)', async (load) => {
    const { tool, findings } = await generate(secured('read'), {}, load);
    expect(tool.metadata.security?.map(({ scopes }) => scopes)).toEqual([['read'], []]);
    expect(findings).toEqual([
      wrongType(
        `${PET}/security/0/login`,
        'The scopes of security scheme "login" must be an array, found "read"; it is read as one scope',
      ),
    ]);
  });

  it.each([true, 0, false, '', {}])('reads scopes of %j, which name nothing, as none', async (scopes) => {
    for (const validate of [true, false]) {
      const { tool, findings } = await generate(secured(scopes), {}, { validate });
      expect(tool.metadata.security?.map((requirement) => requirement.scopes)).toEqual([[], []]);
      // It still asks for the credential
      expect(tool.mapper.flatMap(({ security }) => security?.scheme ?? [])).toEqual(['login', 'token']);
      expect(findings).toEqual([wrongType(`${PET}/security/0/login`, expect.stringMatching(/; it is read as none$/))]);
    }
  });

  it.each([2024, { read: true }])('drops a requirement whose scopes are %j', async (scopes) => {
    const dropped = {
      code: 'INVALID_SECURITY_REQUIREMENT',
      path: `${PET}/security/0/login`,
      message: expect.stringMatching(
        /^The scopes of security scheme "login" must be an array, found .*; the requirement is dropped with every scheme it combines$/,
      ),
    };
    const { tool, findings } = await generate(secured(scopes));
    expect(tool.metadata.security?.map(({ scheme }) => scheme)).toEqual(['token']);
    expect(findings).toEqual([dropped]);

    // With no other way to authenticate there is no tool, with the default options too
    const document = secured(scopes);
    document.paths['/pets/{id}'].get.security = [{ login: scopes, token: [] }] as never;
    for (const validate of [true, false]) {
      const only = await generate(document, {}, { validate });
      expect(only.tools.map(({ name }) => name)).toEqual(['listPets']);
      expect(only.findings).toEqual([dropped, expect.objectContaining({ code: 'UNSATISFIABLE_SECURITY', path: PET })]);
    }
  });

  it('takes null for an empty list of scopes', async () => {
    const { tool, findings } = await generate(secured(null));
    expect(tool.metadata.security?.map(({ scopes }) => scopes)).toEqual([[], []]);
    expect(findings).toEqual([]);
  });

  // Any scheme it is read as would be a guess at how to sign in
  it.each([2024, true, ['basic'], {}, { name: 'basic' }])('drops a requirement whose http scheme is %j', async (scheme) => {
    const dropped = {
      code: 'INVALID_SECURITY_REQUIREMENT',
      path: `${PET}/security/1/token`,
      message: expect.stringMatching(
        /^Security Requirement names scheme "token", which is of the type http, but its scheme \(\/components\/securitySchemes\/token\/scheme\) must be a string, found .*; the requirement cannot be satisfied and is dropped with every scheme it combines$/,
      ),
    };
    for (const validate of [true, false]) {
      const { tool, findings } = await generate(secured([], scheme), {}, { validate });
      expect(tool.metadata.security?.map((requirement) => requirement.scheme)).toEqual(['login']);
      expect(findings).toEqual([dropped]);

      const document = secured([], scheme);
      document.paths['/pets/{id}'].get.security = [{ token: [] }] as never;
      const only = await generate(document, {}, { validate });
      expect(only.tools.map(({ name }) => name)).toEqual(['listPets']);
      expect(only.findings).toEqual([
        { ...dropped, path: `${PET}/security/0/token` },
        expect.objectContaining({ code: 'UNSATISFIABLE_SECURITY', path: PET }),
      ]);
    }
  });

  it.each([undefined, null, '', 0, false])('reads an http scheme of %j as absent, which is bearer', async (scheme) => {
    const document = secured([]) as any;
    document.components.securitySchemes.token = { type: 'http', ...(scheme !== undefined && { scheme }) };
    const { tool, findings } = await generate(document);
    expect(tool.mapper.find(({ security }) => security?.scheme === 'token')?.security?.httpScheme).toBe('bearer');
    const rule = 'The scheme of security scheme "token" must be a string, found';
    expect(findings).toEqual(
      scheme === 0 || scheme === false
        ? [wrongType('/components/securitySchemes/token/scheme', `${rule} ${scheme}; it is read as absent, which is bearer`)]
        : [],
    );
  });

  describe('a parameter at the place of a credential the tool does not offer', () => {
    const inputs = async (security: unknown[], load: LoadOptions = { validate: false }) => {
      const { tool, findings } = await generate(
        documentWith(
          {
            security,
            parameters: [
              { name: 'api_key', in: 'query', schema: { type: 'string' } },
              { name: 'q', in: 'query', schema: { type: 'string' } },
            ],
          },
          {
            root: {
              components: {
                securitySchemes: {
                  key: { type: 'apiKey', in: 'query', name: 'api_key' },
                  basic: { type: 'http', scheme: ['basic'] },
                },
              },
            },
          },
        ),
        { includeSecurityInInput: true },
        load,
      );
      return { keys: tool.mapper.map(({ key }) => key), ignored: findings.filter(({ message }) => message.includes('"api_key"')) };
    };

    it.each([
      ['scopes that cannot be read', [{ key: { read: true } }, {}]],
      ['a scheme that cannot be read beside it', [{ key: [], basic: [] }, {}]],
    ])('is left out for %s', async (_label, security) => {
      for (const validate of [true, false]) {
        const { keys, ignored } = await inputs(security, { validate });
        expect(keys).toEqual(['id', 'q']);
        expect(ignored).toEqual((await inputs([{ key: [] }, {}], { validate })).ignored);
        expect(ignored).toHaveLength(1);
      }
    });

    it('is an input when the requirement names a scheme the document does not define', async () => {
      expect((await inputs([{ key: [], missing: [] }, {}])).keys).toEqual(['id', 'api_key', 'q']);
      expect((await inputs([{ key: { read: true }, missing: [] }, {}])).keys).toEqual(['id', 'api_key', 'q']);
    });
  });

  // An object is sent under the names of its properties, which no parameter declares
  describe('an object input that names a credential the tool does not offer', () => {
    const object = { type: 'object', additionalProperties: true };
    const securitySchemes = {
      key: { type: 'apiKey', in: 'query', name: 'api_key' },
      bracket: { type: 'apiKey', in: 'query', name: 'filter[token]' },
      sid: { type: 'apiKey', in: 'cookie', name: 'sid' },
      head: { type: 'apiKey', in: 'header', name: 'api_key' },
      other: { type: 'http', scheme: 'basic' },
      broken: { type: 'http', scheme: ['basic'] },
    };
    const toolWith = async (security: unknown[], parameter: object, load: LoadOptions = {}, options: GenerateOptions = {}) => {
      const fields = { security, parameters: [parameter] };
      const document = documentWith(fields, { openapi: '3.2.0', root: { components: { securitySchemes } } });
      return (await generate(document, options, load)).tool;
    };
    const filter = { name: 'filter', in: 'query', schema: object };
    const wholeQuery = {
      name: 'filter',
      in: 'querystring',
      content: { 'application/x-www-form-urlencoded': { schema: object } },
    };
    const ways: Array<[string, object, string, string, Record<string, unknown>]> = [
      ['an exploded query object', filter, 'key', "query parameter 'api_key'", { api_key: 'x' }],
      ['a deepObject', { ...filter, style: 'deepObject' }, 'bracket', "query parameter 'filter[token]'", { token: 'x' }],
      ['a whole query', wholeQuery, 'key', "query parameter 'api_key'", { api_key: 'x' }],
      ['a cookie object', { ...filter, in: 'cookie', style: 'cookie' }, 'sid', "cookie 'sid'", { sid: 'x' }],
    ];

    it.each(ways)('is refused for %s', async (_label, parameter, scheme, name, value) => {
      for (const security of [
        [{ [scheme]: { read: true } }, {}],
        [{ [scheme]: 5 }, { other: [] }],
        [{ [scheme]: { read: true }, other: [] }, {}],
      ]) {
        for (const load of [{}, { validate: false, dereference: false }]) {
          for (const includeSecurityInInput of [false, true, [scheme]]) {
            const tool = await toolWith(security, parameter, load, { includeSecurityInInput });
            expect(tool.mapper.some((entry) => entry.security?.scheme === scheme)).toBe(false);
            // Also after the tool was stored
            for (const stored of [tool, JSON.parse(JSON.stringify(tool))]) {
              expect(() => buildHttpRequest(stored, { id: '1', filter: value })).toThrow(
                `names the ${name}, which this tool reserves for the credential of security scheme '${scheme}'`,
              );
              expect(() => buildHttpRequest(stored, { id: '1', filter: { colour: 'red' } })).not.toThrow();
            }
          }
        }
      }
    });

    it('is refused when an http scheme that cannot be read is what drops the requirement', async () => {
      const tool = await toolWith([{ key: [], broken: [] }, {}], filter);
      expect(() => buildHttpRequest(tool, { id: '1', filter: { api_key: 'x' } })).toThrow(
        "reserves for the credential of security scheme 'key'",
      );
    });

    it('is found by the names in the mapper, for each entry in the place of the credential', async () => {
      const names = async (security: unknown[], parameter: object = filter) =>
        (await toolWith(security, parameter)).mapper.map(({ key, reservedNames }) => [key, reservedNames]);

      expect(await names([{ key: 5, sid: [], head: [] }, {}])).toEqual([
        ['id', undefined],
        ['filter', [{ name: 'api_key', scheme: 'key' }]],
      ]);
      expect(await names([{ key: [] }, { key: 5 }])).toEqual([
        ['id', undefined],
        ['filter', undefined],
        ['api_key', undefined],
      ]);
      expect(await names([{ key: 5, missing: [] }, {}])).toEqual([
        ['id', undefined],
        ['filter', undefined],
      ]);
      expect('reservedNames' in (await toolWith([{ key: [] }], filter)).mapper[1]).toBe(false);
    });
  });
});

describe('paths that is no object', () => {
  it.each([null, 2024, 'text', []])('makes no tools for %j and says why', async (paths) => {
    const { tools, findings } = await generate(documentWith({}, { root: { paths } }));
    expect(tools).toEqual([]);
    expect(findings).toEqual([
      wrongType('/paths', expect.stringMatching(/^paths must be an object, found .*; it is read as absent$/)),
    ]);
  });

  it('is no finding when it is absent', async () => {
    const { tools, findings } = await generate(documentWith({}, { openapi: '3.1.0', root: { paths: undefined } }));
    expect([tools, findings]).toEqual([[], []]);
  });
});
