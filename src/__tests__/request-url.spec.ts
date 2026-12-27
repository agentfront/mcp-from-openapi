/**
 * What of a document's own URL texts a request sends: the server URL (or `baseUrl`) and the key of the path, with the
 * query, the fragment and the `%` a document can write in it.
 */
import { buildHttpRequest } from '../request-builder';
import { OpenAPIToolGenerator } from '../generator';
import type { RequestBuildError } from '../errors';
import type { McpOpenAPITool, ParameterMapper } from '../types';

const query = (key: string, more: Partial<ParameterMapper> = {}): ParameterMapper => ({
  inputKey: key,
  type: 'query',
  key,
  ...more,
});
const credential = (key: string): ParameterMapper => ({
  inputKey: 'cred',
  type: 'query',
  key,
  security: { scheme: 'keyScheme', type: 'apiKey' },
});

function toolAt(path: string, mapper: ParameterMapper[] = []): McpOpenAPITool {
  return {
    name: 't',
    description: 't',
    inputSchema: { type: 'object' },
    mapper,
    metadata: { path, method: 'get', servers: [{ url: 'https://api.test/v1/' }] },
  };
}

function refusal(build: () => unknown): RequestBuildError {
  try {
    build();
  } catch (error) {
    return error as RequestBuildError;
  }
  throw new Error('the request was built');
}

