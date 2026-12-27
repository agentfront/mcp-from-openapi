import type { ParameterMapper, SecurityParameterInfo, SecurityRequirement, ToolMetadata } from './types';
import { setOwnProperty } from 'openapi-spec';
import { RequestBuildError } from './errors';
import {
  assertCookieName,
  assertCookieValue,
  assertHeaderOfTool,
  assertHeaderSafe,
  assertMapper,
  assertWellFormed,
  clientCertificatesOf,
  entriesByAlternative,
  isPrimitive,
  kindOf,
} from './request-builder';
import { shown } from './request-url';

/**
 * Context for resolving security parameters
 * Frameworks should implement this interface based on their auth system
 */
export interface SecurityContext {
  /**
   * JWT/Bearer token
   */
  jwt?: string;

  /**
   * Basic auth credentials (base64 encoded "username:password")
   */
  basic?: string;

  /**
   * Digest auth credentials
   * Object with username, password, realm, nonce, etc.
   */
  digest?: DigestAuthCredentials;

  /**
   * API key (single key for backward compatibility)
   */
  apiKey?: string;

  /**
   * Multiple API keys by name
   * Use this when API requires different keys for different purposes
   * @example { 'X-API-Key': 'key1', 'X-Client-Id': 'client123' }
   */
  apiKeys?: Record<string, string>;

  /**
   * OAuth2 access token
   */
  oauth2Token?: string;

  /**
   * Client certificate for mutual TLS (mTLS)
   */
  clientCertificate?: ClientCertificate;

  /**
   * Private key for signature-based auth (HMAC, AWS Signature V4, etc.)
   */
  privateKey?: string;

  /**
   * Public key (if needed for verification)
   */
  publicKey?: string;

  /**
   * HMAC secret for HMAC-based authentication
   */
  hmacSecret?: string;

  /**
   * AWS credentials for AWS Signature V4
   */
  awsCredentials?: AWSCredentials;

  /**
   * Custom headers for proprietary authentication
   * @example { 'X-Custom-Auth': 'custom-value' }
   */
  customHeaders?: Record<string, string>;

  /**
   * Session cookies
   */
  cookies?: Record<string, string>;

  /**
   * Custom resolver for framework-specific auth
   * @param security - Security parameter info from mapper
   * @returns The auth value to use, or undefined if not available
   */
  customResolver?: (security: SecurityParameterInfo) => string | Promise<string | undefined>;

  /**
   * Signature generator for signature-based auth
   * @param data - Data to sign (typically the request)
   * @param security - Security parameter info
   * @returns The signature or signed value
   */
  signatureGenerator?: (data: SignatureData, security: SecurityParameterInfo) => string | Promise<string>;
}

/**
 * Digest authentication credentials
 */
export interface DigestAuthCredentials {
  username: string;
  password: string;
  realm?: string;
  nonce?: string;
  uri?: string;
  qop?: string;
  nc?: string;
  cnonce?: string;
  response?: string;
  opaque?: string;
}

/**
 * Client certificate for mTLS
 */
export interface ClientCertificate {
  /**
   * Certificate in PEM format
   */
  cert: string;

  /**
   * Private key in PEM format
   */
  key: string;

  /**
   * Passphrase for encrypted key
   */
  passphrase?: string;

  /**
   * CA certificates
   */
  ca?: string | string[];
}

/**
 * AWS credentials for Signature V4
 */
export interface AWSCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
  service?: string;
}

/**
 * Data to be signed for signature-based auth
 */
export interface SignatureData {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timestamp?: number;
}

/**
 * Resolved security parameters ready to be added to HTTP request
 */
export interface ResolvedSecurity {
  /**
   * Headers to add to the request
   */
  headers: Record<string, string>;

  /**
   * Query parameters to add to the request
   */
  query: Record<string, string>;

  /**
   * Cookie values to add to the request
   */
  cookies: Record<string, string>;

  /**
   * Client certificate for mTLS (if applicable)
   */
  clientCertificate?: ClientCertificate;

