/**
 * The headers a tool has no say in: those the HTTP client or a proxy sets. One list for the header parameters of an
 * operation, the header an `apiKey` scheme names, and the request itself.
 */
import { OpenAPIToolGenerator, SecurityResolver, buildHttpRequest, type McpOpenAPITool, type ParameterMapper } from '../index';
import { isConnectionHeader, isCredentialHeader, isIgnoredHeaderParameter } from '../header-names';

const documentWith = (name: string, security: object[]) => ({
  openapi: '3.1.0',
  info: { title: 't', version: '1' },
  servers: [{ url: 'https://api.test' }],
  components: {
    securitySchemes: { named: { type: 'apiKey', in: 'header', name }, bearer: { type: 'http', scheme: 'bearer' } },
  },
  paths: { '/a': { get: { operationId: 'get', security, responses: { 200: { description: 'ok' } } } } },
});

const toolWith = (entry: Partial<ParameterMapper>): McpOpenAPITool => ({
  name: 't',
  description: 't',
  inputSchema: { type: 'object' },
  mapper: [{ inputKey: 'v', type: 'header', key: 'X-A', ...entry }],
  metadata: { path: '/a', method: 'get', servers: [{ url: 'https://api.test' }] },
});

describe('the headers a tool has no say in', () => {
  it.each([
    // name, sent by the client, no parameter, a scheme can name it
    ['Host', true, true, false],
    ['Content-Length', true, true, false],
    ['X-Forwarded-Host', false, true, false],
    ['X-HTTP-Method-Override', false, true, false],
    ['Content-Type', false, true, false],
    ['Authorization', false, true, true],
    ['Cookie', false, true, true],
    ['Accept', false, true, true],
    ['X-API-Key', false, false, true],
  ])('%s', (name, connection, ignored, credential) => {
    for (const spelling of [name, name.toLowerCase(), name.toUpperCase()]) {
      expect(isConnectionHeader(spelling)).toBe(connection);
      expect(isIgnoredHeaderParameter(spelling)).toBe(ignored);
      expect(isCredentialHeader(spelling)).toBe(credential);
    }
  });

  it('a requirement of a scheme that names one is dropped, like that of a scheme that cannot be sent', async () => {
    const only = await OpenAPIToolGenerator.fromJSON(documentWith('Host', [{ named: [] }]));
    expect(await only.generateTools()).toEqual([]);
    expect(only.getDiagnostics()).toEqual([
      expect.objectContaining({
        code: 'UNSUPPORTED_SECURITY_SCHEME',
        message: expect.stringContaining('which is sent in the header "Host", which the HTTP client or a proxy sets'),
      }),
      expect.objectContaining({ code: 'UNSATISFIABLE_SECURITY' }),
    ]);

    const choice = await OpenAPIToolGenerator.fromJSON(documentWith('Host', [{ named: [] }, { bearer: [] }]));
    const [tool] = await choice.generateTools();
    expect(tool.mapper.map(({ key }) => key)).toEqual(['Authorization']);
  });

  it('an entry of a tool made elsewhere is refused where it has a value', async () => {
    const security = { scheme: 's', type: 'apiKey' as const, apiKeyName: 'Forwarded' };
    const credential = toolWith({ key: 'Forwarded', security });

    expect(buildHttpRequest(credential, {}).headers).toEqual({});
    expect(() => buildHttpRequest(credential, { v: 'x' })).toThrow(
      expect.objectContaining({
        code: 'INVALID_HEADER_NAME',
        message: "Header 'Forwarded' cannot be sent for a credential of a tool (input key 'v'): the HTTP client or a proxy sets it",
        context: { header: 'Forwarded', inputKey: 'v' },
      }),
    );
    await expect(new SecurityResolver().resolve(credential.mapper, { apiKey: 'x' })).rejects.toMatchObject({
      code: 'INVALID_HEADER_NAME',
    });
    expect(() => buildHttpRequest(toolWith({ key: 'Content-Length' }), { v: 1 })).toThrow("for a parameter of a tool");
    expect(buildHttpRequest(toolWith({ key: 'Forwarded' }), { v: 'x' }).headers).toEqual({ Forwarded: 'x' });
  });
});