describe('a query in the key of a path', () => {
  const urlOf = (path: string, mapper: ParameterMapper[] = [], input = {}) =>
    buildHttpRequest(toolAt(path, mapper), input).url;

  it('is sent as the document wrote it, and the inputs follow it', () => {
    expect(urlOf('/feed?format=json&v=2')).toBe('https://api.test/v1/feed?format=json&v=2');
    expect(urlOf('/feed?format=json', [query('q')], { q: 'a b' })).toBe('https://api.test/v1/feed?format=json&q=a%20b');
    expect(urlOf('/bucket?acl', [query('q')], { q: 1 })).toBe('https://api.test/v1/bucket?acl&q=1');
    expect(urlOf('/a?u=x?y+z%20', [query('q')], {})).toBe('https://api.test/v1/a?u=x?y+z%20');
  });

  it('is in `query`, as a server reads it, before the inputs', () => {
    const built = buildHttpRequest(toolAt('/a?x=1%202&x=b+c&y', [query('q')]), { q: 'z' });

    expect(built.query).toEqual({ x: ['1 2', 'b c'], y: [''], q: ['z'] });
  });

  it('adds nothing where it is empty', () => {
    expect(urlOf('/a?')).toBe('https://api.test/v1/a');
    expect(urlOf('/a?', [query('q')], { q: 1 })).toBe('https://api.test/v1/a?q=1');
  });

  it('can hold a path parameter', () => {
    const id: ParameterMapper = { inputKey: 'id', type: 'path', key: 'id', required: true };

    expect(urlOf('/a/{id}?ref={id}', [id], { id: '$& 1' })).toBe('https://api.test/v1/a/%24%26%201?ref=%24%26%201');
    expect(refusal(() => urlOf('/a?ref={id}'))).toMatchObject({
      code: 'UNRESOLVED_PATH_PARAMETER',
      message: "Unresolved path parameters remain in 'ref={id}'",
    });
  });

  it('is shown as the document writes it where a parameter has no value, with the names of those', () => {
    const one: ParameterMapper = { inputKey: 'one', type: 'path', key: 'one', required: false };

    expect(refusal(() => urlOf('/a/{one}/{two}?x=1&ref={three}&of={one}', [one], { one: 'value' }))).toMatchObject({
      code: 'UNRESOLVED_PATH_PARAMETER',
      message: "Unresolved path parameters remain in '/a/{one}/{two}?x=1&ref={three}&of={one}': '{two}', '{three}'",
      context: { path: '/a/{one}/{two}?x=1&ref={three}&of={one}' },
    });
  });

  it('reads a `&`, a `=` or a `?` in an expression as a part of the name', () => {
    const named = (key: string): ParameterMapper => ({ inputKey: key, type: 'path', key, required: true });
    const mapper = [named('a&b'), named('c=d'), named('e?f')];
    const input = { 'a&b': 'v&w', 'c=d': 'x', 'e?f': 'y' };

    expect(urlOf('/a/{e?f}?{a&b}=1&{c=d}=2&z={a&b}', mapper, input)).toBe('https://api.test/v1/a/y?v%26w=1&x=2&z=v%26w');
    expect(refusal(() => urlOf('/a?{a&b}=1&q=2', [...mapper, query('q')], { ...input, 'a&b': 'q' })).code).toBe(
      'RESERVED_NAME',
    );
  });

  it('writes an apostrophe of the input as `%27`, as a URL parser does, and leaves one of the document', () => {
    const id: ParameterMapper = { inputKey: 'id', type: 'path', key: 'id', required: true };
    const url = urlOf("/a/{id}?of='x'&ref={id}", [id, query('q'), query("o'")], { id: "b'c", q: "it's", "o'": 1 });

    expect(url).toBe("https://api.test/v1/a/b'c?of='x'&ref=b%27c&q=it%27s&o%27=1");
    expect(new URL(url).searchParams.get('q')).toBe("it's");
  });

  it('gives way to a parameter of its name that has a value, and stays where it has none', () => {
    const tool = [query('format'), query('q')];

    expect(urlOf('/feed?format=json&v=2', tool, { format: 'xml', q: 1 })).toBe(
      'https://api.test/v1/feed?v=2&format=xml&q=1',
    );
    expect(urlOf('/feed?format=json&v=2', tool, { q: 1 })).toBe('https://api.test/v1/feed?format=json&v=2&q=1');
    expect(urlOf('/feed?for%6Dat=json', tool, { format: 'xml' })).toBe('https://api.test/v1/feed?format=xml');
    expect(buildHttpRequest(toolAt('/feed?format=json', tool), { format: 'xml' }).query).toEqual({ format: ['xml'] });
  });

  it('gives way to a credential of its name, so the request has the credential once', () => {
    const tool = [credential('api_key')];

    expect(urlOf('/feed?api_key=demo&v=2', tool, { cred: 'real' })).toBe('https://api.test/v1/feed?v=2&api_key=real');
    expect(urlOf('/feed?api_key=demo&v=2', tool, {})).toBe('https://api.test/v1/feed?api_key=demo&v=2');
  });

  it.each([
    ['an exploded object', query('o', { style: 'form', explode: true }), { o: { action: 'x' } }, 'action'],
    ['an exploded object, a dot for `_`', query('o', { explode: true }), { o: { 'user.id': 'x' } }, 'user.id'],
    ['an exploded object, a bracket', query('o', { explode: true }), { o: { 'action[]': 'x' } }, 'action[]'],
    [
      'a whole query',
      query('o', { wholeQuery: true, serialization: { contentType: 'application/x-www-form-urlencoded' } }),
      { o: { action: 'x' } },
      'action',
    ],
  ])('has names the input of %s cannot take', (_label, entry, input, name) => {
    const error = refusal(() => urlOf('/a?action=list&user_id=1', [entry], input));

    expect(error.code).toBe('RESERVED_NAME');
    expect(error.message).toBe(
      `The input of query parameter 'o' (input key 'o') names the query parameter '${name}', which the path of this tool has a value for`,
    );
    expect(error.context).toEqual({ param: 'o', inputKey: 'o', location: 'query', name });
  });

  describe('with a path parameter as a name', () => {
    const field: ParameterMapper = { inputKey: 'field', type: 'path', key: 'field', required: true };

    it('is sent with the name the input gives', () => {
      const tool = [field, query('q'), query('o', { explode: true })];

      expect(urlOf('/feed?{field}=1&v=2', tool, { field: 'a b', q: 3 })).toBe(
        'https://api.test/v1/feed?a%20b=1&v=2&q=3',
      );
      // Another input can choose the same name: neither is one the tool reserves
      expect(urlOf('/feed?{field}=1&v=2', tool, { field: 'x', o: { x: 5, y: 6 } })).toBe(
        'https://api.test/v1/feed?x=1&v=2&x=5&y=6',
      );
      expect(urlOf('/feed?q=1&{field}=1', tool, { field: 'x', q: 3, o: { x: 5 } })).toBe(
        'https://api.test/v1/feed?x=1&q=3&x=5',
      );
    });

    it.each([
      ['api_key', "reserves for the credential of security scheme 'keyScheme'"],
      ['API.KEY', "reserves for the credential of security scheme 'keyScheme'"],
      ['api_key[]', "reserves for the credential of security scheme 'keyScheme'"],
      ['q', "reserves for the query parameter 'q' (input key 'q')"],
    ])('cannot be given the name %s of another entry of the tool, with and without a value', (name, reason) => {
      for (const more of [{ cred: 'real', q: 1 }, {}]) {
        const error = refusal(() =>
          urlOf('/feed?v=2&{field}=x', [field, credential('api_key'), query('q')], { field: name, ...more }),
        );

        expect(error.code).toBe('RESERVED_NAME');
        expect(error.message).toBe(
          `The input of path parameter 'field' (input key 'field') names the query parameter '${name}', which this tool ${reason}`,
        );
      }
    });

    it('cannot be given the name of another pair of the path key', () => {
      const error = refusal(() => urlOf('/feed?action=list&{field}=x', [field], { field: 'action' }));

      expect(error.code).toBe('RESERVED_NAME');
      expect(error.context).toEqual({ param: 'field', inputKey: 'field', location: 'path', name: 'action' });
    });

    it('is a name also in an object: `{o}` is `api_key=x`', () => {
      const object: ParameterMapper = { inputKey: 'o', type: 'path', key: 'o', explode: true };

      expect(urlOf('/feed?{o}', [object], { o: { a: 1 } })).toBe('https://api.test/v1/feed?a=1');
      expect(refusal(() => urlOf('/feed?{o}', [object, credential('api_key')], { o: { api_key: 'x' } })).code).toBe(
        'RESERVED_NAME',
      );
    });
  });

  it('stands before a whole query that is a form, and is refused beside one that is one value', () => {
    const whole = (contentType: string) => query('o', { wholeQuery: true, serialization: { contentType } });

    expect(urlOf('/a?x=1', [whole('application/x-www-form-urlencoded')], { o: { b: 2 } })).toBe(
      'https://api.test/v1/a?x=1&b=2',
    );
    expect(refusal(() => urlOf('/a?x=1', [whole('application/json')], { o: { b: 2 } }))).toMatchObject({
      code: 'WHOLE_QUERY_CONFLICT',
      message:
        "The query in the path of this tool cannot be combined with whole-query parameter 'o', which is serialized as application/json, one value without name=value pairs",
    });
  });
});