  /**
   * Whether signature-based auth is required
   * If true, you need to call signRequest() before sending
   */
  requiresSignature?: boolean;

  /**
   * Signature metadata (if signature-based auth is used)
   */
  signatureInfo?: {
    /** The last signature scheme applied */
    scheme: string;
    /** Every signature scheme applied, the ones `signRequest` signs when given this result */
    schemes?: string[];
    algorithm?: string;
  };
}

/**
 * A credential of the host as text, `undefined` for none. An object or a function has no text that is one: it is refused,
 * rather than sent as `[object Object]`.
 */
function credentialText(value: unknown, { scheme }: SecurityParameterInfo): string | undefined {
  if (!value) return undefined;
  if (isPrimitive(value)) return String(value);
  throw new RequestBuildError(
    `The credential of security scheme '${shown(scheme)}' must be a string; received ${kindOf(value)}`,
    { scheme },
    'UNSUPPORTED_VALUE',
  );
}

/**
 * Refuses a cookie of the host that would end its pair in the Cookie header. A space, a quote and a comma in a value stay:
 * the host knows its server.
 */
function assertHostCookie(name: string, value: unknown): void {
  if (!/^[\x21-\x2b\x2d-\x3a\x3c\x3e-\x7e\x80-\xff]+$/.test(name)) {
    throw new RequestBuildError(`Cookie '${shown(name)}' cannot be sent: its name in the context is not a valid cookie name`, { cookie: name }, 'INVALID_COOKIE_NAME');
  }
  // eslint-disable-next-line no-control-regex
  if ((value ?? '') !== '' && (!isPrimitive(value) || /[\x00-\x1f\x7f;]|[^\x00-\xff]/.test(String(value)))) {
    throw new RequestBuildError(
      `Cookie '${shown(name)}' cannot be sent: its value in the context has characters that break the Cookie header`,
      { cookie: name },
      'INVALID_COOKIE_VALUE',
    );
  }
}

/** `record[key]` when it is an own, non-empty value: a key such as `constructor` is never read from the prototype */
function ownValue(record: Record<string, string> | undefined, key: string | undefined): string | undefined {
  if (record === undefined || key === undefined || !Object.hasOwn(record, key)) return undefined;
  return record[key] || undefined;
}

/**
 * The credential entries a call applies: every entry, or with a choice of Security Requirement objects
 * (`security.alternatives`) those of the first alternative whose entries are all filled and whose client
 * certificate (`security.clientCertificates`) the context holds; `undefined` when no alternative is.
 */
function appliedEntries(
  entries: ParameterMapper[],
  filled: (entry: ParameterMapper) => boolean,
  hasCertificate: boolean,
): ParameterMapper[] | undefined {
  const alternatives = entriesByAlternative(entries);
  if (alternatives.size === 0) return entries;
  const needCertificate = new Set(clientCertificatesOf(entries).flatMap((certificate) => certificate.alternatives));
  const first = [...new Set([...alternatives.keys(), ...needCertificate])]
    .sort((a, b) => a - b)
    .find((index) => (hasCertificate || !needCertificate.has(index)) && (alternatives.get(index) ?? []).every(filled));
  return first === undefined ? undefined : (alternatives.get(first) ?? []);
}

/** `entry`, or one entry per alternative when the alternatives ask it for different scopes (`alternativeScopes`) */
function perAlternative(entry: ParameterMapper): ParameterMapper[] {
  const { alternatives, alternativeScopes, ...security } = entry.security!;
  if (alternatives === undefined || alternativeScopes === undefined) return [entry];
  return alternatives.map((alternative, position) => ({
    ...entry,
    security: { ...security, alternatives: [alternative], scopes: alternativeScopes[position] },
  }));
}

/** Whether the mapper has exactly one apiKey scheme, the only case `SecurityContext.apiKey` is used for */
function singleApiKeyScheme(mappers: ParameterMapper[]): boolean {
  const apiKeySchemes = mappers.filter((mapper) => mapper.security?.type === 'apiKey').map((mapper) => mapper.security!.scheme);
  return new Set(apiKeySchemes).size === 1;
}

