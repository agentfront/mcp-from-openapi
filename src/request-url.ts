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
 * The most characters the defaults of its variables can make of a server URL. A default can name other variables, so a
 * document of 10 KB could otherwise make a URL that fills the memory with every request.
 */
const MAX_SERVER_URL_LENGTH = 65_536;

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
    if (typeof variable?.default !== 'string') continue;
    const parts = url.split(`{${name}}`);
    if (parts.length === 1) continue;
    if (url.length + (parts.length - 1) * (variable.default.length - name.length - 2) > MAX_SERVER_URL_LENGTH) {
      throw new RequestBuildError(
        `The defaults of its variables make the server URL longer than ${MAX_SERVER_URL_LENGTH} characters; pass an explicit baseUrl`,
        { baseUrl: shownBase(server.url) },
        'INVALID_BASE_URL',
      );
    }
    url = parts.join(variable.default);
  }
  return url;
}

/** The longest name or text of a document or an input that a message quotes */
const MAX_SHOWN_LENGTH = 256;

/** A text as a message quotes it: cut after {@link MAX_SHOWN_LENGTH} characters. The error escapes what is left. */
export function shown(text: string): string {
  return text.length > MAX_SHOWN_LENGTH ? `${text.slice(0, MAX_SHOWN_LENGTH)}...` : text;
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
  const shownUrl = shownBase(url);
  if (url.includes('{')) {
    throw new RequestBuildError(
      `Base URL '${shownUrl}' contains unresolved server template variables (no default value in the spec); pass an explicit baseUrl`,
      { baseUrl: shownUrl },
      'UNRESOLVED_SERVER_VARIABLE',
    );
  }
  if (url !== '' && !/^https?:\/\//i.test(url)) {
    throw new RequestBuildError(
      `Base URL must be http(s) or empty; received '${shownUrl}'`,
      { baseUrl: shownUrl },
      'INVALID_BASE_URL',
    );
  }
  // "Query and fragment MUST NOT be part of this URL" (OpenAPI 3.2.0 4.6.1): the path would become a part of them. A
  // fragment is never sent, so neither would be the path.
  const ofHost = typeof baseUrl === 'string' || tool.metadata.servers?.[0]?.fromBaseUrl === true;
  const mark = (ofHost ? /#/ : /[?#]/).exec(url)?.[0];
  if (mark !== undefined) {
    throw new RequestBuildError(
      `Base URL '${shownUrl}' must not have a ${mark === '?' ? 'query' : 'fragment'}: the path of the operation is added to its end`,
      { baseUrl: shownUrl },
      'INVALID_BASE_URL',
    );
  }
  // A request needs a host. A URL parser drops tabs and line breaks, and skips every slash before the host.
  if (/^https?:[\\/]*(\?|$)/i.test(url.replace(/[\t\r\n]/g, ''))) {
    throw new RequestBuildError(`Base URL '${shownUrl}' has no host`, { baseUrl: shownUrl }, 'INVALID_BASE_URL');
  }
  let base = url;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base;
}

/** Where the spaces and control characters begin that `text` ends with */
function endOf(text: string): number {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) <= 0x20) end--;
  return end;
}

/**
 * The key of a path as a request sends it: the path, and the query the document wrote behind it (empty without one),
 * both with their `{name}` expressions. A fragment is never sent, so it is left out, and so is what a URL parser drops:
 * tabs and line breaks (`/\t/host` is `//host`, `/.\t.` is `/..`), and the spaces and control characters the key ends
 * with. Before a query or a fragment they are kept, as the escapes a parser writes (`/a ?x=1` is `/a%20?x=1`): what is
 * left out may put them at the end. A `%` that begins no escape is `%25`. What stands in an expression is a name, so
 * nothing in it is read.
 */
export function readPathKey(key: string): { path: string; query: string } {
  const read = key
    .replace(/\{[^{}]*\}|[\t\n\r]/g, (match) => (match.startsWith('{') ? match : ''))
    .replace(/\{[^{}]*\}|%(?![0-9A-Fa-f]{2})/g, (match) => (match === '%' ? '%25' : match));
  const text = read.slice(0, endOf(read));
  let end = text.length;
  let mark = -1;
  for (const { 0: found, index } of text.matchAll(/\{[^{}]*\}|[?#]/g)) {
    if (found === '#') {
      end = index;
      break;
    }
    if (found === '?' && mark === -1) mark = index;
  }
  const kept = (part: string): string => part.slice(0, endOf(part)) + encodeURIComponent(part.slice(endOf(part)));
  return {
    path: kept(text.slice(0, mark === -1 ? end : mark)),
    query: mark === -1 ? '' : kept(text.slice(mark + 1, end)),
  };
}

/** A `{name}` expression of a path's key, `name` as its group */
const EXPRESSION = /\{([^{}]*)\}/g;

/** The names of the `{name}` expressions in a text of a path's key */
export function expressionsOf(text: string): string[] {
  return Array.from(text.matchAll(EXPRESSION), ([, name]) => name);
}

/** A text of a path's key with what `valueOf` gives for the name of each expression; one it gives nothing for is kept */
export function fillExpressions(text: string, valueOf: (name: string) => string | undefined): string {
  return text.replace(EXPRESSION, (expression, name: string) => valueOf(name) ?? expression);
}

/** The places of a character in a text of a path's key. In an expression it is a part of a name, so none is there. */
function placesOf(character: '/' | '&' | '=', text: string): number[] {
  const places: number[] = [];
  for (const { 0: found, index } of text.matchAll(/\{[^{}]*\}|[/&=]/g)) if (found === character) places.push(index);
  return places;
}

/** A path's key, or the query behind it, in its segments (`/`) or its pairs (`&`) */
export function splitKey(text: string, separator: '/' | '&'): string[] {
  const places = placesOf(separator, text);
  return [...places, text.length].map((end, index) => text.slice(index === 0 ? 0 : places[index - 1] + 1, end));
}

/** The name of a pair of the query behind a path's key, as the document writes it */
export function nameTextOf(pair: string): string {
  return pair.slice(0, placesOf('=', pair)[0]);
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

/** The name a server reads in a pair, none in an empty text */
export function nameOfPair(pair: string): string | undefined {
  return readPairs(pair)[0]?.[0];
}
