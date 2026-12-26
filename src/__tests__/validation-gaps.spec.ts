import { OpenAPIToolGenerator } from '../generator';
import { describeValue } from 'openapi-spec';
import type { ParseError } from '../errors';
import { isReferenceObject, type LoadOptions } from '../types';
import { messageText } from '../validator';

const ok = { 200: { description: 'ok' } };

type Fields = {
  root?: Record<string, unknown>;
  pathItem?: Record<string, unknown>;
  operation?: Record<string, unknown>;
};

function documentWith({ root = {}, pathItem = {}, operation = {} }: Fields): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    servers: [{ url: 'https://api.example.test' }],
    paths: { '/p': { ...pathItem, get: { operationId: 'p', responses: ok, ...operation } } },
    ...root,
  };
}

async function errorsOf(document: Record<string, unknown>) {
  const result = await (await OpenAPIToolGenerator.fromJSON(document)).validate();
  return (result.errors ?? []).map((error) => [error.code, error.path]);
}

describe('only a string $ref makes a Reference Object', () => {
  it('reads an object whose $ref is not a string as what it is', () => {
    expect(isReferenceObject({ $ref: '#/a' })).toBe(true);
    for (const ref of [5, true, null, {}]) expect(isReferenceObject({ $ref: ref })).toBe(false);
  });

  it.each([5, null, { toString: 1 }])('validates a parameter whose $ref is %p, and never throws', async (ref) => {
    const document = documentWith({
      operation: { parameters: [{ $ref: ref, name: 'X-A', in: 'nowhere', schema: { type: 'string' } }] },
    });
    expect(await errorsOf(document)).toEqual([
      ['INVALID_PARAMETER', '/paths/~1p/get/parameters/0/$ref'],
      ['INVALID_PARAMETER_IN', '/paths//p/get/parameters/0/in'],
    ]);
  });

  it('still finds a missing path parameter next to a parameter with a non-string $ref', async () => {
    const document = {
      ...documentWith({}),
      paths: {
        '/a/{id}': {
          get: { operationId: 'a', parameters: [{ $ref: 5, name: 'q', in: 'query', schema: {} }], responses: ok },
        },
      },
    };
    expect((await errorsOf(document)).map(([code]) => code)).toContain('MISSING_PATH_PARAMETER');
  });
});

