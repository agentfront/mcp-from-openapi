/** Tests for security elicitation descriptors */
import { deriveSecurityElicitations } from '../elicitation';
import { OpenAPIToolGenerator } from '../generator';
import type { McpOpenAPITool } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const toolWith = (extras: Partial<McpOpenAPITool>): McpOpenAPITool => ({
  name: 't',
  description: 'd',
  inputSchema: { type: 'object', properties: {} },
  mapper: [],
  metadata: { path: '/t', method: 'get' },
  ...extras,
});

const mapperEntry = (security: any): any => ({
  inputKey: security.scheme,
  type: 'header',
  key: 'Authorization',
  required: true,
  security,
});

describe('deriveSecurityElicitations', () => {
  it('returns an empty array for tools without security', () => {
    expect(deriveSecurityElicitations(toolWith({}))).toEqual([]);
  });

  it('describes bearer tokens with format hints', () => {
    const [e] = deriveSecurityElicitations(
      toolWith({ mapper: [mapperEntry({ scheme: 'auth', type: 'http', httpScheme: 'bearer', bearerFormat: 'JWT' })] }),
    );
    expect(e.scheme).toBe('auth');
    expect(e.message).toBe('Provide the bearer token for "auth".');
    expect(e.requestedSchema.properties['token'].description).toBe('HTTP bearer authentication token (JWT).');
    expect(e.requestedSchema.required).toEqual(['token']);
  });

  it('defaults http schemes to bearer and skips the format suffix when absent', () => {
    const [e] = deriveSecurityElicitations(toolWith({ mapper: [mapperEntry({ scheme: 'auth', type: 'http' })] }));
    expect(e.requestedSchema.properties['token'].description).toBe('HTTP bearer authentication token.');
  });

  it('requests username and password for basic and digest', () => {
    for (const httpScheme of ['basic', 'digest', 'Basic']) {
      const [e] = deriveSecurityElicitations(
        toolWith({ mapper: [mapperEntry({ scheme: 's', type: 'http', httpScheme })] }),
      );
      expect(e.message).toBe(`Provide HTTP ${httpScheme.toLowerCase()} credentials for "s".`);
      expect(e.requestedSchema.required).toEqual(['username', 'password']);
    }
  });

  it('describes api keys with their wire name and location', () => {
    const [e] = deriveSecurityElicitations(
      toolWith({ mapper: [mapperEntry({ scheme: 'key', type: 'apiKey', apiKeyName: 'X-API-Key', apiKeyIn: 'query' })] }),
    );
    expect(e.requestedSchema.properties['apiKey'].description).toBe('API key "X-API-Key" sent via query.');
    const [d] = deriveSecurityElicitations(toolWith({ mapper: [mapperEntry({ scheme: 'key', type: 'apiKey' })] }));
    expect(d.requestedSchema.properties['apiKey'].description).toBe('API key "key" sent via header.');
  });

  it('describes oauth2 and openIdConnect with scopes', () => {
    const [e] = deriveSecurityElicitations(
      toolWith({ mapper: [mapperEntry({ scheme: 'oauth', type: 'oauth2', scopes: ['read', 'write'] })] }),
    );
    expect(e.message).toBe('Provide an OAuth2 access token for "oauth". Scopes: read, write.');
    expect(e.requestedSchema.required).toEqual(['accessToken']);
    const [o] = deriveSecurityElicitations(toolWith({ mapper: [mapperEntry({ scheme: 'oidc', type: 'openIdConnect' })] }));
    expect(o.message).toBe('Provide an OAuth2 access token for "oidc".');
  });

  it('quotes, cuts and escapes a text of the document that is no plain word', () => {
    const describe = (security: object) => {
      const [{ message, requestedSchema }] = deriveSecurityElicitations(toolWith({ mapper: [mapperEntry(security)] }));
      return [message, ...Object.values(requestedSchema.properties).map(({ description }) => description)];
    };

    expect(describe({ scheme: 'a "b"\n', type: 'http', httpScheme: 'x: y', bearerFormat: 'see example.test' })).toEqual([
      'Provide the "x: y" token for "a \\"b\\"\\n".',
      'HTTP "x: y" authentication token ("see example.test").',
    ]);
    expect(describe({ scheme: 'n'.repeat(200), type: 'apiKey', apiKeyIn: 'a.b' })).toEqual([
      `Provide the API key for "${'n'.repeat(128)}...".`,
      `API key "${'n'.repeat(128)}..." sent via "a.b".`,
    ]);
  });

  it('shows as many scopes as fit, and quotes one with a space', () => {
    const messageOf = (scopes: string[]) =>
      deriveSecurityElicitations(toolWith({ mapper: [mapperEntry({ scheme: 's', type: 'oauth2', scopes })] }))[0].message;

    expect(messageOf(['read:user', 'https://api.test/auth/mail', 'a b'])).toBe(
      'Provide an OAuth2 access token for "s". Scopes: read:user, https://api.test/auth/mail, "a b".',
    );
    expect(messageOf(Array.from({ length: 1_000 }, () => 'x'.repeat(98)))).toBe(
      `Provide an OAuth2 access token for "s". Scopes: ${`${'x'.repeat(98)}, `.repeat(10)}and 990 more.`,
    );
  });

  it('skips schemes without elicitable credentials and dedupes repeats', () => {
    const tool = toolWith({
      mapper: [
        mapperEntry({ scheme: 'mtls', type: 'mutualTLS' }),
        mapperEntry({ scheme: 'auth', type: 'http' }),
        mapperEntry({ scheme: 'auth', type: 'http' }),
      ],
    });
    const result = deriveSecurityElicitations(tool);
    expect(result).toHaveLength(1);
    expect(result[0].scheme).toBe('auth');
  });

  it('falls back to metadata.security when the mapper carries none', () => {
    const tool = toolWith({
      metadata: {
        path: '/t',
        method: 'get',
        security: [
          { scheme: 'key', type: 'apiKey', name: 'X-Key', in: 'cookie' },
          { scheme: 'key', type: 'apiKey', name: 'X-Key', in: 'cookie' },
          { scheme: 'oauth', type: 'oauth2', scopes: ['a'] },
        ],
      },
    });
    const result = deriveSecurityElicitations(tool);
    expect(result).toHaveLength(2);
    expect(result[0].requestedSchema.properties['apiKey'].description).toBe('API key "X-Key" sent via cookie.');
    expect(result[1].scheme).toBe('oauth');
  });

  it('derives from a generated tool end-to-end', async () => {
    const spec: any = {
      openapi: '3.0.0',
      info: { title: 'Sec API', version: '1.0.0' },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      paths: {
        '/me': {
          get: { operationId: 'me', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        },
      },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(spec, { validate: false });
    const tool = await generator.generateTool('/me', 'get');
    const [e] = deriveSecurityElicitations(tool);
    expect(e.scheme).toBe('bearerAuth');
    expect(e.requestedSchema.properties['token'].description).toBe('HTTP bearer authentication token (JWT).');
  });
});
