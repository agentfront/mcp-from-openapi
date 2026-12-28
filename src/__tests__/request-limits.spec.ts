/**
 * The two limits of a request `buildHttpRequest` makes: the length of one name, and of all the text a request writes
 * again for each item of a list and each property below a name.
 */
import { RequestBuildError, buildHttpRequest, type McpOpenAPITool, type ParameterMapper } from '../index';

const FORM = 'application/x-www-form-urlencoded';
const MULTIPART = 'multipart/form-data';

function toolWith(entry: Partial<ParameterMapper>, path = '/t'): McpOpenAPITool {
  return {
    name: 't',
    description: 't',
    inputSchema: { type: 'object' },
    mapper: [{ inputKey: 'v', key: 'v', type: 'query', ...entry }],
    metadata: { path, method: 'post', servers: [{ url: 'https://api.test' }] },
  };
}

function refusal(tool: McpOpenAPITool, v: unknown): RequestBuildError {
  try {
    buildHttpRequest(tool, { v });
  } catch (error) {
    if (error instanceof RequestBuildError) return error;
    throw error;
  }
  throw new Error('the request was built');
}

const list = (count: number): number[] => Array.from({ length: count }, () => 1);
const body = (contentType: string, encoding?: Record<string, object>): Partial<ParameterMapper> => ({
  type: 'body',
  wholeBody: true,
  serialization: { contentType, ...(encoding && { encoding }) },
});

describe('the text a request repeats', () => {
  const name = 'n'.repeat(4_000);

  it.each<[string, Partial<ParameterMapper>, (count: number) => unknown]>([
    ['the name of a list in the query', { key: name }, list],
    ['a deepObject name', { style: 'deepObject' }, (count) => ({ [name]: { a: list(count) } })],
    ['the name of a list of cookies', { type: 'cookie', key: name, style: 'cookie' }, list],
    ['the name of a list in a path', { type: 'path', key: name, style: 'matrix', explode: true }, list],
    ['the name of a list in a form', body(FORM), (count) => ({ [name]: list(count) })],
    ['the name of a list in a form of a form', body(FORM, { a: { contentType: FORM } }), (count) => ({ a: { [name]: list(count) } })],
    ['the name of a list in a multipart body', body(MULTIPART), (count) => ({ [name]: list(count) })],
    ['the name of a styled field of one', body(MULTIPART, { [name]: { style: 'form' } }), (count) => ({ [name]: list(count) })],
    ['the header of each part', body(MULTIPART, { a: { headers: { 'X-A': { schema: { const: name } } } } }), (count) => ({ a: list(count) })],
    ['the media type of each part', body(MULTIPART, { a: { contentType: `text/plain; a=${name}` } }), (count) => ({ a: list(count) })],
  ])('has at most 4,194,304 characters: %s', (_what, entry, valueOf) => {
    const tool = toolWith(entry, entry.type === 'path' ? `/t/{${name}}` : '/t');

    expect(() => buildHttpRequest(tool, { v: valueOf(1_000) })).not.toThrow();
    const { code, message } = refusal(tool, valueOf(1_100));
    expect(code).toBe('UNSUPPORTED_VALUE');
    expect(message).toContain('makes the request repeat more than 4194304 characters');
    expect(message.length).toBeLessThan(600);
  });

  it('is counted once for the whole request, and an empty list adds nothing to it', () => {
    const tool = toolWith(body(FORM));
    const lists = (count: number) => Object.fromEntries(['a', 'b', 'c'].map((end) => [name + end, list(count)]));

    expect(() => buildHttpRequest(tool, { v: lists(340) })).not.toThrow();
    expect(refusal(tool, lists(360)).code).toBe('UNSUPPORTED_VALUE');
    expect(refusal(tool, { [name]: [], ...lists(360) }).code).toBe('UNSUPPORTED_VALUE');
  });

  it('is that of a header the document gives for each part of a multipart body too, whichever field it is of', () => {
    const headers = { 'X-A': { schema: { const: 'h'.repeat(1_000_000) } } };
    const fields = (count: number) => {
      const names = Array.from({ length: count }, (_, index) => `f${index}`);
      const tool = toolWith(body(MULTIPART, Object.fromEntries(names.map((name) => [name, { headers }]))));
      return () => buildHttpRequest(tool, { v: Object.fromEntries(names.map((name) => [name, new Blob(['1'])])) });
    };

    expect((fields(4)().body as Blob).size).toBeGreaterThan(4_000_000);
    expect(fields(5)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_VALUE' }));
  });

  it('leaves out a value the input gives once, whatever its length', () => {
    const text = 'x'.repeat(5_000_000);

    expect(buildHttpRequest(toolWith({}), { v: text }).url).toHaveLength(5_000_021);
    expect(buildHttpRequest(toolWith(body(FORM)), { v: { [text]: 1 } }).body).toHaveLength(5_000_002);
  });
});

describe('a multipart body of many parts', () => {
  it('counts what stands around each part, where the builder writes the parts itself', () => {
    const tool = toolWith(body(MULTIPART));
    const objects = (count: number) => ({ a: Array.from({ length: count }, () => ({})) });

    expect(buildHttpRequest(tool, { v: objects(30_000) }).body).toBeInstanceOf(Blob);
    expect(refusal(tool, objects(33_000))).toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: expect.stringContaining('a boundary and the headers of a field with each part of a multipart body'),
      context: { param: 'a', location: 'body' },
    });
    // `FormData` writes parts that are texts
    expect(buildHttpRequest(tool, { v: { a: list(33_000) } }).body).toBeInstanceOf(FormData);
  });
});