describe('a fragment in the key of a path', () => {
  it('is not sent: a document uses it to tell two operations of one path apart', async () => {
    const response = { responses: { '200': { description: 'ok' } } };
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.4',
      info: { title: 't', version: '1' },
      servers: [{ url: 'https://api.test' }],
      paths: {
        '/{bucket}': { get: { operationId: 'list', parameters: [bucket], ...response } },
        '/{bucket}#acl': {
          get: {
            operationId: 'acl',
            parameters: [bucket, { name: 'acl', in: 'query', required: true, schema: { type: 'boolean' } }],
            ...response,
          },
        },
      },
    });
    const [list, acl] = await generator.generateTools();

    expect(buildHttpRequest(list, { bucket: 'b' }).url).toBe('https://api.test/b');
    expect(buildHttpRequest(acl, { bucket: 'b', acl: true }).url).toBe('https://api.test/b?acl=true');
  });
  const bucket = { name: 'bucket', in: 'path', required: true, schema: { type: 'string' } };

  it('ends the query, also where it holds a `?`', () => {
    expect(buildHttpRequest(toolAt('/a?x=1#b?c'), {}).url).toBe('https://api.test/v1/a?x=1');
    expect(buildHttpRequest(toolAt('/a#b?x=1', [query('q')]), { q: 1 }).url).toBe('https://api.test/v1/a?q=1');
  });
});

describe('a name in the key of a path', () => {
  it('is no query and no fragment, whatever it holds', () => {
    const entries = ['a?b', 'c#d', '50%'].map((key): ParameterMapper => ({
      inputKey: key,
      type: 'path',
      key,
      required: true,
    }));
    const built = buildHttpRequest(toolAt('/{a?b}/{c#d}/{50%}', entries), { 'a?b': 1, 'c#d': 2, '50%': 3 });

    expect(built.url).toBe('https://api.test/v1/1/2/3');
  });
});

