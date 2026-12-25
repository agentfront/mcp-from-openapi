/**
 * The media type a request body is written in: one with parameters, a range, a list of JSON texts, bytes, and what a
 * body leaves out.
 */
import { buildHttpRequest } from '../request-builder';
import { OpenAPIToolGenerator } from '../generator';
import type { RequestBuildError } from '../errors';
import type { McpOpenAPITool, ParameterMapper } from '../types';

type Serialization = NonNullable<ParameterMapper['serialization']>;

function toolWith(mapper: ParameterMapper[]): McpOpenAPITool {
  return {
    name: 't',
    description: 't',
    inputSchema: { type: 'object' },
    mapper,
    metadata: { path: '/t', method: 'post', servers: [{ url: 'https://api.test' }] },
  };
}

/** The body that is one input, in `contentType` */
const send = (contentType: string, body: unknown, more: Serialization = {}) =>
  buildHttpRequest(
    toolWith([
      { inputKey: 'body', type: 'body', key: 'body', wholeBody: true, serialization: { contentType, ...more } },
    ]),
    { body },
  );

/** The body of one input per property, in `contentType` */
const sendFields = (contentType: string, input: Record<string, unknown>, encoding: Serialization['encoding'] = {}) =>
  buildHttpRequest(
    toolWith(
      Object.keys(input).map((key) => ({
        inputKey: key,
        type: 'body',
        key,
        serialization: { contentType, ...(encoding[key] && { encoding: { [key]: encoding[key] } }) },
      })),
    ),
    input,
  );

const formEntries = (body: unknown) => [...(body as FormData).entries()];

function refusal(build: () => unknown): RequestBuildError {
  try {
    build();
  } catch (error) {
    return error as RequestBuildError;
  }
  throw new Error('the request was built');
}

