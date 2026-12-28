/**
 * What `SecurityResolver` takes from the host: a credential is a text, a cookie fits in the Cookie header, a signature in
 * its header, and a mapper has the shape the generator gives it.
 */
import { RequestBuildError, SecurityResolver, buildHttpRequest, type McpOpenAPITool, type ParameterMapper, type SecurityContext } from '../index';

const resolver = new SecurityResolver();
const entry = (type: ParameterMapper['type'], key: string, security: object = {}): ParameterMapper => ({
  inputKey: 'c',
  type,
  key,
  security: { scheme: 's', type: 'apiKey', apiKeyName: key, ...security },
});
const bearer = entry('header', 'Authorization', { type: 'http', httpScheme: 'bearer' });
const signed = entry('header', 'Authorization', { scheme: 'hmac', type: 'http', httpScheme: 'hmac' });
const request = { method: 'GET', url: 'https://api.test', headers: { 'X-A': '1' } };

describe('a credential of the context', () => {
  it('is refused when it is no text, with the kind of the value', async () => {
    for (const [mapper, context, kind] of [
      [bearer, { jwt: { token: 'k' } }, 'an object'],
      [bearer, { customResolver: () => ['k'] }, 'an array'],
      [entry('query', 'key'), { apiKeys: { key: () => 'k' } }, 'a function'],
      [entry('header', 'Authorization', { type: 'http', httpScheme: 'digest' }), { digest: { username: {} } }, 'an object'],
    ] as const) {
      await expect(resolver.resolve([mapper], context as unknown as SecurityContext)).rejects.toMatchObject({
        code: 'UNSUPPORTED_VALUE',
        message: `The credential of security scheme 's' must be a string; received ${kind}`,
        context: { scheme: 's' },
      });
    }
  });

  it('is sent as its text when it is a number, and is none when it is empty', async () => {
    const custom = (value: unknown) => ({ customResolver: () => value }) as unknown as SecurityContext;

    expect((await resolver.resolve([bearer], custom(5))).headers).toEqual({ Authorization: '5' });
    for (const value of ['', null, false]) expect((await resolver.resolve([bearer], custom(value))).headers).toEqual({});
  });

  it('for the query can hold every character that has an encoding', async () => {
    expect((await resolver.resolve([entry('query', 'key')], { apiKey: 'a&b\n' })).query).toEqual({ key: 'a&b\n' });
    await expect(resolver.resolve([entry('query', 'key')], { apiKey: 'a\ud800' })).rejects.toMatchObject({ code: 'INVALID_TEXT' });
  });

  it('of digest authentication needs a user name', async () => {
    const digest = entry('header', 'Authorization', { type: 'http', httpScheme: 'digest' });
    const context = { digest: { realm: 'r' } } as unknown as SecurityContext;

    expect((await resolver.resolve([digest], context)).headers).toEqual({});
    expect(await resolver.checkMissingSecurity([digest], context)).toEqual(['s']);
  });

  it('has any name of a scheme as its own key', async () => {
    const apiKeys = JSON.parse('{ "__proto__": "k" }') as Record<string, string>;

    expect(Object.entries((await resolver.resolve([entry('query', '__proto__')], { apiKeys })).query)).toEqual([['__proto__', 'k']]);
  });
});

describe('a client certificate or a signature generator of null', () => {
  it('is none: the credential of the next alternative is sent', async () => {
    const certificate = { clientCertificates: [{ scheme: 'tls', alternatives: [0] }] };
    const token = { ...bearer, security: { ...bearer.security!, alternatives: [1], ...certificate } };
    const signature = { ...signed, security: { ...signed.security!, alternatives: [0] } };
    const context = { jwt: 't', clientCertificate: null, signatureGenerator: null } as unknown as SecurityContext;
    const sent = { headers: { Authorization: 'Bearer t' }, query: {}, cookies: {} };

    expect(await resolver.resolve([token], context)).toEqual(sent);
    expect(await resolver.resolve([signature, { ...bearer, security: { ...bearer.security!, alternatives: [1] } }], context)).toEqual(sent);
  });
});

describe('the cookies of the context', () => {
  it('are sent as they are, with quotes, spaces and commas', async () => {
    const cookies = { sid: '"a b, c"', 'a[b]': '1', none: undefined as never };

    expect((await resolver.resolve([], { cookies })).cookies).toEqual(cookies);
  });

  it('are refused where they would end their pair in the Cookie header', async () => {
    await expect(resolver.resolve([], { cookies: { sid: 'a; b=1' } })).rejects.toMatchObject({
      code: 'INVALID_COOKIE_VALUE',
      message: "Cookie 'sid' cannot be sent: its value in the context has characters that break the Cookie header",
    });
    await expect(resolver.resolve([], { cookies: { sid: {} as never } })).rejects.toMatchObject({ code: 'INVALID_COOKIE_VALUE' });
    await expect(resolver.resolve([], { cookies: { 'a b': '1' } })).rejects.toMatchObject({
      code: 'INVALID_COOKIE_NAME',
      message: "Cookie 'a b' cannot be sent: its name in the context is not a valid cookie name",
    });
  });
});

describe('a signature', () => {
  it('is checked like any header value', async () => {
    const sign = (signature: unknown) =>
      resolver.signRequest([signed], request, { signatureGenerator: () => signature as string });

    await expect(sign('k')).resolves.toEqual({ 'X-A': '1', Authorization: 'k' });
    await expect(sign('a\nb')).rejects.toMatchObject({ code: 'INVALID_HEADER_VALUE' });
    await expect(sign('')).rejects.toMatchObject({
      code: 'UNSUPPORTED_VALUE',
      message: "The signatureGenerator gives no signature for security scheme 'hmac'",
    });
  });

  it('needs a generator only where a scheme of the tool is signed', async () => {
    await expect(resolver.signRequest([signed], request, {})).rejects.toBeInstanceOf(RequestBuildError);
    await expect(resolver.signRequest([bearer], request, {})).resolves.toEqual(request.headers);
  });
});

describe('the security data of a mapper entry', () => {
  it.each([
    [null, 'must have an object as its security; received null'],
    [{ scheme: 5 }, 'must have a string as its security.scheme; received 5'],
    [{ scheme: 's', httpScheme: 5 }, 'must have a string as its security.httpScheme; received 5'],
    [{ scheme: 's', alternatives: 5 }, 'must have a list of numbers as its security.alternatives'],
    [{ scheme: 's', alternatives: [0], alternativeScopes: [5] }, 'must have a list of lists as its security.alternativeScopes'],
    [{ scheme: 's', clientCertificates: [5] }, 'must have a list of schemes and their alternatives as its security.clientCertificates'],
  ])('is refused in another shape than the generator gives it: %j', async (security, problem) => {
    const mapper = [{ inputKey: 'c', type: 'header', key: 'X-A', security }] as unknown as ParameterMapper[];
    const tool = { name: 't', mapper, metadata: { path: '/a', method: 'get' } } as unknown as McpOpenAPITool;
    const expected = { code: 'INVALID_TOOL', message: `Mapper entry 0 ${problem}`, context: { index: 0 } };

    expect(() => buildHttpRequest(tool, {})).toThrow(expect.objectContaining(expected));
    await expect(resolver.resolve(mapper, {})).rejects.toMatchObject(expected);
    await expect(resolver.checkMissingSecurity(mapper, {})).rejects.toMatchObject(expected);
    await expect(resolver.signRequest(mapper, request, {})).rejects.toMatchObject(expected);
  });
});