describe('a % in the key of a path', () => {
  it.each([
    ['/100%', '/100%25'],
    ['/100%/x', '/100%25/x'],
    ['/a%2', '/a%252'],
    ['/a%zz%41', '/a%25zz%41'],
    ['/a%20b%2Fc%c3%a9', '/a%20b%2Fc%c3%a9'],
    ['/a?x=5%&y=%20', '/a?x=5%25&y=%20'],
  ])('%s goes out as %s: one that begins no escape is %%25', (path, sent) => {
    expect(buildHttpRequest(toolAt(path), {}).url).toBe(`https://api.test/v1${sent}`);
  });
});

describe('the base URL', () => {
  const refusedFor = (part: string, shown: string) => ({
    code: 'INVALID_BASE_URL',
    message: `Base URL '${shown}' must not have a ${part}: the path of the operation is added to its end`,
    context: { baseUrl: shown },
  });

  it('is refused with a query when it is a server URL of the document', () => {
    const tool = toolAt('/a');

    tool.metadata.servers = [{ url: 'https://api.test/v1?key=k1' }];
    expect(refusal(() => buildHttpRequest(tool, {}))).toMatchObject(refusedFor('query', 'https://api.test/v1'));
    tool.metadata.servers = [{ url: 'https://{host}', variables: { host: { default: 'api.test/?url=' } } }];
    expect(refusal(() => buildHttpRequest(tool, {}))).toMatchObject(refusedFor('query', 'https://api.test/'));
  });

  it.each([
    ['https://api.test/v1/#top', 'https://api.test/v1/'],
    ['https://api.test#a?b', 'https://api.test'],
    ['https://proxy.test/?url=#a', 'https://proxy.test/'],
  ])('is refused with a fragment, as `baseUrl` and as the server URL: %s', (url, shown) => {
    const tool = toolAt('/a');
    tool.metadata.servers = [{ url }];

    expect(refusal(() => buildHttpRequest(toolAt('/a'), {}, { baseUrl: url }))).toMatchObject(
      refusedFor('fragment', shown),
    );
    expect(refusal(() => buildHttpRequest(tool, {})).code).toBe('INVALID_BASE_URL');
  });

  describe('as a `baseUrl` with a query', () => {
    const urlOf = (baseUrl: string, mapper: ParameterMapper[], input: object) =>
      buildHttpRequest(toolAt('/items', mapper), input, { baseUrl }).url;

    // What 2.11.3 sends
    it.each([
      ['https://proxy.test/?url=', {}, 'https://proxy.test/?url=/items'],
      [
        'https://proxy.test/?url=https://api.test/v1/',
        { q: 'a b' },
        'https://proxy.test/?url=https://api.test/v1/items?q=a%20b',
      ],
      ['https://proxy.test/?https://api.test', { q: 1, r: 2 }, 'https://proxy.test/?https://api.test/items?q=1&r=2'],
      ['https://api.test/v1?key=k1', { q: 1 }, 'https://api.test/v1?key=k1/items?q=1'],
    ])('has the path and the query of the request behind it: %s with %j', (baseUrl, input, url) => {
      expect(urlOf(baseUrl, [query('q'), query('r')], input)).toBe(url);
    });

    it('has a credential and an input of a name it has behind it too', () => {
      const base = 'https://proxy.test/?api_key=k1&url=https://api.test';

      expect(urlOf(base, [credential('api_key')], { cred: 'real' })).toBe(`${base}/items?api_key=real`);
      expect(urlOf(base, [query('api_key')], { api_key: 'x' })).toBe(`${base}/items?api_key=x`);
    });

    it('has names the input cannot choose', () => {
      const base = 'https://proxy.test/?api_key=k1&url=https://api.test';
      const object = query('o', { explode: true });

      expect(urlOf(base, [object], { o: { a: 1 } })).toBe(`${base}/items?a=1`);
      for (const name of ['api_key', 'api.key', 'url', 'url[]']) {
        const error = refusal(() => urlOf(base, [object], { o: { a: 1, [name]: 'x' } }));

        expect(error.code).toBe('RESERVED_NAME');
        expect(error.message).toBe(
          `The input of query parameter 'o' (input key 'o') names the query parameter '${name}', which the base URL has a value for`,
        );
      }
      // A credential of the tool stays its own, whatever the base has
      expect(
        refusal(() => urlOf('https://proxy.test/?url=', [object, credential('api_key')], { o: { api_key: 'x' } }))
          .message,
      ).toContain('reserves for the credential of security scheme');
      for (const name of ['API_KEY', 'Url[a]']) {
        expect(refusal(() => urlOf(base, [object], { o: { [name]: 'x' } })).message).toContain('which the base URL has a value for');
      }
    });

    it('has each of its names once: a request that adds a parameter of one is refused', () => {
      const base = 'https://proxy.test/?api_key=k1&url=https://api.test';
      const build = (path: string, mapper: ParameterMapper[], input: object) => () =>
        buildHttpRequest(toolAt(path, mapper), input as Record<string, unknown>, { baseUrl: base });
      const [q, url] = [query('q'), query('Url')];

      for (const path of ['/items&url=a', '/items?a=1&api_key=2', '/items?a=1&%75rl[]=2', '/items;url=a']) {
        expect(refusal(build(path, [], {}))).toMatchObject({
          code: 'RESERVED_NAME',
          message: 'The path or a value of this tool adds a second parameter to the query of the base URL under a name it has',
          context: { location: 'path' },
        });
      }
      expect(refusal(build('/items', [q, url], { q: 1, Url: 2 }))).toMatchObject({
        code: 'RESERVED_NAME',
        message: "The query parameter 'Url' of this tool adds a second parameter to the query of the base URL under a name it has",
        context: { location: 'query', param: 'Url' },
      });
      expect(refusal(build('/items?a=1', [credential('api_key')], { cred: 'real' })).code).toBe('RESERVED_NAME');
      // Behind the first `?` it is a part of the address the proxy is given
      expect(build('/items', [q, url], { q: undefined, Url: 2 })().url).toBe(`${base}/items?Url=2`);
      expect(build('/items&page=2', [q], { q: 1 })().url).toBe(`${base}/items&page=2?q=1`);
    });
  });

  describe('from `LoadOptions.baseUrl`', () => {
    const get = {
      operationId: 'get',
      parameters: [{ name: 'q', in: 'query', schema: {} }],
      responses: { 200: { description: 'ok' } },
    };
    const documentWith = (rest: object = {}) => ({
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: { '/items': { get } },
      ...rest,
    });
    const toolOf = async (document: object, baseUrl?: string) => {
      const generator = await OpenAPIToolGenerator.fromJSON(document, { baseUrl });
      const [tool] = await generator.generateTools();
      return { tool, generator };
    };
    const servers = [{ url: 'https://{host}/v1', variables: { host: { default: 'h.test' } } }, { url: '/relative' }];
    const proxy = 'https://proxy.test/?key=k1&url=https://api.test';

    it.each([
      ['a document with servers', documentWith({ servers })],
      ['one without', documentWith()],
    ])('can have a query, as a `baseUrl` of the request can: %s', async (_name, document) => {
      const { tool, generator } = await toolOf(document, proxy);

      // A host can keep its tools as JSON
      for (const kept of [tool, JSON.parse(JSON.stringify(tool)) as McpOpenAPITool]) {
        expect(kept.metadata.servers?.every(({ url, fromBaseUrl }) => url === proxy && fromBaseUrl)).toBe(true);
        expect(buildHttpRequest(kept, { q: 1 }).url).toBe(`${proxy}/items?q=1`);
        expect(buildHttpRequest(kept, { q: 1 }).url).toBe(buildHttpRequest(kept, { q: 1 }, { baseUrl: proxy }).url);
      }
      // No warning about a URL the document does not have
      const { warnings = [] } = await generator.validate();
      for (const found of [warnings, generator.getDiagnostics()]) {
        expect(found.map(({ code }) => code)).not.toContain('INVALID_SERVER_URL');
      }
    });

    it('is as strict in all else', async () => {
      const codeOf = async (baseUrl: string) => {
        const { tool } = await toolOf(documentWith(), baseUrl);
        return refusal(() => buildHttpRequest(tool, {})).code;
      };
      for (const url of [
        'https://proxy.test/?url=#a',
        'https://api.test/#a?b',
        'https://?url=',
        'ftp://h.test/?url=',
      ]) {
        expect([url, await codeOf(url)]).toEqual([url, 'INVALID_BASE_URL']);
      }
      expect(await codeOf('https://h.test/{v}?url=')).toBe('UNRESOLVED_SERVER_VARIABLE');

      const { tool } = await toolOf(documentWith(), proxy);
      tool.mapper = [query('o', { explode: true }), credential('api_key')];
      for (const name of ['key', 'api_key']) {
        expect(refusal(() => buildHttpRequest(tool, { o: { [name]: 'x' } })).code).toBe('RESERVED_NAME');
      }
    });

    it('leaves a tool as it was without a query', async () => {
      for (const baseUrl of [undefined, 'https://h.test/v1', 'https://h.test/#a?b']) {
        const { tool } = await toolOf(documentWith({ servers }), baseUrl);
        expect(JSON.stringify(tool)).not.toContain('fromBaseUrl');
      }
    });

    const marked = [{ url: 'https://h.test/v1?key=k', fromBaseUrl: true, 'x-fromBaseUrl': true }];
    const places: Array<[string, (servers: object) => object]> = [
      ['the document', (field) => ({ ...field, paths: { '/items': { get } } })],
      ['a path item', (field) => ({ paths: { '/items': { ...field, get } } })],
      ['an operation', (field) => ({ paths: { '/items': { get: { ...get, ...field } } } })],
    ];
    describe.each(places)('is not what %s says it is', (_name, place) => {
      it.each(['3.0.4', '3.1.1', '3.2.0'])('in OpenAPI %s', async (openapi) => {
        const document = documentWith({ openapi, ...place({ servers: marked }) });

        for (const baseUrl of [undefined, 'https://h.test/v1']) {
          const { tool } = await toolOf(document, baseUrl);
          expect(JSON.stringify(tool)).not.toContain('fromBaseUrl');
          if (baseUrl === undefined) {
            expect(refusal(() => buildHttpRequest(tool, {}))).toMatchObject(refusedFor('query', 'https://h.test/v1'));
          }
        }
      });

      it('in Swagger 2.0, which has no servers', async () => {
        const swagger = {
          swagger: '2.0',
          info: { title: 't', version: '1' },
          host: 'h.test',
          basePath: '/v1',
          schemes: ['https'],
          fromBaseUrl: true,
        };
        const field = { servers: marked, fromBaseUrl: true };
        const { tool } = await toolOf(
          JSON.parse(JSON.stringify({ ...swagger, ...place(field) }).replace('"schema":{}', '"type":"string"')),
        );

        expect(tool.metadata.servers).toEqual([{ url: 'https://h.test/v1' }]);
        expect(buildHttpRequest(tool, {}).url).toBe('https://h.test/v1/items');
      });
    });
  });

  it.each(['https://', 'HTTP:///', 'https:///\\', 'https://\t/\n', 'https:///?url='])(
    '%j has no host and is refused',
    (url) => {
      const tool = toolAt('/{id}/x', [{ inputKey: 'id', type: 'path', key: 'id' }]);

      expect(refusal(() => buildHttpRequest(tool, { id: 'a' }, { baseUrl: url }))).toMatchObject({
        code: 'INVALID_BASE_URL',
        message: expect.stringMatching(/ has no host$/),
      });
    },
  );

  it('has a host when a server variable gives it one', () => {
    const tool = toolAt('/a');
    const serverWith = (host: string) => [{ url: 'https://{host}', variables: { host: { default: host } } }];

    tool.metadata.servers = serverWith('api.test');
    expect(buildHttpRequest(tool, {}).url).toBe('https://api.test/a');
    tool.metadata.servers = serverWith('');
    expect(refusal(() => buildHttpRequest(tool, {}))).toMatchObject({
      message: "Base URL 'https://' has no host",
      context: { baseUrl: 'https://' },
    });
  });

  it.each([
    ['https://us:s3cr3t@{host}/v1', 'https://***@{host}/v1'],
    ['https://us:s3cr3t@api.test/v1?key=s3cr3t#a', 'https://***@api.test/v1'],
    ['https://us:s3cr3t@api.test/v1#s3cr3t', 'https://***@api.test/v1'],
    ['//us:s3cr3t@api.test/v1', '//***@api.test/v1'],
    ['ftp://us:s3cr3t@api.test', 'ftp://***@api.test'],
    // No scheme, or a password that ends the host for a URL parser
    ['us:s3cr3t@api.test/v1', '***'],
    ['https://us:s3cr3t?#x@api.test', 'https://***'],
    ['https://us:s3cr3t/{x}@api.test', 'https://***'],
    ['https://api.test/v1?key=a@s3cr3t#', 'https://***'],
  ])('an error about %s shows %s', (url, shown) => {
    const { code, message, context } = refusal(() => buildHttpRequest(toolAt('/a'), {}, { baseUrl: url }));

    expect(['INVALID_BASE_URL', 'UNRESOLVED_SERVER_VARIABLE']).toContain(code);
    expect(message).toContain(`'${shown}'`);
    expect(message).not.toContain('s3cr3t');
    expect(context).toEqual({ baseUrl: shown });
  });

  it('keeps a user name and a password in the URL of the request', () => {
    expect(buildHttpRequest(toolAt('/a'), {}, { baseUrl: 'https://us:pw@api.test/v1/' }).url).toBe(
      'https://us:pw@api.test/v1/a',
    );
  });

  it('gets the default of a server variable as it is written', () => {
    const tool = toolAt('/a');
    tool.metadata.servers = [
      { url: 'https://api.test/{base}/{base}', variables: { base: { default: "$&-$1-$$-$'" } } },
    ];

    expect(buildHttpRequest(tool, {}).url).toBe("https://api.test/$&-$1-$$-$'/$&-$1-$$-$'/a");
  });

  it('gets the default of a variable that another default names', () => {
    const tool = toolAt('/a');
    tool.metadata.servers = [
      {
        url: 'https://{host}/{v}',
        variables: { host: { default: '{region}.api.test' }, region: { default: 'eu' }, v: { default: 'v1' } },
      },
    ];

    expect(buildHttpRequest(tool, {}).url).toBe('https://eu.api.test/v1/a');
  });

  it('is refused with a variable that has no text as a default, which stays in it', () => {
    const tool = toolAt('/a');
    for (const without of [{ enum: ['v1'] }, { default: 1 }, null]) {
      tool.metadata.servers = [
        { url: 'https://{host}.test/{v}', variables: { v: without, host: { default: 'api' } } as never },
      ];

      const { code, message } = refusal(() => buildHttpRequest(tool, {}));
      expect(code).toBe('UNRESOLVED_SERVER_VARIABLE');
      expect(message).toContain("'https://api.test/{v}'");
    }
  });

  it('is refused when the defaults of its variables make it longer than 65,536 characters', () => {
    const withServer = (url: string, defaults: Record<string, string>) => {
      const tool = toolAt('/a');
      const variables = Object.fromEntries(Object.entries(defaults).map(([name, value]) => [name, { default: value }]));
      tool.metadata.servers = [{ url, variables }];
      return tool;
    };
    const host = 'https://h.test/';
    const start = 'https://us:s3cr3t@h.test/';
    const longest = 'x'.repeat(65_536 - host.length);

    expect(buildHttpRequest(withServer(`${host}{v}`, { v: longest }), {}).url).toBe(`${host}${longest}/a`);
    for (const tool of [
      withServer(`${start}{v}`, { v: `${longest}x` }),
      // Every default names the next variable twice: 2^40 characters
      withServer(
        `${start}{v0}`,
        Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`v${i}`, `{v${i + 1}}{v${i + 1}}`])),
      ),
      withServer(start + '{v}'.repeat(300_000), { v: 'x'.repeat(300_000) }),
    ]) {
      const { code, message, context } = refusal(() => buildHttpRequest(tool, {}));
      expect([code, message]).toEqual([
        'INVALID_BASE_URL',
        'The defaults of its variables make the server URL longer than 65536 characters; pass an explicit baseUrl',
      ]);
      expect(JSON.stringify(context)).not.toContain('s3cr3t');
      expect(buildHttpRequest(tool, {}, { baseUrl: 'https://h.test' }).url).toBe('https://h.test/a');
    }
    // A long URL no default is put into is the one the document wrote
    expect(buildHttpRequest(withServer(host + 'x'.repeat(70_000), { v: 'y' }), {}).url).toHaveLength(host.length + 70_002);
  });

  it('has the default of each variable, and of those a default names, in any order', () => {
    const urlWith = (url: string, defaults: Record<string, unknown>) => {
      const tool = toolAt('/a');
      const variables = Object.fromEntries(Object.entries(defaults).map(([name, value]) => [name, { default: value }]));
      tool.metadata.servers = [{ url, variables: variables as never }];
      return () => buildHttpRequest(tool, {}).url;
    };

    expect(urlWith('https://{region}.h.test/{path}', { zone: 'a', region: 'eu-{zone}', path: 'v1' })()).toBe(
      'https://eu-a.h.test/v1/a',
    );
    expect(urlWith('https://h.test/{a}{a}{b}', { a: '', b: 'x{a}' })()).toBe('https://h.test/x/a');
    for (const [url, defaults] of [
      // A default that comes back to its own variable, one that is no text, a name no variable has
      ['https://h.test/{a}', { a: '{b}', b: '{a}' }],
      ['https://h.test/{a}', { a: 1 }],
      ['https://h.test/{toString}', {}],
      ['https://h.test/{{a}}', { a: 'b', b: 'c' }],
    ] as const) {
      expect(refusal(urlWith(url, defaults)).code).toBe('UNRESOLVED_SERVER_VARIABLE');
    }
  });

  it('is read as a URL parser reads it', () => {
    const urlOf = (baseUrl: string) => () => buildHttpRequest(toolAt('/a'), {}, { baseUrl }).url;

    expect(urlOf('https://h\t.test\r\n/v1\n')()).toBe('https://h.test/v1/a');
    for (const baseUrl of ['https://h.test:99999', 'https://[::1', 'https://h test', 'https://h%00.test', 'https://h.test ']) {
      expect(refusal(urlOf(baseUrl))).toMatchObject({
        code: 'INVALID_BASE_URL',
        message: `Base URL '${baseUrl}' is not a valid URL`,
        context: { baseUrl },
      });
    }
    expect(refusal(urlOf('https://h.test\\v1')).message).toContain('has a backslash in its host');
  });

  it('has a user name and a password only where the host gives it', async () => {
    const url = 'https://us:pw@h.test/v1';
    const tool = toolAt('/a');
    tool.metadata.servers = [{ url }];

    expect(refusal(() => buildHttpRequest(tool, {}))).toMatchObject({
      code: 'INVALID_BASE_URL',
      message: "Base URL 'https://***@h.test/v1' must not have a user name or a password: pass an explicit baseUrl",
    });
    expect(buildHttpRequest(tool, {}, { baseUrl: url }).url).toBe(`${url}/a`);
    tool.metadata.servers = [{ url: 'https:///us:pw@h.test/v1' }];
    expect(refusal(() => buildHttpRequest(tool, {})).code).toBe('INVALID_BASE_URL');

    const document = {
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: { '/a': { get: { operationId: 'get', responses: { 200: { description: 'ok' } } } } },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(document, { baseUrl: url });
    const [generated] = await generator.generateTools();
    expect(buildHttpRequest(generated, {}).url).toBe(`${url}/a`);
  });

  it('is cut and escaped in an error and in its context', () => {
    const { message, context } = refusal(() =>
      buildHttpRequest(toolAt('/a'), {}, { baseUrl: `ftp://h.test/\u202e\u001b${'x'.repeat(5_000)}` }),
    );

    expect(context).toEqual({ baseUrl: `ftp://h.test/\\u202e\\u001b${'x'.repeat(241)}...` });
    expect(message).toBe(`Base URL must be http(s) or empty; received '${context!['baseUrl']}'`);
  });
});