describe('a media type with parameters', () => {
  it('is a form without them, and the header keeps them', () => {
    const type = 'Application/x-www-form-urlencoded; charset=utf-8';
    const built = sendFields(type, { a: '1 2', b: ['x', 'y'], c: { d: 1 } }, { b: { style: 'pipeDelimited' } });

    expect(built.body).toBe('a=1+2&b=x%7Cy&c=%7B%22d%22%3A1%7D');
    expect(built.headers).toEqual({ 'content-type': type });
    expect(built.contentType).toBe(type);
  });

  it('is a multipart form without them: the HTTP client chooses the boundary', () => {
    const built = sendFields('multipart/form-data; boundary=x', { a: '1' });

    expect(formEntries(built.body)).toEqual([['a', '1']]);
    expect(built.headers).toEqual({});
    expect(built.contentType).toBe('multipart/form-data');
  });

  it('is a multipart form the builder writes with a boundary of its own', async () => {
    const built = sendFields('multipart/form-data; boundary=x', { a: { b: 1 } });
    const boundary = /^multipart\/form-data; boundary=(mcp-from-openapi-[0-9a-f]{32})$/.exec(
      built.headers['content-type'],
    )?.[1];

    expect(boundary).toBeDefined();
    expect(await (built.body as Blob).text()).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="a"`);
    expect(built.contentType).toBe('multipart/form-data');
  });

  it('is JSON without them, and the header keeps them', () => {
    const type = 'application/json; charset=utf-8';

    for (const [value, body] of [
      [{ a: 1 }, '{"a":1}'],
      ['text', '"text"'],
      [null, 'null'],
    ]) {
      const built = send(type, value);

      expect(built.body).toBe(body);
      expect(built.headers['content-type']).toBe(type);
    }
  });

  it.each([
    ['application/x-www-form-urlencoded; charset=utf-8', 'a=1&b=2'],
    ['multipart/form-data; boundary=x', '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--x--\r\n'],
    ['application/jsonl; charset=utf-8', '{"a":1}\n'],
  ])('%s takes a text the caller wrote, as it always did', (type, text) => {
    const built = send(type, text);

    expect(built.body).toBe(text);
    expect(built.headers['content-type']).toBe(type);
  });

  it.each([
    ['application/x-www-form-urlencoded; charset=utf-8', 'form-urlencoded'],
    ['multipart/form-data; boundary=x', 'multipart'],
  ])('%s refuses a list, as without parameters', (type, name) => {
    expect(refusal(() => send(type, [1]))).toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: `${name} bodies must be objects; received object`,
    });
  });
});

describe('a range of media types', () => {
  it.each([
    ['*/*', { a: 1 }, 'application/json', '{"a":1}'],
    ['*/*', 'a "text"', 'text/plain', 'a "text"'],
    ['*/*; q=0.8', 'text', 'text/plain', 'text'],
    ['*/*', 5, 'application/json', '5'],
    ['*/*', null, 'application/json', 'null'],
    ['text/*', 'text', 'text/plain', 'text'],
    ['text/*', ['x'], 'application/json', '["x"]'],
    ['application/*', 'text', 'application/json', '"text"'],
    ['application/*+json', { a: 1 }, 'application/json', '{"a":1}'],
    ['application/*+json', 'text', 'application/json', '"text"'],
    ['image/*', 'aGk=', 'application/octet-stream', 'aGk='],
    ['audio/*; q=0.5', 'a "text"', 'application/octet-stream', 'a "text"'],
    ['image/*', { a: 1 }, 'application/json', '{"a":1}'],
  ])('%s with %j is sent as %s', (range, value, type, body) => {
    const built = send(range, value);

    expect(built.body).toBe(body);
    expect(built.headers).toEqual({ 'content-type': type });
    expect(built.contentType).toBe(type);
  });

  it.each([
    ['*/*', new Blob(['x'], { type: 'image/png' }), 'image/png'],
    ['image/*', new Blob(['x'], { type: 'image/png' }), 'image/png'],
    ['image/*', new Blob(['x']), 'application/octet-stream'],
    ['application/*', new Uint8Array([1]), 'application/octet-stream'],
    ['*/*', new Blob(['{}'], { type: 'application/json' }), 'application/json'],
    ['application/*', new Blob(['{}'], { type: 'application/problem+json' }), 'application/problem+json'],
    ['*/*', new Blob(['a=1'], { type: 'application/x-www-form-urlencoded' }), 'application/x-www-form-urlencoded'],
    ['*/*', new Blob(['--x--'], { type: 'multipart/form-data; boundary=x' }), 'multipart/form-data; boundary=x'],
  ])('%s sends bytes in the type they have', (range, bytes, type) => {
    for (const binary of [true, undefined]) {
      const built = send(range, bytes, { binary });

      expect(built.body).toBe(bytes);
      expect(built.headers).toEqual({ 'content-type': type });
    }
  });

  it('refuses the type of a file that a header cannot carry', () => {
    class NamedBlob extends Blob {
      override get type() {
        return 'image/png\r\nx-injected: 1';
      }
    }
    for (const binary of [true, undefined]) {
      expect(refusal(() => send('*/*', new NamedBlob(['x']), { binary }))).toMatchObject({
        code: 'INVALID_HEADER_VALUE',
        context: { header: 'content-type' },
      });
    }
    // The same in a part the builder writes itself
    const encoding = { b: { contentType: 'text/plain' } };
    expect(
      refusal(() => sendFields('multipart/form-data', { a: new NamedBlob(['x']), b: 'x' }, encoding)),
    ).toMatchObject({ code: 'INVALID_HEADER_VALUE', context: { header: 'Content-Type', field: 'a' } });
  });

  it('writes a body of one input per property as JSON', () => {
    expect(sendFields('*/*', { a: 1, b: 'x' })).toMatchObject({
      body: '{"a":1,"b":"x"}',
      headers: { 'content-type': 'application/json' },
    });
  });

  it('is what the tool of a document with `*/*` sends', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.1.1',
      info: { title: 't', version: '1' },
      servers: [{ url: 'https://api.test' }],
      paths: {
        '/t': {
          post: {
            operationId: 't',
            requestBody: {
              content: { '*/*': { schema: { type: 'object', properties: { a: { type: 'string' } } } } },
            },
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });
    const built = buildHttpRequest(await generator.generateTool('/t', 'post'), { a: 'x' });

    expect(built.body).toBe('{"a":"x"}');
    expect(built.headers).toEqual({ 'content-type': 'application/json' });
  });
});

describe('a range as the contentType of an Encoding Object', () => {
  it('is a part of JSON for a range of JSON types, and one without a Content-Type for another', async () => {
    const send = (contentType: string, a: unknown) =>
      sendFields('multipart/form-data', { a }, { a: { contentType } }).body;

    expect(await (send('application/*+json', { b: 1 }) as Blob).text()).toContain(
      '\r\nContent-Type: application/json\r\n\r\n{"b":1}\r\n',
    );
    expect(formEntries(send('text/*', 'x'))).toEqual([['a', 'x']]);
  });
});

