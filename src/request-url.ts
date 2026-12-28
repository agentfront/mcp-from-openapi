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
import { RequestBuildError, printable } from './errors';
import type { McpOpenAPITool } from './types';

/**
 * The most characters a server URL can have with the defaults of its variables, and the most those defaults can have
 * together, each counted wherever it stands. A default can name other variables, so a document of 10 KB could otherwise
 * make a URL that fills the memory with every request.
 */
const MAX_SERVER_URL_LENGTH = 65_536;

/**
 * A server URL with the default of its variable for each `{variable}`, and so for those a default names. One without a
 * text as its default is left in place, and so is one its own default comes back to. `undefined` when the defaults make
 * it longer than {@link MAX_SERVER_URL_LENGTH}. The URL is read once from its beginning, whatever the variables are.
 */
function withDefaults(url: string, variables: Record<string, { default?: unknown } | undefined>): string | undefined {
  let inserted = 0;
  let result = '';
  // The texts that are being read, each the default of a variable the one before it names
  const reading = [{ name: '', text: url, next: 0 }];
  const open = new Set<string>();
  while (reading.length > 0) {
    const frame = reading[reading.length - 1];
    const expression = /\{([^{}]*)\}/g;
    expression.lastIndex = frame.next;
    const match = expression.exec(frame.text);
    result += frame.text.slice(frame.next, match?.index);
    if (match === null) {
      reading.pop();
      open.delete(frame.name);
      continue;
    }
    frame.next = expression.lastIndex;
    const name = match[1];
    const value = Object.hasOwn(variables, name) ? variables[name]?.default : undefined;
    if (typeof value !== 'string' || open.has(name)) {
      result += match[0];
      continue;
    }
    // An empty default counts too: reading it takes its time
    inserted += value.length + 1;
    if (inserted > MAX_SERVER_URL_LENGTH) return undefined;
    reading.push({ name, text: value, next: 0 });
    open.add(name);
  }
  return inserted > 0 && result.length > MAX_SERVER_URL_LENGTH ? undefined : result;
}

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
  const url = withDefaults(server.url, server.variables ?? {});
  if (url === undefined) {
    throw new RequestBuildError(
      `The defaults of its variables make the server URL longer than ${MAX_SERVER_URL_LENGTH} characters; pass an explicit baseUrl`,
      { baseUrl: shownBase(server.url) },
      'INVALID_BASE_URL',
    );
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
 * scheme. Cut and escaped, as the context of an error shows it too.
 */
function shownBase(url: string): string {
  const redacted = redactUserInfo(url);
  if (redacted.replace('***@', '').includes('@')) return `${/^https?:\/\//i.exec(url)?.[0] ?? ''}***`;
  return printable(shown(redacted.split(/[?#]/, 1)[0]));
}

/**
 * The URL a path is added to, without a slash at its end: `baseUrl`, else the tool's server URL. Empty for a relative
 * request. The host's own URL, a `baseUrl` here or in `LoadOptions` (`ServerInfo.fromBaseUrl`), can have a query, and the
 * path is added to it: the host puts the request behind a proxy (`https://proxy.test/?url=https://api.test`). It can also
 * have a user name and a password, which a document's cannot: they are no credentials of the host's choice, and what
 * stands before the `@` reads as the host of the request.
 */
export function readBaseUrl(tool: McpOpenAPITool, baseUrl: string | undefined): string {
  const given = baseUrl ?? serverUrlOf(tool);
  if (typeof given !== 'string') {
    throw new RequestBuildError(
      `Base URL must be a string; received ${describeValue(given)}`,
      { baseUrl: given },
      'INVALID_BASE_URL',
    );
  }
  // A URL parser drops tabs and line breaks: without them the request shows the host it goes to
  const url = given.replace(/[\t\r\n]/g, '');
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
  // A request needs a host. A URL parser skips every slash before it.
  if (/^https?:[\\/]*(\?|$)/i.test(url)) {
    throw new RequestBuildError(`Base URL '${shownUrl}' has no host`, { baseUrl: shownUrl }, 'INVALID_BASE_URL');
  }
  const problem = url === '' ? undefined : authorityProblem(url, ofHost);
  if (problem !== undefined) {
    throw new RequestBuildError(`Base URL '${shownUrl}' ${problem}`, { baseUrl: shownUrl }, 'INVALID_BASE_URL');
  }
  let base = url;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base;
}

/** Why a request cannot be sent to the host of an http(s) URL, or would go to another host than a reader sees in it */
function authorityProblem(url: string, ofHost: boolean): string | undefined {
  // A URL parser skips every slash before the host
  const authority = url.replace(/^https?:\/+/i, '').split(/[/?#]/, 1)[0];
  if (authority.includes('\\')) return "has a backslash in its host, which one reader takes as a '/' and another as a part of it";
  if (!ofHost && authority.includes('@')) return 'must not have a user name or a password: pass an explicit baseUrl';
  try {
    // Parsed for its error only, with the slash a path begins with: a space the URL ends with would be left out
    void new URL(`${url}/`);
    return undefined;
  } catch {
    return 'is not a valid URL';
  }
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

/** `.` or `..`, or `..` with parameters (`..;v=1`), which names another place whoever wrote it; each percent-encoded or not */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$|^(?:\.|%2e){2}(?:;|%3b)/i;

/**
 * Whether `path` has a `.` or `..` segment for a URL parser or a server. Some
 * servers decode `%2F` and `%5C` before they split a path, and read
 * `/public/..%2Fadmin` as `/admin`.
 */
export function hasDotSegment(path: string): boolean {
  return path.split(/\/|%2f|%5c/i).some((segment) => DOT_SEGMENT.test(segment));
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
  // Node reads a name without a `=` again for each pair before it, so each gets one
  const pairs = query.split('&').map((pair) => (pair === '' || pair.includes('=') ? pair : `${pair}=`));
  // The `&`: `URLSearchParams` takes a `?` off the beginning, which here is a part of the first name
  return [...new URLSearchParams(`&${pairs.join('&')}`)];
}

/** The name a server reads in a pair, none in an empty text */
export function nameOfPair(pair: string): string | undefined {
  return readPairs(pair)[0]?.[0];
}
