/**
 * The request headers that are not an input of an operation, in one list for the parameters of a tool, the credentials
 * of its security schemes and the request itself. Names are compared in any case.
 *
 * @module
 */

/** Headers that frame a message or concern its connection: the HTTP client writes them, and no request has one from a tool */
const CONNECTION_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Headers by which a proxy or a server reads another host, path or method in a request than it has. `X-Forwarded-*` too. */
const ROUTING_HEADERS: ReadonlySet<string> = new Set([
  'forwarded',
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-rewrite-url',
]);

/** Headers OpenAPI describes elsewhere (`Accept`, `Content-Type`, `Authorization`), and those a credential or a proxy sets */
const DESCRIBED_ELSEWHERE: ReadonlySet<string> = new Set([
  'accept',
  'authorization',
  'content-type',
  'cookie',
  'proxy-authenticate',
  'proxy-authorization',
]);

/** Those of {@link DESCRIBED_ELSEWHERE} a security scheme can name: they carry credentials, or name the version of an API */
const NAMED_BY_SCHEMES: ReadonlySet<string> = new Set(['accept', 'authorization', 'cookie', 'proxy-authorization']);

/** Whether the HTTP client writes this header, so that no entry of a tool can */
export function isConnectionHeader(name: string): boolean {
  return CONNECTION_HEADERS.has(name.toLowerCase());
}

/** Whether a tool leaves out a header parameter of this name */
export function isIgnoredHeaderParameter(name: string): boolean {
  const lowerCaseName = name.toLowerCase();
  return (
    CONNECTION_HEADERS.has(lowerCaseName) ||
    ROUTING_HEADERS.has(lowerCaseName) ||
    lowerCaseName.startsWith('x-forwarded-') ||
    DESCRIBED_ELSEWHERE.has(lowerCaseName)
  );
}

/** Whether a credential can be sent in this header: one that is not {@link isIgnoredHeaderParameter ignored}, or carries credentials */
export function isCredentialHeader(name: string): boolean {
  return NAMED_BY_SCHEMES.has(name.toLowerCase()) || !isIgnoredHeaderParameter(name);
}