describe('a sequential JSON media type', () => {
  const items = [{ a: 'x\ny' }, 'text', 3, null, [1, 2]];

  it.each([
    'application/jsonl',
    'application/x-ndjson',
    'application/ndjson',
    'application/x-jsonlines',
    'Application/JSONL; charset=utf-8',
  ])('%s: each item of a list on a line of its own', (type) => {
    const built = send(type, items);

    expect(built.body).toBe('{"a":"x\\ny"}\n"text"\n3\nnull\n[1,2]\n');
    expect(built.headers['content-type']).toBe(type);
  });

  it.each(['application/json-seq', 'application/geo+json-seq'])(
    '%s: each item between a record separator and a line feed (RFC 7464)',
    (type) => {
      expect(send(type, [{ a: 1 }, 2]).body).toBe('\x1e{"a":1}\n\x1e2\n');
    },
  );

  it('an item JSON has no text for is null, as in an array, and an empty list is an empty body', () => {
    expect(send('application/jsonl', [undefined, 1, () => 1]).body).toBe('null\n1\nnull\n');
    expect(send('application/jsonl', []).body).toBe('');
  });

  it('a value that is no list, and a text the caller wrote, are sent as before', () => {
    expect(send('application/jsonl', { a: 1 }).body).toBe('{"a":1}');
    expect(send('application/jsonl', '{"a":1}\n{"a":2}').body).toBe('{"a":1}\n{"a":2}');
  });

  it('refuses what JSON has no form for', () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);

    expect(refusal(() => send('application/jsonl', cyclic)).code).toBe('INVALID_JSON');
    expect(refusal(() => send('application/jsonl', [1n])).code).toBe('INVALID_JSON');
    expect(refusal(() => send('application/jsonl', [{ file: new Blob(['x']) }])).code).toBe('UNSUPPORTED_FILE');
  });
});

