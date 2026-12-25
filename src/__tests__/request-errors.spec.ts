/**
 * The `code` of a `RequestBuildError`: one per kind of refusal, so a program need not read the message.
 */
import {
  OpenAPIToolError,
  RequestBuildError,
  SecurityResolver,
  buildHttpRequest,
  createSecurityContext,
  type BuildHttpRequestOptions,
  type McpOpenAPITool,
  type ParameterMapper,
  type RequestBuildErrorCode,
} from '../index';

type Metadata = McpOpenAPITool['metadata'];

const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';

function toolWith(mapper: unknown, metadata: Record<string, unknown> = {}): McpOpenAPITool {
  return {
    name: 't',
    description: 't',
    inputSchema: { type: 'object' },
    mapper: mapper as ParameterMapper[],
    metadata: { path: '/t', method: 'post', servers: [{ url: 'https://api.test' }], ...metadata } as Metadata,
  };
}

const entry = (type: string, more: Record<string, unknown> = {}) => ({ inputKey: 'p', type, key: 'p', ...more });
const body = (contentType: string, more: Record<string, unknown> = {}) =>
  entry('body', { wholeBody: true, serialization: { contentType, ...more } });
const inPath = { path: '/t/{p}' };
const cyclic: Record<string, unknown> = {};
cyclic['self'] = cyclic;

/** Every kind of refusal, with a request for each: what the mapper, the metadata, the input and the options are */
const REFUSALS: Record<
  Exclude<RequestBuildErrorCode, 'REQUEST_BUILD_FAILED' | 'UNSUPPORTED_RUNTIME'>,
  Array<[mapper: unknown, metadata?: Record<string, unknown>, input?: unknown, options?: BuildHttpRequestOptions]>
> = {
  INVALID_TOOL: [
    [undefined],
    [[null]],
    [[{ type: 'query', key: 'p' }]],
    [[entry('elsewhere')]],
    [[entry('path', { security: { scheme: 's' } })]],
    [[], { path: 5 }],
  ],
  INVALID_METHOD: [
    [[], { method: 'connect' }],
    [[], { method: 'a b' }],
    [[], { method: 5 }],
  ],
  INVALID_BASE_URL: [
    [[], { servers: [{ url: 5 }] }],
    [[], { servers: [{ url: 'https://api.test?x=1' }] }],
    [[], {}, {}, { baseUrl: 'ftp://api.test' }],
    [[], {}, {}, { baseUrl: 'https://' }],
    [[], {}, {}, { baseUrl: 5 as never }],
  ],
  UNRESOLVED_SERVER_VARIABLE: [[[], { servers: [{ url: 'https://{host}' }] }]],
  INVALID_MEDIA_TYPE: [
    [[entry('query', { serialization: { contentType: 5 } })], {}, { p: 'x' }],
    [[entry('query', { serialization: { contentType: '' } })], {}, { p: 'x' }],
    [[entry('query', { wholeQuery: true })]],
    [[entry('body', { serialization: { contentType: 5 } })], {}, { p: 'x' }],
  ],
  INVALID_ENCODING_OBJECT: [
    [[body(FORM_TYPE, { encoding: { a: 5 } })], {}, { p: { a: 1 } }],
    [[body('multipart/form-data', { encoding: { a: { headers: 5 } } })], {}, { p: { a: 1 } }],
  ],
  INVALID_HEADER_NAME: [[[entry('header', { key: 'a b' })], {}, { p: 'x' }]],
  INVALID_COOKIE_NAME: [[[entry('cookie', { key: 'a b' })], {}, { p: 'x' }]],
  INVALID_INPUT: [[[], {}, 'text']],
  MISSING_PARAMETER: [[[entry('query', { required: true })]], [[entry('query', { required: true })], {}, { p: null }]],
  UNRESOLVED_PATH_PARAMETER: [[[], inPath]],
  INVALID_PATH: [
    [[entry('path')], inPath, { p: 'a/b' }],
    [[entry('path')], inPath, { p: '..' }],
    [[entry('path')], inPath, { p: '' }],
    [[], { path: '//t' }],
    [[], { path: '/a\\b' }],
    [[], { path: '?x=1' }],
  ],
  UNSUPPORTED_VALUE: [
    [[entry('query')], {}, { p: [{ a: 1 }] }],
    [[entry('cookie')], {}, { p: { a: 1 } }],
    [[entry('query', { serialization: { contentType: FORM_TYPE } })], {}, { p: 'x' }],
    [[entry('query', { wholeQuery: true, serialization: { contentType: FORM_TYPE } })], {}, { p: 'x' }],
    [[body(FORM_TYPE)], {}, { p: 'x' }],
    [[body('multipart/form-data')], {}, { p: 'x' }],
  ],
  UNSUPPORTED_FILE: [
    [[entry('query')], {}, { p: new Uint8Array(1) }],
    [[body(JSON_TYPE)], {}, { p: { a: new Uint8Array(1) } }],
  ],
  INVALID_JSON: [
    [[body(JSON_TYPE)], {}, { p: cyclic }],
    [[body(JSON_TYPE)], {}, { p: 1n }],
    [[body(JSON_TYPE)], {}, { p: () => 1 }],
  ],
  INVALID_TEXT: [
    [[entry('query')], {}, { p: '\ud800' }],
    [[body(FORM_TYPE)], {}, { p: { a: '\ud800' } }],
  ],
  INVALID_HEADER_VALUE: [
    [[entry('header')], {}, { p: 'a\r\nb' }],
    [[entry('header')], {}, { p: '日' }],
  ],
  INVALID_COOKIE_VALUE: [[[entry('cookie', { style: 'cookie' })], {}, { p: 'a;b' }]],
  RESERVED_NAME: [
    [[entry('query', { explode: true }), { inputKey: 'q', type: 'query', key: 'q' }], {}, { p: { q: 1 } }],
    [[entry('query', { explode: true })], { path: '/t?q=1' }, { p: { q: 1 } }],
    [
      ['p', 'q'].map((inputKey) => ({ inputKey, type: 'cookie', key: inputKey, style: 'cookie' })),
      {},
      { p: { x: 1 }, q: { x: 2 } },
    ],
  ],
  WHOLE_QUERY_CONFLICT: [
    [
      [
        entry('query', { wholeQuery: true, serialization: { contentType: JSON_TYPE } }),
        { inputKey: 'cred', type: 'query', key: 'k', security: { scheme: 's', type: 'apiKey' } },
      ],
      {},
      { p: 1, cred: 'x' },
    ],
    [[entry('query', { wholeQuery: true, serialization: { contentType: JSON_TYPE } })], { path: '/t?q=1' }, { p: 1 }],
  ],
};