describe('the validator checks the types generation reads', () => {
  it.each<[string, Fields, string]>([
    ['operation parameters', { operation: { parameters: {} } }, '/paths/~1p/get/parameters'],
    ['path item parameters', { pathItem: { parameters: {} } }, '/paths/~1p/parameters'],
    ['an object operationId', { operation: { operationId: {} } }, '/paths/~1p/get/operationId'],
    ['a number operationId', { operation: { operationId: 5 } }, '/paths/~1p/get/operationId'],
    ['root servers', { root: { servers: 'https://x' } }, '/servers'],
    ['a server', { root: { servers: [null] } }, '/servers/0'],
    ['a server url', { root: { servers: [{ url: 5 }] } }, '/servers/0/url'],
    ['operation servers', { operation: { servers: [null] } }, '/paths/~1p/get/servers/0'],
    ['path item servers', { pathItem: { servers: 'x' } }, '/paths/~1p/servers'],
    ['operation security', { operation: { security: 'x' } }, '/paths/~1p/get/security'],
    ['a security requirement', { root: { security: [5] } }, '/security/0'],
    ['responses', { operation: { responses: 'x' } }, '/paths/~1p/get/responses'],
    ['a response', { operation: { responses: { 200: null } } }, '/paths/~1p/get/responses/200'],
    ['deprecated', { operation: { deprecated: 'false' } }, '/paths/~1p/get/deprecated'],
    ['info.title', { root: { info: { title: {}, version: '1' } } }, '/info/title'],
    ['info.version', { root: { info: { title: 't', version: [] } } }, '/info/version'],
  ])('%s', async (_label, fields, path) => {
    expect(await errorsOf(documentWith(fields))).toEqual([['INVALID_FIELD_TYPE', path]]);
  });

  it('only warns about an operation summary or description, which a tool can do without (issue #122)', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(documentWith({ operation: { summary: 2024, description: null } }));
    expect(await generator.validate()).toEqual({
      valid: true,
      errors: undefined,
      warnings: [
        {
          code: 'INVALID_FIELD_TYPE',
          message: 'summary must be a string, found 2024; it is read as absent',
          path: '/paths/~1p/get/summary',
        },
        {
          code: 'INVALID_FIELD_TYPE',
          message: 'description must be a string, found null; it is read as absent',
          path: '/paths/~1p/get/description',
        },
      ],
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['required', { required: 'no' }, 'required'],
    ['description', { description: {} }, 'description'],
    ['schema', { schema: 'abc' }, 'schema'],
  ])('a parameter %s', async (_label, fields, field) => {
    const parameter = { name: 'q', in: 'query', schema: { type: 'string' }, ...fields };
    expect(await errorsOf(documentWith({ operation: { parameters: [parameter] } }))).toEqual([
      ['INVALID_FIELD_TYPE', `/paths/~1p/get/parameters/0/${field}`],
    ]);
  });

  it('accepts a response extension of any value', async () => {
    expect(await errorsOf(documentWith({ operation: { responses: { ...ok, 'x-note': null } } }))).toEqual([]);
  });

  it.each(['header', 'cookie'])('refuses a %s parameter name that is not an HTTP token', async (location) => {
    const parameter = { name: 'X-A\r\nX-Injected: 1', in: location, schema: { type: 'string' } };
    expect(await errorsOf(documentWith({ operation: { parameters: [parameter] } }))).toEqual([
      ['INVALID_PARAMETER_NAME', '/paths/~1p/get/parameters/0/name'],
    ]);
  });
});

describe('invisible and bidirectional characters are escaped in messages', () => {
  it.each(['؜', '​', '‍', '⁠', '﻿'])('escapes U+%s', (character) => {
    const code = `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
    expect(messageText(`a${character}b`)).toBe(`a${code}b`);
    expect(describeValue(`a${character}b`)).toBe(`"a${code}b"`);
  });
});

describe('validate() reads a component where it is used, as generateTools() does (issue #147)', () => {
  const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
  const ref = (name: string) => ({ $ref: `#/components/parameters/${name}` });
  const withParameters = (parameters: unknown[], components: Record<string, unknown>, extra: object = {}) => ({
    ...documentWith({ root: { components: { parameters: components } } }),
    paths: { '/orders/{id}': { get: { operationId: 'order', parameters, responses: ok, ...extra } } },
  });
  /** What both say of a document: the errors `validate()` gives, and those of the error generation throws */
  const verdicts = async (document: object, options: LoadOptions = {}) => {
    const generator = await OpenAPIToolGenerator.fromJSON(document, options);
    const before = JSON.stringify(generator.getDocument());
    const { valid, errors = [] } = await generator.validate();
    expect(JSON.stringify(generator.getDocument())).toBe(before);
    const thrown = await generator.generateTools().then(
      () => undefined,
      (error: ParseError) => {
        // Another failure is not what `validate()` is compared with
        if (error.context?.['errors'] === undefined) throw error;
        return error.context['errors'];
      },
    );
    expect(thrown ?? []).toEqual(errors);
    expect(valid).toBe(thrown === undefined);
    return errors.map(({ code, path }) => [code, path]);
  };

  it.each<[string, unknown, string, string]>([
    ['is not required', { ...id, required: false }, 'PATH_PARAMETER_NOT_REQUIRED', '/required'],
    ['has no schema', { name: 'id', in: 'path', required: true }, 'MISSING_PARAMETER_SCHEMA', ''],
    ['is in no known place', { ...id, in: 'nowhere' }, 'INVALID_PARAMETER_IN', '/in'],
  ])('finds a path parameter that %s behind a $ref', async (_what, parameter, code, field) => {
    const at = '/paths//orders/{id}/get/parameters/0';
    const direct = await verdicts(withParameters([parameter], {}));
    expect(direct).toContainEqual([code, at + field]);
    expect(await verdicts(withParameters([ref('Id')], { Id: parameter }))).toEqual(direct);
    expect(await verdicts(withParameters([ref('Id')], { Id: ref('Real'), Real: parameter }))).toEqual(direct);
  });

  it('gives one error for each operation that uses the component, and none for one nobody uses', async () => {
    const broken = { ...id, required: false };
    const document = withParameters([ref('Id')], { Id: broken, Unused: { in: 'nowhere' } });
    const paths = document.paths as Record<string, unknown>;
    paths['/invoices/{id}'] = { parameters: [ref('Id')], get: { operationId: 'invoice', responses: ok } };
    expect(await verdicts(document)).toEqual([
      ['PATH_PARAMETER_NOT_REQUIRED', '/paths//orders/{id}/get/parameters/0/required'],
      ['PATH_PARAMETER_NOT_REQUIRED', '/paths//invoices/{id}/parameters/0/required'],
    ]);
    expect(await verdicts(withParameters([id], { Unused: { in: 'nowhere' } }))).toEqual([]);
  });

  it('agrees on references that lead round in a circle or to nothing', async () => {
    const circle = { A: ref('B'), B: ref('A') };
    expect(await verdicts(withParameters([ref('A'), id], circle))).not.toEqual([]);
    expect(await verdicts(withParameters([ref('Nothing'), id], {}))).not.toEqual([]);
  });

  it('reads path items and security schemes behind a $ref too', async () => {
    const get = { operationId: 'order', parameters: [{ ...id, required: false }], responses: ok };
    const root = { components: { pathItems: { Order: { get } } } };
    expect(
      await verdicts({
        ...documentWith({ root: { openapi: '3.1.0', ...root } }),
        paths: { '/orders/{id}': { $ref: '#/components/pathItems/Order' } },
      }),
    ).toEqual([['PATH_PARAMETER_NOT_REQUIRED', '/paths//orders/{id}/get/parameters/0/required']]);

    const securitySchemes = { Key: { $ref: '#/components/securitySchemes/Real' }, Real: { type: 'magic' } };
    const secured = documentWith({ root: { components: { securitySchemes } } });
    expect(await verdicts(secured)).toContainEqual(['INVALID_SECURITY_SCHEME', '/components/securitySchemes/Key/type']);
  });

  it('is unchanged with `dereference: false`, where generation takes the document as it is', async () => {
    const document = withParameters([ref('Id')], { Id: { ...id, required: false } });
    expect(await verdicts(document, { dereference: false })).toEqual([]);
  });

  it('keeps what a caller changes in the document between validate() and generateTools()', async () => {
    const document = withParameters([ref('Id')], { Id: { ...id, required: false } });
    const generator = await OpenAPIToolGenerator.fromJSON(document);
    expect((await generator.validate()).valid).toBe(false);
    const { components } = generator.getDocument() as { components: { parameters: { Id: { required: boolean } } } };
    components.parameters.Id.required = true;
    expect((await generator.validate()).valid).toBe(true);
    expect(await generator.generateTools()).toHaveLength(1);
  });
});

describe('a text where servers belong', () => {
  it('is not quoted, as the URL can hold a password', async () => {
    const url = 'https://user:s3cret@api.example.test';
    const list = 'servers must be an array, found';
    const entry = 'Each entry must be an object, found';
    for (const [servers, expected] of [
      [url, { '/servers': `${list} a string` }],
      [[{ url: '/' }, url, 5], { '/servers/1': `${entry} a string`, '/servers/2': `${entry} 5` }],
      [{ url }, { '/servers': `${list} an object`, '/servers/url': `${entry} a string` }],
    ] as const) {
      const document = documentWith({ root: { servers }, pathItem: { servers }, operation: { servers } });
      const generator = await OpenAPIToolGenerator.fromJSON(document);
      const errors = (await generator.validate()).errors!.filter(({ code }) => code === 'INVALID_FIELD_TYPE');
      expect(Object.fromEntries(errors.map(({ path, message }) => [path, message]))).toEqual(
        Object.fromEntries(
          ['', '/paths/~1p', '/paths/~1p/get'].flatMap((owner) =>
            Object.entries(expected).map(([at, message]) => [`${owner}${at}`, message]),
          ),
        ),
      );
      const refusal = await generator.generateTools().catch((error: ParseError) => error);
      expect(`${refusal} ${JSON.stringify(refusal)}`).not.toContain('s3cret');
    }
  });
});

describe('what a request cannot say is a warning', () => {
  const found = async (document: object, options?: LoadOptions) => {
    const generator = await OpenAPIToolGenerator.fromJSON(document, options);
    const { valid, warnings = [] } = await generator.validate();
    expect(valid).toBe(true);
    await generator.generateTools();
    const recorded = generator.getDiagnostics().map(({ code, path, message }) => ({ code, path, message }));
    // The same finding counts once, whoever makes it
    expect(recorded).toEqual(expect.arrayContaining(warnings));
    expect(recorded).toHaveLength(warnings.length);
    return recorded.map(({ code, path }) => [code, path]);
  };

  describe.each([[{ validate: true }], [{ validate: false }]])('with %p', (options) => {
    it('a server URL with a query or a fragment, wherever servers stand', async () => {
      const servers = [
        { url: 'https://user:s3cret@api.example.test/v1?key=s3cret' },
        { url: 'https://{host}/v1{rest}', variables: { host: { default: 'h.test' }, rest: { default: '#top' } } },
        { url: 'https://{no?default}.test' },
        { url: '/relative' },
      ];
      const document = documentWith({ root: { servers }, pathItem: { servers }, operation: { servers } });
      expect((await found(document, options)).sort()).toEqual(
        ['/paths/~1p/get', '/paths/~1p', ''].flatMap((owner) => [
          ['INVALID_SERVER_URL', `${owner}/servers/0/url`],
          ['INVALID_SERVER_URL', `${owner}/servers/1/url`],
        ]),
      );

      const generator = await OpenAPIToolGenerator.fromJSON(document, options);
      await generator.generateTools();
      const messages = generator.getDiagnostics().map(({ message }) => message);
      expect(messages[0]).toBe(
        'A server URL must not have a query: the path of an operation is added to its end, where it would be a part ' +
          'of the query, so buildHttpRequest refuses the URL; pass a baseUrl without one',
      );
      expect(messages[1]).toContain('must not have a fragment');
      expect(messages.join()).not.toContain('s3cret');
    });

    it('no server URL where a `baseUrl` is used in its place', async () => {
      const servers = [{ url: 'https://api.example.test/v1?key=k#top' }];
      const document = documentWith({ root: { servers }, pathItem: { servers }, operation: { servers } });
      expect(await found(document, { ...options, baseUrl: 'https://proxy.test/?url=' })).toEqual([]);
      // An empty one is none
      expect(await found(document, { ...options, baseUrl: '' })).toHaveLength(3);
    });

    it('a server URL gets its query or fragment from the first text that has one, however long it is written out', async () => {
      const long = 'x'.repeat(300_000);
      const variables = { x: { default: long }, q: { default: '1?2#3' }, f: { default: '#?' }, none: {}, number: { default: 1 } };
      const servers = [
        ['{x}'.repeat(100_000), undefined],
        [`${'{x}'.repeat(100_000)}{q}`, 'query'],
        ['{x}{f}{q}', 'fragment'],
        ['{q}#', 'query'],
        ['#{q}', 'fragment'],
        ['{unknown?}{none}{number}{}{toString}', undefined],
        ['{open?', 'query'],
      ].map(([rest, part]) => ({ server: { url: `https://h.test/${rest}`, variables }, part }));

      const generator = await OpenAPIToolGenerator.fromJSON(
        documentWith({ root: { servers: servers.map(({ server }) => server) } }),
        options,
      );
      await generator.generateTools();
      const parts = generator.getDiagnostics().map(({ path, message }) => [path, /must not have a (\w+)/.exec(message)?.[1]]);
      expect(parts).toEqual(
        servers.flatMap(({ part }, index) => (part === undefined ? [] : [[`/servers/${index}/url`, part]])),
      );
    });

    it('a path with a fragment, but not one with a query, which is sent', async () => {
      const get = { operationId: 'p', responses: ok };
      const paths = { '/bucket#acl': { get }, '/feed?format=json': { get: { ...get, operationId: 'q' } } };
      expect(await found({ ...documentWith({}), paths }, options)).toEqual([
        ['PATH_FRAGMENT_IGNORED', '/paths/~1bucket#acl'],
      ]);
    });

    it('a `#` in the name of a path parameter is no fragment', async () => {
      const parameters = [{ name: 'a#b', in: 'path', required: true, schema: { type: 'string' } }];
      const paths = { '/p/{a#b}': { get: { operationId: 'p', parameters, responses: ok } } };
      expect(await found({ ...documentWith({}), paths }, options)).toEqual([]);
    });

    it.each<[string, unknown, string]>([
      ['a text', 'none', 'requestBody'],
      ['a number', 5, 'requestBody'],
      ['a list', [{ content: {} }], 'requestBody'],
      ['null', null, 'requestBody'],
      ['an object whose content is a text', { content: 'json' }, 'requestBody/content'],
    ])('a request body that is %s: the tool takes no body', async (_what, requestBody, field) => {
      const document = documentWith({ operation: { requestBody } });
      expect(await found(document, options)).toEqual([['INVALID_FIELD_TYPE', `/paths/~1p/get/${field}`]]);
      const [tool] = await (await OpenAPIToolGenerator.fromJSON(document, options)).generateTools();
      expect(tool.mapper).toEqual([]);
    });

    it('nothing for what stands beside a reference to a request body: it is ignored', async () => {
      const requestBody = { $ref: '#/components/requestBodies/Create', content: 5 };
      const schema = { type: 'object', properties: { sku: { type: 'string' } } };
      const Create = { content: { 'application/json': { schema } } };
      const root = { components: { requestBodies: { Create } } };
      const document = documentWith({ root, operation: { requestBody } });
      for (const dereference of [true, false]) {
        expect(await found(document, { ...options, dereference })).toEqual([]);
        const generator = await OpenAPIToolGenerator.fromJSON(document, { ...options, dereference });
        expect((await generator.generateTools())[0].mapper.map(({ key }) => key)).toEqual(['sku']);
      }
    });

    it('nothing for a body without content, or a Swagger 2.0 document, which has neither field', async () => {
      expect(await found(documentWith({ operation: { requestBody: {} } }), options)).toEqual([]);
      const swagger = { swagger: '2.0', openapi: undefined, host: 'api.example.test', schemes: ['https'] };
      const document = documentWith({ root: swagger, operation: { requestBody: 'none', servers: [{ url: 'x?y' }] } });
      const generator = await OpenAPIToolGenerator.fromJSON(JSON.parse(JSON.stringify(document)), options);
      await generator.generateTools();
      expect(generator.getDiagnostics().filter(({ severity }) => severity === 'warning')).toEqual([]);
    });
  });
});