describe('a file or bytes', () => {
  const FILES: Array<[string, unknown]> = [
    ['a Blob', new Blob(['x'])],
    ['a File', new File(['x'], 'f.txt')],
    ['a Uint8Array', new Uint8Array([1])],
    ['an ArrayBuffer', new ArrayBuffer(1)],
    ['a DataView', new DataView(new ArrayBuffer(1))],
    ['a ReadableStream', new ReadableStream()],
  ];
  const inJson = /cannot be serialized as JSON: it holds a file or bytes, which JSON has no form for/;

  it.each(FILES)('%s inside a value is refused wherever JSON text is written', (_label, file) => {
    const parameter = (type: 'query' | 'header' | 'cookie' | 'path', contentType: string) =>
      buildHttpRequest(
        {
          ...toolWith([{ inputKey: 'p', type, key: 'p', required: true, serialization: { contentType } }]),
          metadata: { path: type === 'path' ? '/{p}' : '/', method: 'get', servers: [{ url: 'https://api.test' }] },
        },
        { p: { deep: [file] } },
      );
    const builds: Array<() => unknown> = [
      () => send('application/json', { o: { file } }),
      () => send('application/json', file),
      () => send('text/plain', { file }),
      () => sendFields('application/json', { o: [file] }),
      () => sendFields('application/x-www-form-urlencoded', { o: { file } }),
      () => sendFields('application/x-www-form-urlencoded', { o: [{ file }] }),
      () => sendFields('multipart/form-data', { o: { file } }),
      () => sendFields('multipart/form-data', { o: { file } }, { o: { contentType: 'application/json' } }),
      () => send('application/json', { toJSON: () => ({ file }) }),
      ...(['query', 'header', 'cookie', 'path'] as const).map((type) => () => parameter(type, 'application/json')),
    ];

    for (const build of builds) {
      const error = refusal(build);

      expect(error.code).toBe('UNSUPPORTED_FILE');
      expect(error.message).toMatch(inJson);
    }
  });

  it.each(FILES)('%s is refused where a text goes', (_label, file) => {
    const parameter = (more: Partial<ParameterMapper>, value: unknown) =>
      buildHttpRequest(toolWith([{ inputKey: 'p', type: 'query', key: 'p', ...more }]), { p: value });
    const builds: Array<() => unknown> = [
      () => parameter({}, file),
      () => parameter({}, [file]),
      () => parameter({ style: 'deepObject' }, { a: file }),
      () => parameter({ type: 'header' }, file),
      () => parameter({ type: 'cookie' }, file),
      () => parameter({ type: 'cookie', style: 'cookie' }, { a: file }),
      () => parameter({ serialization: { contentType: 'text/plain' } }, file),
      () => parameter({ serialization: { contentType: 'application/x-www-form-urlencoded' } }, file),
      () => parameter({ wholeQuery: true, serialization: { contentType: 'application/x-www-form-urlencoded' } }, file),
      () => sendFields('application/x-www-form-urlencoded', { file }),
      () => send('application/x-www-form-urlencoded', file),
      () => send('multipart/form-data', file),
    ];

    for (const build of builds) expect(refusal(build)).toMatchObject({ code: 'UNSUPPORTED_FILE' });
  });

  it('names the parameter it is in', () => {
    expect(refusal(() => sendFields('application/x-www-form-urlencoded', { doc: new Blob(['x']) })).message).toBe(
      "body parameter 'doc' must serialize to a primitive; received a file or bytes",
    );
    expect(refusal(() => send('multipart/form-data', new Blob(['x']))).message).toBe(
      'multipart bodies must be objects; received a file or bytes',
    );
  });

  it.each(FILES)(
    '%s that is the whole body goes out as it is where the media type is no form and no JSON',
    (_l, file) => {
      const built = send('application/octet-stream', file);

      expect(built.body).toBe(file);
      expect(built.headers).toEqual({ 'content-type': 'application/octet-stream' });
    },
  );

  it('that is the whole body leaves a Content-Type the input gives', () => {
    const tool = toolWith([
      { inputKey: 'type', type: 'header', key: 'Content-Type' },
      {
        inputKey: 'body',
        type: 'body',
        key: 'body',
        wholeBody: true,
        serialization: { contentType: 'application/octet-stream' },
      },
    ]);

    expect(buildHttpRequest(tool, { type: 'image/png', body: new Uint8Array([1]) }).headers).toEqual({
      'Content-Type': 'image/png',
    });
  });

  it.each([
    ['a Uint8Array', new Uint8Array([0, 65, 66, 67]).subarray(1)],
    ['an ArrayBuffer', new Uint8Array([65, 66, 67]).buffer],
    ['a DataView', new DataView(new Uint8Array([0, 65, 66, 67]).buffer, 1)],
  ])('%s is a file part of a multipart body', async (_label, bytes) => {
    const [[name, part]] = formEntries(sendFields('multipart/form-data', { file: bytes }).body);

    expect(name).toBe('file');
    expect(await (part as File).text()).toBe('ABC');
  });

  it('a Node Buffer inside a value keeps the JSON form it has', () => {
    expect(send('application/json', { b: Buffer.from('A') }).body).toBe('{"b":{"type":"Buffer","data":[65]}}');
  });
});

describe('a list of objects in a form without an Encoding Object', () => {
  it('is one pair per item, each its JSON text (the default contentType of an object)', () => {
    const built = sendFields('application/x-www-form-urlencoded', { l: [{ a: 1 }, 'x', [2], { a: 3 }] });

    expect([...new URLSearchParams(built.body as string)]).toEqual([
      ['l', '{"a":1}'],
      ['l', 'x'],
      ['l', '[2]'],
      ['l', '{"a":3}'],
    ]);
  });
});

describe('null in a form', () => {
  // A required field, described or not: neither form can say `null` or an empty list, and the call still goes through
  const input = { a: null, b: 'x', c: null, d: [] };
  const encoding = { c: { contentType: 'text/plain' } };

  it('is left out of an urlencoded one, as is an empty list', () => {
    expect(sendFields('application/x-www-form-urlencoded', input, encoding).body).toBe('b=x');
  });

  it('is the text `null` in a multipart one, but for a field with an Encoding Object', () => {
    expect(formEntries(sendFields('multipart/form-data', input, encoding).body)).toEqual([
      ['a', 'null'],
      ['b', 'x'],
    ]);
    expect(formEntries(sendFields('multipart/form-data', { a: ['x', null, undefined] }).body)).toEqual([
      ['a', 'x'],
      ['a', 'null'],
    ]);
  });
});
