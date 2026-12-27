import { RequestBuildError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { buildHttpRequest } from '../request-builder';
import type { McpOpenAPITool, ParameterMapper } from '../types';
import { Validator } from '../validator';

function toolFor(path: string, mapper: ParameterMapper[], baseUrl = 'https://api.example.com'): McpOpenAPITool {
  return {
    name: 'tool',
    description: 'tool',
    inputSchema: { type: 'object', properties: {} },
    mapper,
    metadata: { path, method: 'delete', servers: [{ url: baseUrl }] } as McpOpenAPITool['metadata'],
  };
}

const pathParameter = (key: string, style?: string, explode?: boolean): ParameterMapper => ({
  inputKey: key,
  type: 'path',
  key,
  required: true,
  ...(style && { style }),
  ...(explode !== undefined && { explode }),
});

describe('a path value cannot change which resource a request names', () => {
  const memberTool = toolFor('/v1/projects/{projectId}/members/{memberId}', [
    pathParameter('projectId'),
    pathParameter('memberId'),
  ]);

  it.each(['..', '.'])('refuses the dot segment %p', (memberId) => {
    expect(() => buildHttpRequest(memberTool, { projectId: '42', memberId })).toThrow(RequestBuildError);
  });

  it.each(['..;', '..;v=1', '.;', '.;v=1', '..;;', '..;a;b', ';', ';v=1', ';..'])(
    'refuses %p, a dot or empty segment with parameters a server can leave out',
    (memberId) => {
      const refused = /has an empty or dot segment/;
      expect(() => buildHttpRequest(memberTool, { projectId: '42', memberId })).toThrow(refused);
      expect(() => buildHttpRequest(memberTool, { projectId: memberId, memberId: '7' })).toThrow(refused);
    },
  );

  it.each([
    [memberTool, { projectId: '42', memberId: '..' }, 'has an empty or dot segment', 'memberId'],
    [memberTool, { projectId: '', memberId: '42' }, 'has an empty or dot segment', 'projectId'],
    [toolFor('/{a}/b/{memberId}', [pathParameter('a'), pathParameter('memberId')]), { a: '', memberId: '42' }, "must start with a single '/'", 'a'],
    [toolFor('{a}/{memberId}', [pathParameter('a'), pathParameter('memberId')]), { a: '42', memberId: '7' }, "must start with a single '/'", 'a'],
  ])('names the parameter and shows the template, not the values of the others: %#', (tool, input, problem, param) => {
    const build = () => buildHttpRequest(tool, input);

    expect(build).toThrow(
      expect.objectContaining({
        code: 'INVALID_PATH',
        message: expect.stringMatching(new RegExp(`${problem}.*: path parameter '${param}' \\(input key '${param}'\\)$`)),
        context: { template: JSON.stringify(tool.metadata.path), param, inputKey: param, location: 'path' },
      }),
    );
    expect(build).not.toThrow(/42/);
  });

  it('keeps a value with a `;` when a segment stands before it', () => {
    for (const [memberId, sent] of [
      ['a;v=1', 'a%3Bv%3D1'],
      ['a..;', 'a..%3B'],
      ['...;v', '...%3Bv'],
      ['v1;..', 'v1%3B..'],
    ]) {
      const built = buildHttpRequest(memberTool, { projectId: '42', memberId });
      expect(built.url).toBe(`https://api.example.com/v1/projects/42/members/${sent}`);
    }
  });

  it('keeps a matrix parameter, whose segment starts with a `;`', () => {
    const tool = toolFor('/v1/files/{name}', [pathParameter('name', 'matrix')]);
    expect(buildHttpRequest(tool, { name: '..' }).url).toBe('https://api.example.com/v1/files/;name=..');
    expect(buildHttpRequest(tool, { name: ';v=1' }).url).toBe('https://api.example.com/v1/files/;name=%3Bv%3D1');
  });

  it.each<[value: unknown, explode: boolean, sent: (name: string) => string]>([
    ['7', false, (name) => `;${name}=7`],
    [['7', '8'], false, (name) => `;${name}=7,8`],
    [['7', '8'], true, (name) => `;${name}=7;${name}=8`],
    [{ k: '7' }, false, (name) => `;${name}=k,7`],
  ])('encodes the name style matrix writes, so it adds nothing to the path: %j, explode %p', (value, explode, sent) => {
    for (const [name, encoded] of [
      ['a/b?c', 'a%2Fb%3Fc'],
      ['a;b=c#d', 'a%3Bb%3Dc%23d'],
      ['user id', 'user%20id'],
    ]) {
      // The marks of the template that follow stand where the segments of an unencoded name would
      const tool = toolFor(`/{${name}}/};x/};y`, [pathParameter(name, 'matrix', explode)], 'https://api.example.com/v1');
      const { url } = buildHttpRequest(tool, { [name]: value });
      expect(url).toBe(`https://api.example.com/v1/${sent(encoded)}/};x/};y`);
      expect(new URL(url).pathname).toMatch(/^\/v1\//);
    }
  });

  it.each([
    '/files/;v={id}',
    '/files/%3Bv={id}',
    '/files/%3b{id}/notes',
    '/files/.;v={id}',
    '/files/.%3Bv={id}',
    '/files/%2e;v={id}',
    '/files/%2E%3b{id}?raw=1',
  ])('fills %s as it is written: the `;` is of the document, not of a value', (path) => {
    const tool = toolFor(path, [pathParameter('id')]);
    for (const id of ['..', '7']) {
      expect(buildHttpRequest(tool, { id }).url).toBe(`https://api.example.com${path.replaceAll('{id}', id)}`);
    }
  });

  it('refuses a name of style matrix with a dot segment in it, as validation does in the key', () => {
    const tool = toolFor('/{a/../../b}', [pathParameter('a/../../b', 'matrix')]);
    expect(() => buildHttpRequest(tool, { 'a/../../b': '7' })).toThrow(/has an empty or dot segment/);
  });

  it.each(['/files/%3B', '/files/;/notes', '/files/group%2Fname', '/files/...%2Fname', '/files/.;v=1', '/files/.%3Bv=1/notes'])(
    'keeps %s, which has no value',
    (path) => {
      expect(buildHttpRequest(toolFor(path, []), {}).url).toBe(`https://api.example.com${path}`);
    },
  );

  it.each([
    '/files/..;v={id}',
    '/files/..%3Bv={id}',
    '/files/%2e.;v={id}',
    '/files/..%2F{id}',
    '/files/{id}%2f%2E%2e',
    '/files/.%5C{id}',
    '/files/;v=1%2F..%2F{id}',
  ])(
    'refuses %s, which leaves the path',
    (path) => {
      expect(() => buildHttpRequest(toolFor(path, [pathParameter('id')]), { id: '7' })).toThrow(
        /has an empty or dot segment/,
      );
    },
  );

  it.each<[path: string, input: Record<string, unknown>, styles?: Record<string, string>]>([
    ['/files/.{id}', { id: '7' }, { id: 'matrix' }],
    ['/files/.{id}', { id: ';v=1' }],
    ['/files/{id}', { id: ';v=1' }, { id: 'label' }],
    ['/files/{id};v={v}', { id: '.', v: '1' }],
    ['/files/{id};v={v}', { id: '', v: '1' }],
    ['/files/{id}%3Bv={v}', { id: '', v: '1' }],
    ['/files/{id}{v}', { id: '', v: ';1' }],
    ['/files/{id}{v}', { id: '.', v: ';1' }],
    ['/files/{id}{v}', { id: '.', v: '.' }],
    ['/files/{id}{v}', { id: '', v: '1' }, { v: 'matrix' }],
    ['/files/{id}{v}', { id: '.', v: '1' }, { v: 'matrix' }],
  ])('refuses %s with %j %j, whose values leave a segment without a name', (path, input, styles = {}) => {
    const tool = toolFor(
      path,
      Object.keys(input).map((key) => pathParameter(key, styles[key])),
    );
    expect(() => buildHttpRequest(tool, input)).toThrow(/has an empty or dot segment/);
  });

  it('reads the segments of the template right, whatever the names of its parameters hold', () => {
    const tool = toolFor('/{a/b}/;v=1/{id}', [pathParameter('a/b'), pathParameter('id')]);
    expect(buildHttpRequest(tool, { 'a/b': 'x', id: '7' }).url).toBe('https://api.example.com/x/;v=1/7');
    expect(() => buildHttpRequest(tool, { 'a/b': 'x', id: '..' })).toThrow(/has an empty or dot segment/);
    expect(() => buildHttpRequest(tool, { 'a/b': '.', id: '7' })).toThrow(/has an empty or dot segment/);
  });

  it.each(['', []])('refuses a value that removes the segment (%p)', (memberId) => {
    expect(() => buildHttpRequest(memberTool, { projectId: '42', memberId })).toThrow(RequestBuildError);
  });

  it('refuses a label value that composes a dot segment', () => {
    const tool = toolFor('/v1/files/{name}', [pathParameter('name', 'label', true)]);
    expect(() => buildHttpRequest(tool, { name: ['', ''] })).toThrow(RequestBuildError);
  });

  it('keeps values that only look like traversal as one encoded segment', () => {
    const built = buildHttpRequest(memberTool, { projectId: '%2e%2e', memberId: 'a..b' });
    expect(built.url).toBe('https://api.example.com/v1/projects/%252e%252e/members/a..b');
  });

  it('keeps ordinary values, dots inside a value, and a template with a trailing slash', () => {
    expect(buildHttpRequest(memberTool, { projectId: '42', memberId: 'v1.2' }).url).toBe(
      'https://api.example.com/v1/projects/42/members/v1.2',
    );
    const trailing = toolFor('/v1/items/{id}/', [pathParameter('id')]);
    expect(buildHttpRequest(trailing, { id: '7' }).url).toBe('https://api.example.com/v1/items/7/');
    const label = toolFor('/v1/files/{name}', [pathParameter('name', 'label')]);
    expect(buildHttpRequest(label, { name: 'report' }).url).toBe('https://api.example.com/v1/files/.report');
  });

  it('keeps two parameters in one segment when one of them is empty but the segment is not', () => {
    const tool = toolFor('/v1/files/{stem}{extension}', [pathParameter('stem'), pathParameter('extension')]);
    expect(buildHttpRequest(tool, { stem: 'report', extension: '' }).url).toBe('https://api.example.com/v1/files/report');
  });
});

describe('the request path always starts with exactly one slash', () => {
  it('refuses a relative-mode request that would become a network-path reference', () => {
    const tool = toolFor('/{db}/{doc}', [pathParameter('db'), pathParameter('doc')], '');
    expect(() => buildHttpRequest(tool, { db: '', doc: 'evil.example' })).toThrow(RequestBuildError);
  });

  it.each(['//evil.example/collect', '/\\evil.example/collect', '.evil.example/x', '@evil.example/x', 'x'])(
    'refuses the tool path %p with an absolute and with an empty base',
    (path) => {
      for (const baseUrl of ['https://api.example.com', '']) {
        expect(() => buildHttpRequest(toolFor(path, [], baseUrl), {}, { baseUrl })).toThrow(RequestBuildError);
      }
    },
  );

  it('keeps the root path', () => {
    expect(buildHttpRequest(toolFor('/', []), {}).url).toBe('https://api.example.com/');
  });

  it('refuses a literal backslash a template holds, which a URL reads as a separator', () => {
    expect(() => buildHttpRequest(toolFor('/public\\..\\admin', []), {})).toThrow(/holds a backslash/);
  });
});

describe('a path value cannot contain a slash', () => {
  const content = (contentType: string): ParameterMapper => ({ ...pathParameter('id'), serialization: { contentType } });
  /** One path parameter, an input with `text` somewhere in its value, and the path sent when a `/` in it is allowed */
  const shapes: Array<[shape: string, mapper: ParameterMapper, value: (text: string) => unknown, sent: (text: string) => string]> = [
    ['simple', pathParameter('id'), (t) => t, (t) => t],
    ['label', pathParameter('id', 'label'), (t) => t, (t) => `.${t}`],
    ['matrix', pathParameter('id', 'matrix'), (t) => t, (t) => `;id=${t}`],
    ['simple array', pathParameter('id'), (t) => ['x', t], (t) => `x,${t}`],
    ['label array', pathParameter('id', 'label', true), (t) => ['x', t], (t) => `.x.${t}`],
    ['matrix array', pathParameter('id', 'matrix', true), (t) => ['x', t], (t) => `;id=x;id=${t}`],
    ['simple object value', pathParameter('id'), (t) => ({ k: t }), (t) => `k,${t}`],
    ['simple object key', pathParameter('id', 'simple', true), (t) => ({ [t]: 1 }), (t) => `${t}=1`],
    ['label object value', pathParameter('id', 'label'), (t) => ({ k: t }), (t) => `.k,${t}`],
    ['label object key', pathParameter('id', 'label', true), (t) => ({ [t]: 1 }), (t) => `.${t}=1`],
    ['matrix object value', pathParameter('id', 'matrix'), (t) => ({ k: t }), (t) => `;id=k,${t}`],
    ['matrix object key', pathParameter('id', 'matrix', true), (t) => ({ [t]: 1 }), (t) => `;${t}=1`],
    ['text content', content('text/plain'), (t) => t, (t) => t],
    ['JSON content', content('application/json'), (t) => ({ k: t }), (t) => `%7B%22k%22%3A%22${t}%22%7D`],
  ];

  const badSegment = "path parameter 'id' (input key 'id') cannot have an empty, '.' or '..' segment";

  const failure = (build: () => unknown): RequestBuildError => {
    try {
      build();
    } catch (error) {
      expect(error).toBeInstanceOf(RequestBuildError);
      return error as RequestBuildError;
    }
    throw new Error('expected a RequestBuildError');
  };

  it.each(shapes)('%s: refuses / and \\ in the value, named without the value', (_shape, mapper, value) => {
    const tool = toolFor('/items/{id}', [{ ...mapper, inputKey: 'itemId' }]);
    for (const text of ['group/project', 'group\\project']) {
      for (const options of [{}, { allowPathSlashes: false }]) {
        const error = failure(() => buildHttpRequest(tool, { itemId: value(text) }, options));
        expect(error.message).toBe(
          "path parameter 'id' (input key 'itemId') cannot contain '/' or '\\' (allowPathSlashes: true accepts '/' and sends it as %2F)",
        );
        expect(error.context).toEqual({ param: 'id', inputKey: 'itemId', location: 'path' });
      }
    }
  });

  it.each(shapes)('%s: allowPathSlashes sends / as %2F', (_shape, mapper, value, sent) => {
    const tool = toolFor('/items/{id}', [mapper]);
    const build = (text: string) => buildHttpRequest(tool, { id: value(text) }, { allowPathSlashes: true }).url;

    expect(build('group/sub.group/project')).toBe(`https://api.example.com/items/${sent('group%2Fsub.group%2Fproject')}`);
    expect(build('plain')).toBe(`https://api.example.com/items/${sent('plain')}`);
  });

  it.each([
    ...['/', '/a', 'a/', 'a//b', './a', 'a/.', '../a', 'a/..', 'a/../b', 'a/%2e%2E/b', 'a/.%2e', '%2E/a'],
    ...['.', '..', '%2e', '%2e%2E', '.%2e'],
    ...['..;', '..;v=1', 'a/..;/b', 'a/..;v=1', '.;/a', '%2e%2e;', '..%3b', 'a/.%2E%3Bv/b', 'a/;v=1/b', ';v=1/b', 'a/%3bv'],
  ])(
    'allowPathSlashes refuses %p: an empty, . or .. segment, in a value, an item, a property name or a property value',
    (text) => {
      // JSON text puts its own characters around the value, so no segment of it is empty or dots here
      for (const [, mapper, value] of shapes.filter(([shape]) => shape !== 'JSON content')) {
        const tool = toolFor('/items/{id}', [mapper]);
        expect(failure(() => buildHttpRequest(tool, { id: value(text) }, { allowPathSlashes: true })).message).toBe(badSegment);
      }
    },
  );

  it('allowPathSlashes leaves an empty value as it was: refused as a whole, sent as an item', () => {
    const tool = toolFor('/items/{id}', [pathParameter('id')]);
    for (const id of ['', ['']]) {
      expect(() => buildHttpRequest(tool, { id }, { allowPathSlashes: true })).toThrow(/has an empty or dot segment/);
    }
    expect(buildHttpRequest(tool, { id: ['a', ''] }, { allowPathSlashes: true }).url).toBe('https://api.example.com/items/a,');
  });

  it('allowPathSlashes refuses \\, and the message does not offer the option again', () => {
    const tool = toolFor('/items/{id}', [pathParameter('id')]);
    for (const id of ['a\\b', 'a/b\\c', ['x', 'a\\b']]) {
      expect(failure(() => buildHttpRequest(tool, { id }, { allowPathSlashes: true })).message).toBe(
        "path parameter 'id' (input key 'id') cannot contain '\\'",
      );
    }
  });

  it('reads a JSON value as the text it is sent as', () => {
    const tool = toolFor('/items/{id}', [content('application/json')]);
    const build = (id: unknown, allowPathSlashes: boolean) => () => buildHttpRequest(tool, { id }, { allowPathSlashes });

    // JSON writes `"` inside a string as `\"`
    expect(build({ k: 'say "hi"' }, false)).toThrow(/cannot contain '\/' or '\\'/);
    expect(build({ k: 'say "hi"' }, true)).toThrow(/cannot contain '\\'/);
    // the `//` of a URL holds an empty segment
    expect(build({ u: 'https://host/y' }, false)).toThrow(/cannot contain '\/' or '\\'/);
    expect(build({ u: 'https://host/y' }, true)).toThrow(badSegment);
    expect(build({ u: 'host/y' }, true)().url).toBe('https://api.example.com/items/%7B%22u%22%3A%22host%2Fy%22%7D');
  });

  it('reads a form content value as the text it is sent as', () => {
    const form = content('application/x-www-form-urlencoded');
    // A form writes `/` as %2F itself, and as it is in a field with allowReserved
    expect(buildHttpRequest(toolFor('/items/{id}', [form]), { id: { k: 'a/b' } }).url).toBe('https://api.example.com/items/k%3Da%252Fb');
    const reserved = toolFor('/items/{id}', [
      { ...form, serialization: { ...form.serialization, encoding: { k: { allowReserved: true } } } } as ParameterMapper,
    ]);
    expect(() => buildHttpRequest(reserved, { id: { k: 'a/b' } })).toThrow(/cannot contain '\/'/);
    expect(buildHttpRequest(reserved, { id: { k: 'a/b' } }, { allowPathSlashes: true }).url).toBe('https://api.example.com/items/k%3Da%2Fb');
  });

  it('checks a schema default the caller fills in like any other value', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 't', version: '1' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/projects/{id}': {
          get: {
            operationId: 'project',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', default: 'group/project' } }],
            responses: { 200: { description: 'ok' } },
          },
        },
      },
    });
    const [tool] = await generator.generateTools();
    const id = (tool.inputSchema.properties?.['id'] as { default?: unknown }).default;
    expect(id).toBe('group/project');
    expect(() => buildHttpRequest(tool, { id })).toThrow(RequestBuildError);
    expect(buildHttpRequest(tool, { id }, { allowPathSlashes: true }).url).toBe('https://api.example.com/projects/group%2Fproject');
  });

  it('leaves the base URL, the template and every other location alone', () => {
    const tool = toolFor(
      '/v1/items/{id}/notes',
      [
        pathParameter('id'),
        { inputKey: 'q', type: 'query', key: 'q' },
        { inputKey: 'h', type: 'header', key: 'X-Ref' },
        { inputKey: 'c', type: 'cookie', key: 'c' },
        { inputKey: 'body', type: 'body', key: 'body', wholeBody: true, serialization: { contentType: 'application/json' } },
      ],
      'https://api.example.com/base/path',
    );
    const built = buildHttpRequest(tool, { id: '7', q: 'a/b\\c', h: 'a/b\\c', c: 'a/b', body: ['a/b\\c'] });

    expect(built.url).toBe('https://api.example.com/base/path/v1/items/7/notes?q=a%2Fb%5Cc');
    expect(built.headers['X-Ref']).toBe('a/b\\c');
    expect(built.cookies).toEqual({ c: 'a/b' });
    expect(built.body).toBe('["a/b\\\\c"]');
  });
});