describe('the length of a name', () => {
  const longest = 'n'.repeat(8_192);

  it.each<[string, Partial<ParameterMapper>, string]>([
    ['the query', {}, `https://api.test/t?${longest}=1`],
    ['a whole query', { wholeQuery: true, serialization: { contentType: FORM } }, `https://api.test/t?${longest}=1`],
    ['the cookies', { type: 'cookie', style: 'cookie' }, 'https://api.test/t'],
  ])('is at most 8,192 characters where the input chooses it: %s', (_what, entry, url) => {
    const tool = toolWith(entry);

    expect(buildHttpRequest(tool, { v: { [longest]: 1 } }).url).toBe(url);
    expect(refusal(tool, { [`${longest}n`]: 1 })).toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: expect.stringMatching(/^The input of \w+ parameter 'v' .* a name of 8193 characters; a name has at most 8192$/),
      context: { param: 'v', inputKey: 'v', location: entry.type ?? 'query' },
    });
  });

  it('is at most 8,192 characters where the document gives it, for a parameter with a value', () => {
    const tool = toolWith({ key: `${longest}n` });

    expect(buildHttpRequest(tool, {}).url).toBe('https://api.test/t');
    expect(refusal(tool, 1)).toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: `The name of query parameter '${'n'.repeat(256)}...' has 8193 characters; a name has at most 8192`,
    });
    const credential = toolWith({ key: `${longest}n`, security: { scheme: 's', type: 'apiKey' } });
    expect(refusal(credential, 'k').code).toBe('UNSUPPORTED_VALUE');
  });
});

describe('a name with many brackets', () => {
  const nested = (depth: number, last: string) => `a${'[b]'.repeat(depth)}[${last}]`;
  const tool = (depth: number) => toolWith({ style: 'deepObject', key: 'a' }, `/t?${nested(depth, 'x')}=1`);
  const refuses = (depth: number): boolean => {
    const value = Array.from({ length: depth }).reduce<object>((inner) => ({ b: inner }), { y: 1 });
    try {
      buildHttpRequest(tool(depth), { v: value });
      return false;
    } catch (error) {
      expect(error).toMatchObject({ code: 'RESERVED_NAME' });
      return true;
    }
  };

  it('is told from another one by its first 64 parts', () => {
    expect(refuses(62)).toBe(false);
    expect(refuses(63)).toBe(true);
  });
});

describe('a path value the path names more than once', () => {
  const tool = toolWith({ type: 'path' }, `/t${'/{v}'.repeat(10)}?a={v}&b={v}`);

  it('is written in each place', () => {
    expect(buildHttpRequest(tool, { v: 'x' }).url).toBe(`https://api.test/t${'/x'.repeat(10)}?a=x&b=x`);
  });

  it('counts as text the request repeats', () => {
    const text = 'x'.repeat(381_300);

    expect(buildHttpRequest(tool, { v: text }).url.length).toBeGreaterThan(4_500_000);
    expect(refusal(tool, `${text}xx`)).toMatchObject({ code: 'UNSUPPORTED_VALUE', context: { param: 'v', location: 'path' } });
  });

  it('is a name of at most 8,192 characters behind the path too', () => {
    const named = toolWith({}, `/t?${'n'.repeat(8_193)}=1`);

    expect(refusal(named, 1)).toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: 'The query in the path of this tool has a name of 8193 characters; a name has at most 8192',
    });
  });
});
