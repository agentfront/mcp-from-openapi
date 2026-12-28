/**
 * Values of an input that JSON cannot carry, which a host can pass: they are refused, whatever the place they are sent in,
 * and a refusal says what kind of value it is about, not which.
 */
import { RequestBuildError, buildHttpRequest, type McpOpenAPITool, type ParameterMapper } from '../index';

const FORM = 'application/x-www-form-urlencoded';

function toolWith(entries: Array<Partial<ParameterMapper>>, properties: object = {}): McpOpenAPITool {
  return {
    name: 't',
    description: 't',
    inputSchema: { type: 'object', properties } as McpOpenAPITool['inputSchema'],
    mapper: entries.map((entry) => ({ inputKey: 'v', key: 'v', type: 'query', ...entry })),
    metadata: { path: '/t', method: 'post', servers: [{ url: 'https://api.test' }] },
  };
}

function refusal(tool: McpOpenAPITool, input: unknown): RequestBuildError {
  try {
    buildHttpRequest(tool, input as Record<string, unknown>);
  } catch (error) {
    if (error instanceof RequestBuildError) return error;
    throw error;
  }
  throw new Error('the request was built');
}

const PLACES: Array<[string, Partial<ParameterMapper>]> = [
  ['the query', {}],
  ['a deepObject', { style: 'deepObject' }],
  ['a joined list', { explode: false }],
  ['a header', { type: 'header' }],
  ['a cookie', { type: 'cookie' }],
  ['a cookie of its own style', { type: 'cookie', style: 'cookie' }],
  ['a form', { type: 'body', serialization: { contentType: FORM } }],
  ['a property of a JSON body', { type: 'body', serialization: { contentType: 'application/json' } }],
  ['a form with an Encoding Object', { type: 'body', serialization: { contentType: FORM, encoding: { v: { style: 'form' } } } }],
  ['a multipart body', { type: 'body', serialization: { contentType: 'multipart/form-data', encoding: { v: {} } } }],
];

describe('a value that is no JSON', () => {
  it.each(PLACES)('a function or a symbol has no text to send in %s', (_place, entry) => {
    const isJson = entry.serialization?.contentType === 'application/json';
    for (const value of [() => 1, Symbol('s')]) {
      expect(refusal(toolWith([entry]), { v: value }).code).toBe(isJson ? 'INVALID_JSON' : 'UNSUPPORTED_VALUE');
    }
  });

  it('a function or a symbol has no text to send in a multipart body or a body of text', () => {
    for (const contentType of ['multipart/form-data', 'text/plain']) {
      const tool = toolWith([{ type: 'body', serialization: { contentType }, wholeBody: contentType === 'text/plain' }]);

      expect(refusal(tool, { v: () => 1 })).toMatchObject({
        code: 'UNSUPPORTED_VALUE',
        message: expect.stringMatching(/must serialize to a primitive; received function$/),
      });
    }
    const text = toolWith([{ type: 'body', serialization: { contentType: 'text/plain' }, wholeBody: true }]);
    expect(buildHttpRequest(text, { v: null }).body).toBe('null');
  });

  // A list in a JSON body has `null` there, as JSON.stringify writes it
  const outOfJson = PLACES.filter(([, { serialization }]) => serialization?.contentType !== 'application/json');

  it.each(outOfJson)('a list with a place left out is not sent without it in %s', (_place, entry) => {
    const list = Array<number>(3);
    list[0] = 1;

    expect(refusal(toolWith([entry]), { v: list })).toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: expect.stringContaining('must serialize to a primitive; received undefined'),
    });
  });

  it('a list is counted by its length before it is read', () => {
    const list = Array<number>(4_000_000_000);

    for (const [, entry] of outOfJson) expect(refusal(toolWith([entry]), { v: list }).code).toBe('UNSUPPORTED_VALUE');
    const json = toolWith([{ type: 'body', serialization: { contentType: 'application/json' } }]);
    expect(refusal(json, { v: list }).code).toBe('INVALID_JSON');
  });

  it('one that throws while it is read is refused, with the parameter it is of', () => {
    const throwing = (error: unknown) =>
      Object.defineProperty({}, 'v', {
        enumerable: true,
        get: () => {
          throw error;
        },
      });
    const named = "The value of query parameter 'v' (input key 'v') cannot be read:";

    expect(refusal(toolWith([{}]), throwing(new Error('first\nsecond')))).toMatchObject({
      code: 'INVALID_INPUT',
      message: `${named} first`,
      context: { param: 'v', inputKey: 'v', location: 'query' },
    });
    expect(refusal(toolWith([{}]), throwing(5)).message).toBe(`${named} 5`);
    const silent = Object.defineProperty(new Error(), 'message', {
      get: () => {
        throw new Error('no message');
      },
    });
    expect(refusal(toolWith([{}]), throwing(silent)).message).toBe(`${named} it throws an error without a message`);

    const form = { type: 'body' as const, serialization: { contentType: FORM } };
    expect(refusal(toolWith([{ ...form, wholeBody: true }]), { v: throwing(new Error('x')) }).message).toBe(
      "The value of body parameter 'v' (input key 'v') cannot be read: x",
    );
    const security = { scheme: 's', type: 'apiKey' as const, alternatives: [0] };
    expect(refusal(toolWith([{ security }]), throwing(new Error('x')))).toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The request cannot be built: x',
      context: undefined,
    });
  });
});