/**
 * Security resolver that maps OpenAPI security requirements to actual auth values
 *
 * This helper handles security parameters from any OpenAPI spec, regardless of
 * custom naming (BearerAuth, JWT, Authorization, etc.). It uses the mapper's
 * security metadata to determine the auth type and format.
 *
 * @example
 * ```typescript
 * // In FrontMCP
 * const resolver = new SecurityResolver();
 * const resolved = await resolver.resolve(tool.mapper, {
 *   jwt: context.authInfo.jwt,
 *   apiKey: process.env.API_KEY
 * });
 *
 * // Set resolved.headers last, through Headers, so a credential replaces another header in any case
 * const headers = new Headers(otherHeaders);
 * for (const [name, value] of Object.entries(resolved.headers)) headers.set(name, value);
 * fetch(url, { headers });
 * ```
 *
 * @example
 * ```typescript
 * // Custom resolver for framework-specific auth
 * const resolved = await resolver.resolve(tool.mapper, {
 *   customResolver: (security) => {
 *     if (security.type === 'http' && security.httpScheme === 'bearer') {
 *       return myFramework.getAuthToken();
 *     }
 *     return undefined;
 *   }
 * });
 * ```
 */
export class SecurityResolver {
  /**
   * Resolve security parameters from mapper entries
   *
   * @param mappers - Parameter mappers from the tool definition
   * @param context - Security context with auth values or custom resolver
   * @returns Resolved headers, query params, and cookies with auth applied
   */
  async resolve(mappers: ParameterMapper[], context: SecurityContext): Promise<ResolvedSecurity> {
    const resolved: ResolvedSecurity = {
      headers: {},
      query: {},
      cookies: {},
    };

    // Add client certificate if available (for mTLS)
    if (context.clientCertificate) {
      resolved.clientCertificate = context.clientCertificate;
    }

    // The signature schemes applied, which signRequest() signs later
    const signatureSchemes: string[] = [];
    const { applied, values } = await this.credentials(mappers, context);

    for (const mapper of applied ?? []) {
      if (this.isSignatureBasedAuth(mapper.security!)) {
        signatureSchemes.push(mapper.security!.scheme);
        continue;
      }

      const authValue = values.get(mapper);
      if (!authValue) {
        // Auth value not available - skip this security requirement
        // Framework may want to throw an error or log a warning
        continue;
      }

      // Apply to the correct location
      const headerName = mapper.key;

      // A value that cannot be sent there is refused, as buildHttpRequest refuses it
      if (mapper.type === 'header') {
        assertHeaderOfTool(mapper);
        assertHeaderSafe(headerName, authValue);
        setOwnProperty(resolved.headers, headerName, authValue);
      } else if (mapper.type === 'query') {
        // Any other character can be sent, percent-encoded by who writes the query
        assertWellFormed(authValue, headerName, 'query');
        setOwnProperty(resolved.query, headerName, authValue);
      } else if (mapper.type === 'cookie') {
        assertCookieName(headerName);
        assertCookieValue(headerName, authValue);
        setOwnProperty(resolved.cookies, headerName, authValue);
      }
    }

    // Add context cookies if available
    if (context.cookies) {
      for (const [name, value] of Object.entries(context.cookies)) assertHostCookie(name, value);
      resolved.cookies = { ...resolved.cookies, ...context.cookies };
    }

    // Add signature metadata if needed
    if (signatureSchemes.length > 0) {
      resolved.requiresSignature = true;
      resolved.signatureInfo = { scheme: signatureSchemes[signatureSchemes.length - 1], schemes: signatureSchemes };
    }

    return resolved;
  }