describe('the validator refuses path keys that are not path templates', () => {
  const document = (path: string) => ({
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    paths: { [path]: { get: { responses: { 200: { description: 'ok' } } } } },
  });

  it.each([
    '//evil.example/collect',
    '/a//b',
    '/\\evil.example',
    '/public/../admin',
    '/public/./admin',
    '/public/%2e%2e/admin',
    '/public/%2E/admin',
    '/a/{id',
    '/a/id}',
    '/a/{}',
    // URL parsers drop tabs and line breaks, and the spaces and control characters at the end
    '/\t/evil.example/collect',
    '/\n\r/evil.example/collect',
    '/public/.\t./admin',
    '/public/.%\n2e/admin',
    '/public/%2e\r%2e/admin',
    '/public/.. ',
    '/public/..\t',
    '/public/..\u0000\u001f ',
    '/public/..#x',
    '/public/..?x=1',
  ])('%j', async (path) => {
    const result = await new Validator().validate(document(path));
    expect(result.valid).toBe(false);
    expect(result.errors?.map((error) => error.code)).toContain('INVALID_PATH_FORMAT');
  });

  it('says what a path with a tab is sent as', async () => {
    const { errors } = await new Validator().validate(document('/\t/evil.example/collect'));
    expect(errors?.[0].message).toBe(
      'Path /\\u0009/evil.example/collect is sent as //evil.example/collect, which has an empty segment (`//`)',
    );
  });

  it.each([
    '/',
    '/users/',
    '/a/{id}',
    '/a/{id}.{format}',
    '/v1.2/items',
    '/a/..b',
    '/a/b..',
    '/a\tb',
    '/a ',
    '/a?x=1',
    '/a#b/c',
    '/a/{x\ty}',
  ])('accepts %j', async (path) => {
    const result = await new Validator().validate(document(path));
    expect(result.errors?.map((error) => error.code) ?? []).not.toContain('INVALID_PATH_FORMAT');
  });

  it.each([
    '//evil.example/collect',
    '/\t/evil.example/collect',
    '/\n\r/evil.example/collect',
    '/public/.\t./admin',
    '/public/%2e\r%2e/admin',
    '/public/.. ',
    '/public/..\u0000\u001f',
    '/public/..#x',
  ])('a generated tool for %j cannot be built either (validate: false)', async (path) => {
    const generator = await OpenAPIToolGenerator.fromJSON(document(path), { validate: false });
    const [tool] = await generator.generateTools({});
    for (const baseUrl of ['', 'https://api.example.com/tenant-1']) {
      expect(() => buildHttpRequest(tool, {}, { baseUrl })).toThrow(expect.objectContaining({ code: 'INVALID_PATH' }));
    }
  });

  it.each([
    ['/a\tb\n', '/ab'],
    ['/a \u0001 ', '/a'],
    ['/a b', '/a b'],
    ['/a\u0001/b', '/a\u0001/b'],
    ['/a \t?x=1', '/a%20?x=1'],
    ['/a \u0001?x=1', '/a%20%01?x=1'],
    ['/a?x=1 ', '/a?x=1'],
    ['/a?x=1 #b', '/a?x=1%20'],
    ['/a #b', '/a%20'],
    ['/a ? ', '/a%20'],
    // No `..`: the space is a part of the segment
    ['/public/.. #x', '/public/..%20'],
    ['/public/..\u001f?x=1', '/public/..%1F?x=1'],
    ['/.%\t2e', '/.%2e'],
    ['/a%\tzz', '/a%25zz'],
  ])('the request for %j goes to %j, as a URL parser reads it', async (path, sent) => {
    const tool = toolFor(path, []);
    const build = () => buildHttpRequest(tool, {}, { baseUrl: 'https://api.example.com' }).url;
    if (sent.includes('.%2e')) return expect(build).toThrow(RequestBuildError);
    expect(build()).toBe(`https://api.example.com${sent}`);
    // The parser keeps a `%` that begins no escape, and the `?` of an empty query
    const read = new URL(`https://api.example.com${path}`);
    read.hash = '';
    if (!sent.includes('%25')) expect(new URL(build()).href).toBe(read.href.replace(/\?$/, ''));
  });

  it('a tab in the name of a template expression is a part of the name', () => {
    const tool = toolFor('/a/{x\ty}', [pathParameter('x\ty')]);
    expect(buildHttpRequest(tool, { 'x\ty': '7' }, { baseUrl: '' }).url).toBe('/a/7');
  });
});
