import { fromArazzo } from '../arazzo';
import { OpenAPIToolGenerator } from '../generator';
import { lintDocument } from '../lint';
import { dottedNaming } from '../naming-presets';
import { operationTextDiagnostics, readOperationFields } from '../operation-fields';
import type { GenerateOptions, LoadOptions, McpOpenAPITool } from '../types';
import { Validator } from '../validator';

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

  it.each(notText)('reads a response description of %j as absent', async (description, found) => {
    const content = { 'application/json': { schema: { type: 'object' } } };
    const document = documentWith({ responses: { 200: { description, content }, 404: { description: 'None' } } });
    const at = `${PET}/responses/200/description`;
    const finding = wrongType(at, `description must be a string, found ${found}; it is read as absent`);
    for (const validate of [true, false]) {
      const { tool, findings } = await generate(document, { includeAllResponses: false }, { validate });
      expect(tool.outputSchema).toEqual({ type: 'object', 'x-status-code': 200, 'x-content-type': 'application/json' });
      // `null` is an empty one in YAML
      expect(findings).toEqual(description === null ? [] : [finding]);
    }
  });

  it('reports the description of a response once, where it is written, however many operations refer to it', async () => {
    const get = { responses: { 204: { description: 'None' }, 500: { $ref: '#/components/responses/Failed' } } };
    const paths = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`/p${index}`, { get }]));
    const failed = { description: 5 };
    const document = { ...documentWith(), paths, components: { responses: { Failed: failed } } };
    const message = 'description must be a string, found 5; it is read as absent';
    expect((await generate(document)).findings).toEqual([wrongType('/components/responses/Failed/description', message)]);

    const pathItem = { get: { responses: { 204: { description: 'None' }, 500: { $ref: '#/responses/Failed' } } } };
    const { tools, findings } = await generate({
      ...{ swagger: '2.0', info: document.info, host: 'pets.example', schemes: ['https'], responses: { Failed: failed } },
      paths: { '/a': pathItem, '/b': pathItem },
    });
    expect(tools).toHaveLength(2);
    expect(findings).toEqual([wrongType('/responses/Failed/description', message)]);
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

  describe('parameters of a Swagger 2.0 document that are not a list', () => {
    const swagger = (operation: object, pathItem: object = {}) => ({
      swagger: '2.0',
      info: { title: 'Pets', version: '1' },
      host: '127.0.0.1',
      schemes: ['http'],
      paths: {
        '/pets': {
          ...pathItem,
          get: { operationId: 'listPets', responses: { 204: { description: 'None' } }, ...operation },
          post: { operationId: 'addPet', responses: { 204: { description: 'None' } } },
        },
      },
    });
    const run = async (document: object, options: object = { validate: false }) => {
      const generator = await OpenAPIToolGenerator.fromJSON(document, options);
      const names = (await generator.generateTools()).map(({ name }) => name);
      const findings = generator.getDiagnostics().filter(({ code }) => code === 'INVALID_FIELD_TYPE');
      return { generator, names, findings };
    };

    it('make no tool, as the conversion leaves them out', async () => {
      for (const parameters of ['limit', 5, true, { limit: { in: 'query', type: 'integer' } }]) {
        const { generator, names, findings } = await run(swagger({ parameters }));
        expect(names).toEqual(['addPet']);
        expect(findings).toEqual([
          {
            severity: 'warning',
            code: 'INVALID_FIELD_TYPE',
            message: expect.stringMatching(/^parameters must be an array, found .*; the operation makes no tool$/),
            path: '/paths/~1pets/get/parameters',
            document: 'source',
          },
        ]);
        await expect(generator.generateTool('/pets', 'get')).rejects.toThrow('parameters must be an array');
      }
    });

    it('make no tool of any operation of a path item that has them', async () => {
      const { names, findings } = await run(swagger({}, { parameters: { limit: { in: 'query' } } }));
      expect(names).toEqual([]);
      expect(findings).toEqual([expect.objectContaining({ path: '/paths/~1pets/parameters', document: 'source' })]);
    });

    it('are read as absent when they hold nothing', async () => {
      for (const parameters of [null, 0, false, '', {}]) {
        const { names, findings } = await run(swagger({ parameters }, { parameters }));
        expect(names).toEqual(['listPets', 'addPet']);
        expect(findings).toEqual([]);
      }
    });

    it('are found behind the reference of a path item', async () => {
      const document = swagger({ parameters: 'limit' });
      const { names, findings } = await run({
        ...document,
        paths: { '/pets': { $ref: '#/x-items/pets' } },
        'x-items': { pets: document.paths['/pets'] },
      });
      expect(names).toEqual(['addPet']);
      expect(findings).toEqual([expect.objectContaining({ path: '/paths/~1pets/get/parameters' })]);
    });

    it('are refused by validation', async () => {
      await expect(run(swagger({ parameters: 'limit' }), {})).rejects.toThrow('parameters must be an array');
    });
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

    // Once for each generateTools()
    const failed = ['Failed to generate tool for GET /pets/{id}:', reading];
    expect(warn.mock.calls).toEqual([failed, failed]);

    const generator = await OpenAPIToolGenerator.fromJSON(document, { validate: false });
    await expect(generator.generateTool('/pets/{id}', 'get')).rejects.toMatchObject({
      message: reading,
      context: { path: '/pets/{id}', method: 'get', pointer: `${PET}/parameters` },
    });
    expect(warn).toHaveBeenCalledTimes(2);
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
    // As for an operation that has none
    expect(tool.metadata.tags).toBeUndefined();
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

  it('reads the names in a list of scopes that holds other values', async () => {
    const scopes = ['read', { write: 'Write pets', admin: null }, 2024, true, null, {}, ['list', ['deep']]];
    const itself = { toString: 1, itself: { $ref: '#/x-itself' } };
    const document = { ...secured([...scopes, { $ref: '#/x-itself' }]), 'x-itself': itself };
    const { tool, findings } = await generate(document);
    const names = ['read', 'write', 'admin', '2024', 'true', 'list', 'toString', 'itself'];
    expect(tool.metadata.security?.map((requirement) => requirement.scopes)).toEqual([names, []]);
    expect(findings).toEqual([
      wrongType(
        `${PET}/security/0/login`,
        'Each scope of security scheme "login" must be a string, found an object; it is read as the scopes it names',
      ),
    ]);
  });

  it('takes null for an empty list of scopes', async () => {
    const { tool, findings } = await generate(secured(null));
    expect(tool.metadata.security?.map(({ scopes }) => scopes)).toEqual([[], []]);
    expect(findings).toEqual([]);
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
});

// A tool without the requirement would take the credentials that are left for all there are
describe('a Security Requirement that cannot be read', () => {
  const schemes = {
    key: { type: 'apiKey', in: 'header', name: 'X-Key' },
    other: { type: 'apiKey', in: 'query', name: 'api_key' },
  };
  /** A document of `version` whose `GET /pets` has the `security`, and `POST /pets` none of its own */
  const secured = (version: string, security: unknown, { scheme, root }: { scheme?: unknown; root?: object } = {}) => {
    const responses = { 204: { description: 'None' } };
    const paths = {
      '/pets': { get: { operationId: 'listPets', security, responses }, post: { operationId: 'addPet', responses } },
    };
    const info = { title: 'Pets', version: '1' };
    if (version === '2.0') return { swagger: '2.0', info, host: '127.0.0.1', schemes: ['http'], paths, securityDefinitions: schemes, ...root };
    const securitySchemes = { ...schemes, ...(scheme !== undefined && { login: { type: 'http', scheme } }) };
    return { openapi: version, info, servers: [{ url: 'http://127.0.0.1' }], paths, components: { securitySchemes }, ...root };
  };
  const versions = ['2.0', '3.0.3', '3.1.0', '3.2.0'];
  /** Where the requirement `{ [scheme]: value }` can stand, and its index */
  const places: Array<[string, (scheme: string, value: unknown) => unknown[], number]> = [
    ['alone', (scheme, value) => [{ [scheme]: value }], 0],
    ['beside {}', (scheme, value) => [{ [scheme]: value }, {}], 0],
    ['after {}', (scheme, value) => [{}, { [scheme]: value }], 1],
    ['beside another scheme', (scheme, value) => [{ other: [] }, { [scheme]: value }], 1],
    ['combined with another scheme', (scheme, value) => [{ other: [], [scheme]: value }], 0],
    ['combined with another scheme, beside {}', (scheme, value) => [{ [scheme]: value, other: [] }, {}], 0],
    ['beside itself with scopes that can be read', (scheme, value) => [{ [scheme]: value }, { [scheme]: [] }], 0],
    ['combined with a scheme that is not defined, beside {}', (scheme, value) => [{ missing: [], [scheme]: value }, {}], 0],
  ];
  const PETS = '/paths/~1pets/get';
  const read = async (document: object, load: LoadOptions) => {
    const { tools, findings } = await generate(document, { includeSecurityInInput: true }, load);
    return { names: tools.map(({ name }) => name), findings: findings.filter(({ code }) => code !== 'UNRESOLVED_SECURITY_SCHEME') };
  };
  const finding = (path: string, message: string) => ({
    code: 'INVALID_SECURITY_REQUIREMENT',
    path,
    message: `GET /pets: ${message}; the operation makes no tool`,
  });

  describe.each(places)('%s', (_label, requirements, index) => {
    it.each(versions)('makes no tool over its scopes, and the other tools (%s)', async (version) => {
      for (const [scopes, found] of [
        [2024, '2024'],
        [{ read: true }, 'an object'],
      ]) {
        for (const validate of [true, false]) {
          expect(await read(secured(version, requirements('key', scopes)), { validate })).toEqual({
            names: ['addPet'],
            findings: [
              finding(`${PETS}/security/${index}/key`, `the scopes of security scheme "key" must be an array, found ${found}`),
            ],
          });
        }
      }
    });

    // Any scheme it is read as would be a guess at how to sign in
    it.each(versions.slice(1))('makes no tool over the scheme of an http scheme (%s)', async (version) => {
      const kinds: Array<[unknown, string]> = [
        [2024, '2024'],
        [true, 'true'],
        [['basic'], 'an array'],
        [{}, 'an object'],
        [{ name: 'basic' }, 'an object'],
      ];
      for (const [scheme, found] of kinds) {
        for (const validate of [true, false]) {
          const { names, findings } = await read(secured(version, requirements('login', []), { scheme }), { validate });
          expect(names).toEqual(['addPet']);
          const problem =
            'a Security Requirement names scheme "login", which is of the type http, but its scheme ' +
            `(/components/securitySchemes/login/scheme) must be a string, found ${found}`;
          // The one beside itself names it twice
          expect(findings[0]).toEqual(finding(`${PETS}/security/${index}/login`, problem));
          expect(new Set(findings.map(({ code }) => code))).toEqual(new Set(['INVALID_SECURITY_REQUIREMENT']));
        }
      }
    });
  });

  it('names every place, and generateTool throws with the first', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const document = secured('3.1.0', [{ other: 5 }, { key: { a: 1 }, login: [] }], { scheme: 7 });
    const generator = await OpenAPIToolGenerator.fromJSON(document);
    expect((await generator.generateTools()).map(({ name }) => name)).toEqual(['addPet']);
    // One line for the operation, however many places there are
    expect(warn.mock.calls).toEqual([
      [
        'Failed to generate tool for GET /pets:',
        'the scopes of security scheme "other" must be an array, found 5; the operation makes no tool',
      ],
    ]);
    warn.mockRestore();
    expect(generator.getDiagnostics().map(({ severity, path }) => [severity, path])).toEqual([
      ['warning', `${PETS}/security/0/other`],
      ['warning', `${PETS}/security/1/key`],
      ['warning', `${PETS}/security/1/login`],
    ]);
    await expect(generator.generateTool('/pets', 'get')).rejects.toMatchObject({
      name: 'GenerationError',
      message: expect.stringMatching(/^GET \/pets: the scopes of security scheme "other" must be an array, found 5; /),
      context: { path: '/pets', method: 'get', pointer: `${PETS}/security/0/other` },
    });
  });

  it.each(versions)("takes the tools of the operations that rely on the document's own (%s)", async (version) => {
    const document = secured(version, [{ other: [] }], { root: { security: [{ key: { read: true } }, {}] } });
    const { names, findings } = await read(document, {});
    expect(names).toEqual(['listPets']);
    expect(findings).toEqual([
      {
        ...finding('/security/0/key', ''),
        message: 'POST /pets: the scopes of security scheme "key" must be an array, found an object; the operation makes no tool',
      },
    ]);
  });

  it('reads no scopes of a scheme that is not defined: its requirement is dropped', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(secured('3.0.3', [{ missing: { read: true } }, {}]));
    const [tool] = await generator.generateTools();
    expect(tool.name).toBe('listPets');
    expect(tool.metadata.security).toEqual([]);
    expect(generator.getDiagnostics().map(({ code }) => code)).toEqual(['UNRESOLVED_SECURITY_SCHEME']);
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

describe('a specification extension of the Paths Object', () => {
  const responses = { 200: { description: 'OK' } };
  const get = { operationId: 'readShared', summary: 'Read', responses };
  const info = { title: 'Pets', version: '1' };
  const versions = [{ swagger: '2.0', host: 'api.example.com' }, { openapi: '3.0.3' }, { openapi: '3.1.0' }, { openapi: '3.2.0' }];
  const extensions = ['team', 0, null, ['team'], { name: 'team' }, { get, parameters: 'none', servers: 1 }, { $ref: '#/nowhere' }];

  it.each(versions)('is no path in %j, whatever it holds', async (version) => {
    for (const extension of extensions) {
      const document = { ...version, info, paths: { 'x-team': extension, '/pets': { get: { ...get, operationId: 'pets' } } } };
      expect((await new Validator().validate(document)).errors).toBeUndefined();
      expect(JSON.stringify(lintDocument(document as never))).not.toContain('x-team');

      const { tools, findings } = await generate(document, {}, {});
      expect(tools.map(({ name }) => name)).toEqual(['pets']);
      expect(JSON.stringify(findings)).not.toContain('x-team');
      const generator = await OpenAPIToolGenerator.fromJSON(document);
      await expect(generator.generateTool('x-team', 'get')).rejects.toThrow('Operation not found: GET x-team');
    }
  });

  it('leaves a document without another path one without paths', async () => {
    const { valid, warnings } = await new Validator().validate({ openapi: '3.1.0', info, paths: { 'x-team': { get } } });
    expect([valid, warnings?.map(({ code }) => code)]).toEqual([true, ['NO_PATHS', 'NO_SERVERS']]);
  });

  it('keeps any other key without a slash an error', async () => {
    const { errors } = await new Validator().validate({ openapi: '3.1.0', info, paths: { X: {}, 'pets-x-': {}, x: {} } });
    expect(errors?.map(({ code }) => code)).toEqual(['INVALID_PATH_FORMAT', 'INVALID_PATH_FORMAT', 'INVALID_PATH_FORMAT']);
  });

  it('can hold a path item that a path names, which a workflow finds by its operationId', async () => {
    const document = { openapi: '3.1.0', info, servers: [{ url: 'http://127.0.0.1' }], paths: { 'x-item': { get }, '/pets': { $ref: '#/paths/x-item' } } };
    const { tools } = await generate(document, {}, {});
    expect(tools.map(({ name, metadata }) => [name, metadata.path])).toEqual([['readShared', '/pets']]);

    const workflow = (step: object) => ({
      arazzo: '1.0.1',
      info,
      sourceDescriptions: [{ name: 'pets', url: 'https://api.example.com/pets.json', type: 'openapi' }],
      workflows: [{ workflowId: 'read', steps: [{ stepId: 'one', ...step }] }],
    });
    const [tool] = await fromArazzo(workflow({ operationId: 'readShared' }) as never, { sources: { pets: document as never } });
    expect(tool.metadata.workflow?.steps[0]).toMatchObject({ path: '/pets', method: 'get' });

    const byPath = workflow({ operationPath: '{$sourceDescriptions.pets.url}#/paths/x-item/get' });
    await expect(fromArazzo(byPath as never, { sources: { pets: document as never } })).rejects.toThrow('Operation not found: GET x-item');
  });
});