  /**
   * The credential entries of `mappers` (`perAlternative`), the value the context gives each (none for a signature
   * entry, which `signRequest` signs), whether each is filled, and the entries a call applies (`appliedEntries`).
   */
  private async credentials(mappers: ParameterMapper[], context: SecurityContext) {
    assertMapper(mappers);
    const entries = mappers.filter((mapper) => mapper.security !== undefined).flatMap(perAlternative);
    const fallbackApiKey = singleApiKeyScheme(mappers);
    const values = new Map<ParameterMapper, string | undefined>();
    for (const entry of entries) {
      if (!this.isSignatureBasedAuth(entry.security!)) {
        values.set(entry, await this.resolveAuthValue(entry.security!, context, fallbackApiKey));
      }
    }
    // A signature entry is filled by signRequest, which needs a signatureGenerator
    const filled = (entry: ParameterMapper): boolean =>
      this.isSignatureBasedAuth(entry.security!) ? context.signatureGenerator !== undefined : Boolean(values.get(entry));
    const applied = appliedEntries(entries, filled, context.clientCertificate !== undefined);
    return { entries, values, filled, applied };
  }

  /**
   * The credential entries `signRequest` signs (the signature ones among them): every one without a choice of
   * Security Requirements; with one, those of the alternative `resolve` applied, as `resolved` names them, else
   * found again from the context's credentials.
   */
  private async entriesToSign(
    mappers: ParameterMapper[],
    context: SecurityContext,
    resolved: ResolvedSecurity | undefined,
  ): Promise<ParameterMapper[]> {
    const schemes = resolved?.signatureInfo?.schemes;
    if (schemes) return mappers.filter((mapper) => mapper.security && schemes.includes(mapper.security.scheme));
    if (!mappers.some((mapper) => mapper.security?.alternatives !== undefined)) {
      return mappers.filter((mapper) => mapper.security !== undefined);
    }
    return (await this.credentials(mappers, context)).applied ?? [];
  }

  /**
   * Whether an HTTP authentication scheme requires request signing, by the
   * names of schemes that do (`aws4`, `hmac`, `signature`, `hawk`). Only an
   * `http` scheme: an API key named `TomahawkKey` is an API key.
   */
  private isSignatureBasedAuth(security: SecurityParameterInfo): boolean {
    const signatureSchemes = ['aws4', 'hmac', 'signature', 'hawk', 'custom-signature'];
    return security.type === 'http' && signatureSchemes.some((scheme) => security.scheme.toLowerCase().includes(scheme));
  }

  /**
   * Resolve the actual auth value based on security type
   */
  private async resolveAuthValue(
    security: SecurityParameterInfo,
    context: SecurityContext,
    fallbackApiKey: boolean,
  ): Promise<string | undefined> {
    // Try custom resolver first
    if (context.customResolver) {
      const customValue = await context.customResolver(security);
      if (customValue !== undefined) {
        return credentialText(customValue, security);
      }
    }

    // Handle standard security types
    if (security.type === 'http') {
      return this.resolveHttpAuth(security, context);
    } else if (security.type === 'apiKey') {
      return credentialText(this.resolveApiKey(security, context, fallbackApiKey), security);
    } else if (security.type === 'oauth2' || security.type === 'openIdConnect') {
      return this.resolveOAuth2(security, context);
    }

    return undefined;
  }

  /**
   * Resolve HTTP authentication (bearer, basic, digest, etc.)
   */
  private resolveHttpAuth(
    security: SecurityParameterInfo,
    context: SecurityContext
  ): string | undefined {
    const scheme = security.httpScheme?.toLowerCase() || 'bearer';

    switch (scheme) {
      case 'bearer':
        return this.resolveBearerAuth(security, context);

      case 'basic':
        return this.resolveBasicAuth(security, context);

      case 'digest':
        return this.resolveDigestAuth(security, context);

      /* c8 ignore next -- hoba is part of the same fall-through as mutual/negotiate/vapid/scram */
      case 'hoba':
      case 'mutual':
      case 'negotiate':
      case 'vapid':
      case 'scram':
        // These schemes typically require custom implementation
        // Try custom headers or signature generator
        return credentialText(this.resolveCustomHttpScheme(scheme, security, context), security);

      default:
        // Unknown scheme - try custom resolver
        return undefined;
    }
  }