describe('RequestBuildError.code', () => {
  const rows = Object.entries(REFUSALS).flatMap(([code, cases]) =>
    cases.map((request, index) => ({ code, index, request })),
  );

  it.each(rows)('$code ($index)', ({ code, request: [mapper, metadata, input = {}, options] }) => {
    let error: unknown;
    try {
      buildHttpRequest(toolWith(mapper, metadata), input as Record<string, unknown>, options);
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(RequestBuildError);
    expect((error as RequestBuildError).code).toBe(code);
  });

  it('INVALID_TOOL also where there is no tool to read', () => {
    for (const tool of [null, 5, { metadata: null }]) {
      expect(() => buildHttpRequest(tool as never, {})).toThrow(expect.objectContaining({ code: 'INVALID_TOOL' }));
    }
  });

  it('is on the refusals of SecurityResolver that are a RequestBuildError', async () => {
    const mapper = [entry('cookie', { security: { scheme: 's', type: 'apiKey', apiKeyIn: 'cookie' } })];
    const resolved = new SecurityResolver().resolve(
      mapper as ParameterMapper[],
      createSecurityContext({ apiKey: 'a;b' }),
    );

    await expect(resolved).rejects.toMatchObject({ name: 'RequestBuildError', code: 'INVALID_COOKIE_VALUE' });
  });

  it('is REQUEST_BUILD_FAILED on an error a user makes without one', () => {
    const error = new RequestBuildError('no', { param: 'p' });

    expect(error).toBeInstanceOf(OpenAPIToolError);
    expect(error).toMatchObject({ name: 'RequestBuildError', message: 'no', code: 'REQUEST_BUILD_FAILED' });
    expect(error.context).toEqual({ param: 'p' });
    expect(new RequestBuildError('no', undefined, 'INVALID_INPUT').code).toBe('INVALID_INPUT');
  });
});