describe('a refusal', () => {
  it.each<[unknown, string]>([
    ['token', 'a string'],
    [5, 'a number'],
    [[1], 'an array'],
    [null, 'null'],
    [new Uint8Array(2), 'a file or bytes'],
  ])('names the kind of the value: %j is %s', (value, kind) => {
    const tool = toolWith([{ required: true, serialization: { contentType: FORM } }]);
    const { message } = refusal(tool, { v: value });

    if (value === null) expect(message).toBe("Required query parameter 'v' (input key 'v') is missing");
    else expect(message).toBe(`query parameter 'v' is sent as ${FORM}, which needs an object; received ${kind}`);
  });

  it('names the kind of an input that is no object', () => {
    expect(refusal(toolWith([]), 'token').message).toBe('Tool input must be an object; received a string');
  });
});

describe('a cookie value with a comma', () => {
  const credential: Partial<ParameterMapper> = {
    inputKey: 'c',
    type: 'cookie',
    key: 'session',
    security: { scheme: 'c', type: 'apiKey' },
  };
  const cookieOf = (v: unknown) => buildHttpRequest(toolWith([{ type: 'cookie' }, credential]), { v, c: 'k' }).cookies['v'];

  it('is percent-encoded where what follows the comma has the name of a credential cookie', () => {
    expect(cookieOf('a,session=b')).toBe('a%2Csession%3Db');
    expect(cookieOf('a, Session =b')).toBe('a%2C%20Session%20%3Db');
    expect(cookieOf(['a', 'session=b'])).toBe('a,session%3Db');
  });

  it('is sent as it is otherwise', () => {
    for (const value of ['a,b', 'a,lang=en', 'a,session', 'session=b', `a,${'n'.repeat(9_000)}=1`]) {
      expect(cookieOf(value)).toBe(value);
    }
    expect(buildHttpRequest(toolWith([{ type: 'cookie' }]), { v: 'a,session=b' }).cookies['v']).toBe('a,session=b');
  });
});

describe('a cookie value with a comma, for a tool whose credential is a whole Cookie header', () => {
  const credential: Partial<ParameterMapper> = {
    inputKey: 'c',
    type: 'header',
    key: 'Cookie',
    security: { scheme: 'c', type: 'apiKey' },
  };
  const headersOf = (input: object) => buildHttpRequest(toolWith([{ type: 'cookie' }, credential]), { ...input }).headers;

  it('is percent-encoded behind the names of that header', () => {
    expect(headersOf({ v: 'a,sid=b', c: 'sid=1' })).toEqual({ Cookie: 'sid=1; v=a%2Csid%3Db' });
    expect(headersOf({ v: 'a,lang=b', c: 'sid=1' })).toEqual({ Cookie: 'sid=1; v=a,lang=b' });
  });

  it('is percent-encoded behind any name when the header is not in the input', () => {
    expect(headersOf({ v: 'a,lang=b' })).toEqual({ Cookie: 'v=a%2Clang%3Db' });
    expect(headersOf({ v: 'a,b' })).toEqual({ Cookie: 'v=a,b' });
  });
});

describe('an input whose schema takes no object', () => {
  const refuses = (schema: unknown): boolean => {
    try {
      buildHttpRequest(toolWith([{}], { v: schema }), { v: { a: 1 } });
      return false;
    } catch (error) {
      expect(error).toMatchObject({ code: 'UNSUPPORTED_VALUE', message: expect.stringMatching(/takes no object; received an object$/) });
      return true;
    }
  };

  it('is read in schemas that are used in several places, nested and in a cycle', () => {
    const text = { type: 'string' };
    const cycle: Record<string, unknown> = {};
    cycle['anyOf'] = [text, cycle];
    let nested: object = text;
    for (let level = 0; level < 20_000; level++) nested = { allOf: [nested] };

    expect(refuses({ anyOf: [text, text, { oneOf: [text, false] }] })).toBe(true);
    expect(refuses({ allOf: [{ anyOf: [text] }, {}] })).toBe(true);
    expect(refuses(nested)).toBe(true);
    expect(refuses({ anyOf: [text, { type: 'object' }] })).toBe(false);
    expect(refuses({ anyOf: [], allOf: [{}] })).toBe(false);
    expect(refuses(cycle)).toBe(false);
  });
});
