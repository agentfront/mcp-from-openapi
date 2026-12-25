/**
 * The two texts of a document a request's URL begins with: the base URL and the key of the path. The OpenAPI grammar
 * gives the key of a path no `?`, no `#` and no `%` that begins no escape, and documents write them all the same: to
 * name a query the operation always has (`/feed?format=json`), or only to tell two operations of one path apart
 * (`/bucket#acl`).
 *
 * @module
 */
import { describeValue } from 'openapi-spec';
import { redactUserInfo } from './base-uri';
import { RequestBuildError } from './errors';
import type { McpOpenAPITool } from './types';

/**
 * The tool's first server URL, with `{variable}` replaced by its default. A variable without a default is left in place,
 * and {@link readBaseUrl} refuses it.
 */
function serverUrlOf(tool: McpOpenAPITool): string {
  const server = tool.metadata.servers?.[0];
  if (!server) return '';
  if (typeof server.url !== 'string') {
    throw new RequestBuildError(
      `Server URL must be a string; received ${describeValue(server.url)}`,
      { baseUrl: server.url },
      'INVALID_BASE_URL',
    );
  }
  let url = server.url;
  for (const [name, variable] of Object.entries(server.variables ?? {})) {
    // A function: `$&` and the like in a default are text, not a pattern
    if (typeof variable?.default === 'string') url = url.replaceAll(`{${name}}`, () => variable.default);
  }
  return url;
}

/**
 * A base URL as an error shows it: `***` for a user name and a password, and nothing of a query or a fragment, which can
 * hold a key. With an `@` elsewhere (a password with a `/` or a `?` in it, a URL without a scheme), no more than its
 * scheme.
 */
function shownBase(url: string): string {
  const redacted = redactUserInfo(url);
  if (redacted.replace('***@', '').includes('@')) return `${/^https?:\/\//i.exec(url)?.[0] ?? ''}***`;
  return redacted.split(/[?#]/, 1)[0];
}

/**
 * The URL a path is added to, without a slash at its end: `baseUrl`, else the tool's server URL. Empty for a relative
 * request. The host's own URL, a `baseUrl` here or in `LoadOptions` (`ServerInfo.fromBaseUrl`), can have a query, and the
 * path is added to it: the host puts the request behind a proxy (`https://proxy.test/?url=https://api.test`).
 */
export function readBaseUrl(tool: McpOpenAPITool, baseUrl: string | undefined): string {
  const url = baseUrl ?? serverUrlOf(tool);
  if (typeof url !== 'string') {
    throw new RequestBuildError(
      `Base URL must be a string; received ${describeValue(url)}`,
      { baseUrl: url },
      'INVALID_BASE_URL',
    );
  }
  const shown = shownBase(url);
  if (url.includes('{')) {
    throw new RequestBuildError(
      `Base URL '${shown}' contains unresolved server template variables (no default value in the spec); pass an explicit baseUrl`,
      { baseUrl: shown },
      'UNRESOLVED_SERVER_VARIABLE',
    );
  }
  if (url !== '' && !/^https?:\/\//i.test(url)) {
    throw new RequestBuildError(
      `Base URL must be http(s) or empty; received '${shown}'`,
      { baseUrl: shown },
      'INVALID_BASE_URL',
    );
  }
  // "Query and fragment MUST NOT be part of this URL" (OpenAPI 3.2.0 4.6.1): the path would become a part of them. A
  // fragment is never sent, so neither would be the path.
  const ofHost = typeof baseUrl === 'string' || tool.metadata.servers?.[0]?.fromBaseUrl === true;
  const mark = (ofHost ? /#/ : /[?#]/).exec(url)?.[0];
  if (mark !== undefined) {
    throw new RequestBuildError(
      `Base URL '${shown}' must not have a ${mark === '?' ? 'query' : 'fragment'}: the path of the operation is added to its end`,
      { baseUrl: shown },
      'INVALID_BASE_URL',
    );
  }
  // A request needs a host. A URL parser drops tabs and line breaks, and skips every slash before the host.
  if (/^https?:[\\/]*(\?|$)/i.test(url.replace(/[\t\r\n]/g, ''))) {
    throw new RequestBuildError(`Base URL '${shown}' has no host`, { baseUrl: shown }, 'INVALID_BASE_URL');
  }
  let base = url;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base;
}

/**
 * The key of a path as a request sends it: the path, and the query the document wrote behind it (empty without one),
 * both with their `{name}` expressions. A fragment is never sent, so it is left out. A `%` that begins no escape is
 * `%25`. What stands in an expression is a name, so nothing in it is read.
 */
export function readPathKey(key: string): { path: string; query: string } {
  const text = key.replace(/\{[^{}]*\}|%(?![0-9A-Fa-f]{2})/g, (match) => (match === '%' ? '%25' : match));
  let end = text.length;
  let mark = -1;
  for (const { 0: found, index } of text.matchAll(/\{[^{}]*\}|[?#]/g)) {
    if (found === '#') {
      end = index;
      break;
    }
    if (found === '?' && mark === -1) mark = index;
  }
  return mark === -1
    ? { path: text.slice(0, end), query: '' }
    : { path: text.slice(0, mark), query: text.slice(mark + 1, end) };
}

/** What stands behind the first `?` of a URL, empty without one */
export function queryOf(url: string): string {
  const mark = url.indexOf('?');
  return mark === -1 ? '' : url.slice(mark + 1);
}

/** The `name=value` pairs of a query, as a server reads them. An empty text holds none. */
export function readPairs(query: string): Array<[name: string, value: string]> {
  // The `&`: `URLSearchParams` takes a `?` off the beginning, which here is a part of the first name
  return [...new URLSearchParams(`&${query}`)];
}