  /**
   * Resolve Bearer token authentication
   */
  private resolveBearerAuth(security: SecurityParameterInfo, context: SecurityContext): string | undefined {
    const token = credentialText(context.jwt, security);
    if (!token) return undefined;
    return `Bearer ${token}`;
  }

  /**
   * Resolve Basic authentication
   */
  private resolveBasicAuth(security: SecurityParameterInfo, context: SecurityContext): string | undefined {
    const credentials = credentialText(context.basic, security);
    if (!credentials) return undefined;
    return `Basic ${credentials}`;
  }

  /**
   * Resolve Digest authentication
   */
  private resolveDigestAuth(security: SecurityParameterInfo, context: SecurityContext): string | undefined {
    const digest = context.digest;
    // Digest authentication is of a user: without a name there are no credentials
    if (!digest?.username) return undefined;

    // SECURITY: digest field values are interpolated into a single header line.
    // Strip CR/LF (header/response-splitting) and backslash-escape `"` so a value
    // containing a quote can't break out of its quoted field. `qop`/`nc` are
    // unquoted tokens — strip CR/LF, quotes, and commas (the field separator).
    // Backslashes are escaped FIRST — otherwise a value ending in `\` turns
    // our escaped closing quote into a literal and breaks out of the field.
    const quoted = (v: string): string =>
      credentialText(v, security)!.replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const token = (v: string): string => credentialText(v, security)!.replace(/[\r\n",]/g, '');

    // Build digest auth header
    const parts: string[] = [
      `username="${quoted(digest.username)}"`,
      digest.realm ? `realm="${quoted(digest.realm)}"` : '',
      digest.nonce ? `nonce="${quoted(digest.nonce)}"` : '',
      digest.uri ? `uri="${quoted(digest.uri)}"` : '',
      digest.response ? `response="${quoted(digest.response)}"` : '',
      digest.opaque ? `opaque="${quoted(digest.opaque)}"` : '',
      digest.qop ? `qop=${token(digest.qop)}` : '',
      digest.nc ? `nc=${token(digest.nc)}` : '',
      digest.cnonce ? `cnonce="${quoted(digest.cnonce)}"` : '',
    ].filter(Boolean);

    return `Digest ${parts.join(', ')}`;
  }

  /**
   * Resolve custom HTTP authentication schemes
   */
  private resolveCustomHttpScheme(
    scheme: string,
    security: SecurityParameterInfo,
    context: SecurityContext
  ): string | undefined {
    return ownValue(context.customHeaders, security.apiKeyName || `X-${scheme.toUpperCase()}`);
  }

  /**
   * Resolve API key authentication
   */
  private resolveApiKey(
    security: SecurityParameterInfo,
    context: SecurityContext,
    fallbackApiKey: boolean,
  ): string | undefined {
    // Named API keys first (for multiple keys), then custom headers (proprietary auth headers like X-Custom-Auth)
    const named = ownValue(context.apiKeys, security.apiKeyName) ?? ownValue(context.customHeaders, security.apiKeyName);
    // The single apiKey only for a tool with one apiKey scheme: it is never sent in another scheme's place
    return named ?? (fallbackApiKey ? context.apiKey : undefined);
  }

  /**
   * Resolve OAuth2/OpenID Connect authentication
   */
  private resolveOAuth2(
    security: SecurityParameterInfo,
    context: SecurityContext
  ): string | undefined {
    const token = credentialText(context.oauth2Token, security);
    if (!token) return undefined;

    // OAuth2 tokens are typically formatted as "Bearer {token}"
    return `Bearer ${token}`;
  }

  /**
   * Check if any security requirements are missing from context
   *
   * @param mappers - Parameter mappers from the tool definition
   * @param context - Security context with auth values
   * @param metadata - The metadata of the tool. A tool that needs a client certificate and nothing else has no
   * credential entry in its mapper: only its metadata says so
   * @returns Array of missing security scheme names
   */
  async checkMissingSecurity(
    mappers: ParameterMapper[],
    context: SecurityContext,
    metadata: Pick<ToolMetadata, 'security' | 'securityAlternatives'> = {},
  ): Promise<string[]> {
    const { entries, applied, filled } = await this.credentials(mappers, context);
    // A choice is satisfied by one alternative, or by none when one is empty
    const choice = entries.some((entry) => entry.security!.alternatives !== undefined);
    if (choice && (applied !== undefined || entries.some((entry) => entry.security!.optional))) return [];
    const hasCertificate = Boolean(context.clientCertificate);
    const needsNoMore = (alternative: SecurityRequirement[]): boolean =>
      alternative.every(({ type }) => hasCertificate && type === 'mutualTLS');
    if (metadata.securityAlternatives?.some(needsNoMore)) return [];
    const unfilled = entries.filter((entry) => !filled(entry)).map((entry) => entry.security!.scheme);
    if (hasCertificate) return [...new Set(unfilled)];
    const certificates = [
      ...clientCertificatesOf(entries),
      ...(metadata.security ?? []).filter(({ type }) => type === 'mutualTLS'),
    ];
    return [...new Set([...unfilled, ...certificates.map(({ scheme }) => scheme)])];
  }

  /**
   * Sign a request for signature-based authentication
   *
   * Use this when resolved.requiresSignature is true.
   * This method will call the signatureGenerator from context to sign the request. With a choice of Security
   * Requirements it signs the entries of the alternative `resolve` applied: those `resolved` names when given,
   * else the alternative found again from the context's credentials.
   *
   * @param mappers - Parameter mappers from the tool definition
   * @param signatureData - Request data to sign
   * @param context - Security context with signature generator
   * @param resolved - What `resolve` returned, whose `signatureInfo.schemes` are the entries to sign
   * @returns Headers with signature added
   *
   * @example
   * ```typescript
   * const resolved = await resolver.resolve(tool.mapper, context);
   * if (resolved.requiresSignature) {
   *   const signedHeaders = await resolver.signRequest(
   *     tool.mapper,
   *     { method: 'GET', url: 'https://api.example.com/data', headers: resolved.headers },
   *     context,
   *     resolved
   *   );
   *   // Use signedHeaders in request
   * }
   * ```
   */
  async signRequest(
    mappers: ParameterMapper[],
    signatureData: SignatureData,
    context: SecurityContext,
    resolved?: ResolvedSecurity,
  ): Promise<Record<string, string>> {
    assertMapper(mappers);
    const headers: Record<string, string> = { ...signatureData.headers };

    if (!context.signatureGenerator) {
      if (!mappers.some(({ security }) => security && this.isSignatureBasedAuth(security))) return headers;
      throw new RequestBuildError('Signature-based auth required but no signatureGenerator provided');
    }

    for (const mapper of await this.entriesToSign(mappers, context, resolved)) {
      if (!this.isSignatureBasedAuth(mapper.security!)) {
        continue;
      }

      // Call signature generator
      const signature = credentialText(await context.signatureGenerator(signatureData, mapper.security!), mapper.security!);
      if (signature === undefined) {
        throw new RequestBuildError(
          `The signatureGenerator gives no signature for security scheme '${shown(mapper.security!.scheme)}'`,
          { scheme: mapper.security!.scheme },
          'UNSUPPORTED_VALUE',
        );
      }

      // Add signature to appropriate location
      if (mapper.type === 'header') {
        assertHeaderOfTool(mapper);
        assertHeaderSafe(mapper.key, signature);
        setOwnProperty(headers, mapper.key, signature);
      }
      // Note: Query/cookie signatures would be handled differently
    }

    return headers;
  }
}

/**
 * Create a basic security context from common auth sources
 *
 * @example
 * ```typescript
 * const context = createSecurityContext({
 *   jwt: process.env.JWT_TOKEN,
 *   apiKey: process.env.API_KEY
 * });
 * ```
 */
export function createSecurityContext(
  auth: Partial<SecurityContext>
): SecurityContext {
  return {
    ...auth,
    jwt: auth.jwt,
    basic: auth.basic,
    apiKey: auth.apiKey,
    oauth2Token: auth.oauth2Token,
    customResolver: auth.customResolver,
  };
}
