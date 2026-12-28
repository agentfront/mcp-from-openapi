import type { McpOpenAPITool, ParameterLocation, ParameterMapper } from './types';
import { RequestBuildError, printable, type RequestBuildErrorCode } from './errors';
import {
  expressionsOf,
  fillExpressions,
  hasDotSegment,
  nameOfPair,
  nameTextOf,
  queryOf,
  readBaseUrl,
  readPairs,
  readPathKey,
  shown,
  splitKey,
} from './request-url';
import { describeValue, isDotSegment, isHttpToken, isRefusedMethod, setOwnProperty, wireMethod } from 'openapi-spec';
import { isConnectionHeader, isCredentialHeader } from './header-names';
import {
  FORM_URLENCODED,
  classifyMediaType,
  classifySequentialJson,
  isMediaRange,
  mediaTypeEssence,
  mediaTypeList,
} from './media-type';

/**
 * Options for {@link buildHttpRequest}.
 */
export interface BuildHttpRequestOptions {
  /**
   * Base URL for the request. Overrides the tool's `metadata.servers[0].url`.
   * Must be empty (relative request) or an http/https URL without a fragment.
   * The path is added to its end, also behind a query (`?url=` of a proxy).
   */
  baseUrl?: string;

  /**
   * Accept `/` in the value of a path parameter and send it as `%2F`, for an
   * API whose ids contain one (`group/project`, `@scope/name`). Default
   * `false`: such a value is a {@link RequestBuildError}. With it, a `\` is
   * still refused, and so is an empty, `.` or `..` segment (also as `%2e`, or
   * with parameters: `;v=1`, `..;v=1`).
   */
  allowPathSlashes?: boolean;
}

/**
 * The composed HTTP request. Pure data — nothing has been sent.
 *
 * The records (`headers`, `query`, `cookies`) are ordinary objects whose keys
 * are all own properties: a parameter named `constructor` or `__proto__` is an
 * own key like any other, never an inherited member.
 */
export interface BuiltHttpRequest {
  /**
   * Fully composed URL: base + expanded path + encoded query string. Always
   * authoritative: send this, rather than re-encoding `query`.
   */
  url: string;

  /**
   * HTTP method as sent: a standard method (`get`, `query`, ...) upper-case
   * (`GET`, `QUERY`), an OpenAPI 3.2 `additionalOperations` method exactly as
   * written in the document (`LINK`), since methods are case-sensitive.
   */
  method: string;

  /**
   * Request headers, including a composed `Cookie` header (when cookie
   * parameters exist) and `content-type` (when the body is not a `FormData`
   * — a `FormData` body must let the HTTP client set the boundary itself; a
   * multipart body the builder writes as a Blob carries its boundary here).
   */
  headers: Record<string, string>;

  /**
   * Query parameters as sent: unencoded values, one array per name. Those the
   * document wrote behind the path (`/feed?format=json`) are the first.
   *
   * A whole-query parameter (`mapper.wholeQuery`, OpenAPI 3.2
   * `in: querystring`) in `application/x-www-form-urlencoded` contributes its
   * name/value pairs here like any other query parameter. In any other media
   * type the whole query string is one serialized value, not name/value
   * pairs: it is not in this record (which is then empty, as such a tool has
   * no other query parameter) but in `queryString`.
   */
  query: Record<string, string[]>;

  /**
   * The query string exactly as it appears in `url` after the `?`
   * (percent-encoded), present only when it is not made of name/value pairs:
   * a whole-query parameter (OpenAPI 3.2 `in: querystring`) serialized in a
   * media type other than `application/x-www-form-urlencoded`, such as the
   * JSON text of the value. Absent otherwise. An empty serialized value gives
   * `''` and a `url` without `?`.
   */
  queryString?: string;

  /**
   * Cookie parameters, one value per cookie name (also folded into the
   * `Cookie` header). An exploded array with `style: cookie` sends its name
   * once per item: the `Cookie` header carries every pair and this record
   * the first value, so the `Cookie` header is the authoritative form. A
   * credential sent as a whole `Cookie` header is in that header only.
   */
  cookies: Record<string, string>;

  /**
   * Selected request body content type (also in headers, except multipart):
   * the document's, or, where that is a range, the one the value is sent in
   */
  contentType?: string;

  /**
   * Serialized body ready for fetch: a JSON/form-urlencoded/text string, a
   * `FormData` for multipart, the raw value for binary bodies and for bytes
   * in a media type that is no form and no JSON, or undefined.
   * A multipart body with a part header `FormData` cannot write (a text
   * part's `Content-Type`, as that of an object, or a header from an
   * Encoding Object) is a `Blob` written by the builder, whose type and
   * `headers['content-type']` are `multipart/form-data; boundary=...`.
   */
  body?: unknown;

  /** Structured body value before serialization (object/array/primitive) */
  rawBody?: unknown;
}

/**
 * The most characters a request repeats, all its parts together: a name and a separator written for each item of a list
 * or for each property below it (`filter[author][name]`), the headers of each multipart part, a path value the template
 * names twice.
 * What a call sends follows the size of its input, which holds such a text once. No server takes a URL of this size,
 * and a form that repeats as much has hundreds of thousands of fields.
 */
const MAX_REPEATED_LENGTH = 4_194_304;

/**
 * The longest name of a parameter, a cookie or a form field of its own: the length servers take a whole request line
 * in. V8 hashes a string of more than 16,383 characters by its length alone, so longer names would all meet in one
 * slot of a `Map` or a `Set`.
 */
const MAX_NAME_LENGTH = 8_192;

/** Counts what a request repeats against {@link MAX_REPEATED_LENGTH}, before it is written. One for a whole request. */
class RepeatedText {
  private left = MAX_REPEATED_LENGTH;

  /** Count a text of `length` characters that is written `times` times (none for an empty list) for the parameter `param` */
  take(length: number, times: number, param: string, location: string, context: ErrorContext = {}): void {
    this.left -= length * Math.max(0, times);
    if (this.left >= 0) return;
    throw new RequestBuildError(
      `${location} parameter '${shown(param)}' makes the request repeat more than ${MAX_REPEATED_LENGTH} characters: a name is written again for each item of a list and each property below it, a boundary and the headers of a field with each part of a multipart body, and a path value in each place that names it`,
      { param, location, ...context },
      'UNSUPPORTED_VALUE',
    );
  }

  /**
   * The items of a list, each written with a text of `length` characters and a separator, counted before one is read. A
   * place without an item is `undefined`, as `JSON.stringify` reads it, and is not skipped.
   */
  itemsOf(list: readonly unknown[], length: number, param: string, location: string, context?: ErrorContext): unknown[] {
    this.take(length + 1, list.length, param, location, context);
    return Array.from(list);
  }
}

/** A UTF-16 surrogate without its pair: it has no UTF-8 encoding */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * Every string this builder percent-encodes or form-encodes must have a
 * UTF-8 encoding. A lone surrogate has none: `encodeURIComponent` throws a
 * bare `URIError` on it and `URLSearchParams` silently replaces it with
 * U+FFFD, so both encoders check here first and refuse it the same way.
 * Internal.
 */
export function assertWellFormed(text: string, param: string, location: string): void {
  if (LONE_SURROGATE.test(text)) {
    throw new RequestBuildError(
      `${location} parameter '${shown(param)}' contains a lone surrogate (an unpaired UTF-16 code unit), which has no UTF-8 encoding`,
      { param, location },
      'INVALID_TEXT',
    );
  }
}

/**
 * The characters `allowReserved` leaves unencoded, the ONE definition for both
 * places it applies: a query parameter's value in the query string and a form
 * field's value in an `application/x-www-form-urlencoded` body or whole query.
 *
 * OpenAPI 3.2.1 Parameter Object `allowReserved`: "reserved expansion, as
 * defined by RFC6570, which allows RFC3986's reserved character set, as well
 * as percent-encoded triples, to pass through unchanged, while still
 * percent-encoding all other disallowed characters (including `%` outside of
 * percent-encoded triples). Applications are still responsible for
 * percent-encoding reserved characters that are not allowed by the rules of
 * the `in` destination or media type". Both destinations are form-urlencoded
 * text ("URL Percent-Encoding": "Content in the
 * `application/x-www-form-urlencoded` format, including query strings
 * produced by Parameter Objects with `in: "query"`, MUST also successfully
 * parse and percent-decode using [WHATWG-URL] rules, including treating
 * non-percent-encoded `+` as an escaped space character"), and Appendix C
 * names what they do not allow: "while `/` and most other reserved
 * characters are allowed in the query string by RFC3986, `[`, `]`, and `#`
 * are not, and `&`, `=`, and `+` all have special behavior in the
 * `application/x-www-form-urlencoded` format, which is what we are using in
 * the query string" ("Setting `allowReserved: true` does _not_ make reserved
 * characters that are not allowed in URIs allowed").
 *
 * So of RFC 3986's reserved set (`:/?#[]@` and `!$&'()*+,;=`) these stay
 * raw: `:` `/` `?` `@` `!` `$` `'` `(` `)` `*` `,` `;`. Always encoded:
 * `&` and `=` (they would end the pair or start a new one, so a value could
 * add a pair named like a credential), `+` (read as a space), `#` (it would
 * end the query and start a fragment), `[` and `]` (not allowed in a query:
 * RFC 3986 `query = *( pchar / "/" / "?" )`). `?` and `/` stay raw because
 * that production allows them in a query ("may represent data within the
 * query component", RFC 3986 3.4) and they mean nothing in a form. A `%`
 * stays raw only where it starts a percent-encoded triple (`%41`); any other
 * `%` is `%25`.
 */
const ALLOW_RESERVED_KEPT = ":/?@!$'()*,;";

/** Each kept character's percent-encoded form (upper-case, as both encoders write it) to the character */
const KEPT_BY_ESCAPE: Record<string, string> = Object.fromEntries(
  [...ALLOW_RESERVED_KEPT].map((char) => [`%${char.charCodeAt(0).toString(16).toUpperCase()}`, char]),
);
const KEPT_ESCAPE = new RegExp(Object.keys(KEPT_BY_ESCAPE).join('|'), 'g');

/**
 * Reserved expansion applied to a fully encoded value (by `encodeURIComponent`
 * for the query string, by the WHATWG form encoder for a form): the
 * {@link ALLOW_RESERVED_KEPT} characters back as they are, and each
 * percent-encoded triple of the original value (encoded as `%25XX`) back to
 * `%XX`. Every other character stays encoded.
 */
function keepReserved(encoded: string): string {
  return encoded.replace(KEPT_ESCAPE, (escape) => KEPT_BY_ESCAPE[escape]).replace(/%25([0-9A-Fa-f]{2})/g, '%$1');
}

/** A percent-encoded text as the query of an http(s) URL holds it: `encodeURIComponent` leaves `'`, which a URL parser escapes there */
function inQuery(encoded: string): string {
  return encoded.replaceAll("'", '%27');
}

/**
 * Percent-encode one URL component (RFC 3986). With `allowReserved` (a query
 * value only), reserved expansion as {@link ALLOW_RESERVED_KEPT} defines it.
 */
function percentEncode(value: string, param: string, location: string, allowReserved?: boolean): string {
  assertWellFormed(value, param, location);
  const encoded = encodeURIComponent(value);
  if (allowReserved) return keepReserved(encoded);
  return location === 'query' ? inQuery(encoded) : encoded;
}

/**
 * A name/value pair of the query string or of a form. The third element is
 * `allowReserved`, for a value whose parameter or Encoding Object sets it
 * (see {@link formReservedValue}); the fourth holds the texts a value was
 * joined from with commas (see {@link queryText}).
 */
type FormPair = readonly [name: string, value: string, allowReserved?: boolean, joined?: readonly string[]];

/**
 * A value as the query string writes it. A list or object joined with commas
 * (`style: form`, `explode: false`) has each of its texts encoded by itself,
 * a comma in one as `%2C` whatever `allowReserved` says, and the commas that
 * join them written raw, so a server can split before it decodes
 * (`color=blue,black,brown` in the style table; "Reserved characters MUST
 * NOT be percent-encoded when being used for reserved purposes such as ...
 * `,` for delimiting non-exploded array and object values", OpenAPI 3.2.0
 * 4.12.4; "first split values by delimiter before percent-decoding values
 * that might contain the delimiter character", Appendix C.2). The space and
 * the `|` of the other two styles are not allowed in a query and stay part of
 * the encoded value (Appendix E).
 */
function queryText(value: string, joined: readonly string[] | undefined, encode: (text: string) => string): string {
  return joined === undefined ? encode(value) : joined.map((text) => encode(text).replaceAll(',', '%2C')).join(',');
}

/** One name or value form-encoded exactly as `URLSearchParams` writes it (WHATWG, space as `+`) */
function formComponent(text: string): string {
  return new URLSearchParams([['', text]]).toString().slice(1);
}

/**
 * A form value with `allowReserved: true` (OpenAPI Encoding Object: "reserved
 * expansion ... Applications are still responsible for percent-encoding
 * reserved characters that are not allowed in the target media type"): the
 * WHATWG form encoding (space as `+`) with the characters
 * {@link ALLOW_RESERVED_KEPT} defines, the same as a query value's, so a
 * value can never add a field; it may hold `&` pre-encoded (`%26`), which
 * passes unchanged.
 */
function formReservedValue(value: string): string {
  return keepReserved(formComponent(value));
}

/**
 * Form-encode name/value pairs (WHATWG `application/x-www-form-urlencoded`:
 * space as `+`), a pair marked `allowReserved` with
 * {@link formReservedValue}. `isQueryString` is set when the text is the
 * query string of the URL (a whole query): a joined value is then written by
 * {@link queryText}. A form body and the form text of a `content` parameter
 * encode it as one value, its commas too.
 */
function formEncode(pairs: ReadonlyArray<FormPair>, location: string, isQueryString = false): string {
  let pairByPair = false;
  for (const [name, value, allowReserved, joined] of pairs) {
    assertWellFormed(name, name, location);
    assertWellFormed(value, name, location);
    if (allowReserved === true || (isQueryString && joined !== undefined)) pairByPair = true;
  }
  if (pairByPair) {
    return pairs
      .map(([name, value, allowReserved, joined]) => {
        const encode = allowReserved === true ? formReservedValue : formComponent;
        return `${formComponent(name)}=${queryText(value, isQueryString ? joined : undefined, encode)}`;
      })
      .join('&');
  }
  const params = new URLSearchParams();
  for (const [name, value] of pairs) params.append(name, value);
  return params.toString();
}

/** A value whose properties are read: an object that is no list, and no file or bytes */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !isBytes(value);
}

/** Whether a value is a file (a `File` is a `Blob`) */
function isBlob(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

/**
 * Whether a value is a file or bytes. `JSON.stringify` writes `{}` for most of them, or one property for each byte, so
 * they are sent only where bytes can be: as a part of a multipart body, or as a whole body.
 */
function isBytes(value: unknown): boolean {
  return (
    isBlob(value) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream)
  );
}

/**
 * More context for an error about a value: the input key of the mapper entry
 * the value came from, when it is not the parameter named in the message (a
 * field of a form body or of a form whole query).
 */
type ErrorContext = { inputKey?: string };

/** Whether a value is sent as its text: a function and a symbol have one too, which is no value. Internal. */
export function isPrimitive(value: unknown): value is string | number | boolean | bigint {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint';
}

/** What an input value is, as a message names it: never the value, which can be a credential. Internal. */
export function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (isBytes(value)) return 'a file or bytes';
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** The first line of what an error says. What a getter or a proxy of the input throws can be anything. */
function reasonOf(error: unknown): string {
  try {
    const text = error instanceof Error ? String(error.message) : describeValue(error);
    return shown(text.split('\n', 1)[0]);
  } catch {
    return 'it throws an error without a message';
  }
}

function primitiveString(value: unknown, paramName: string, location: string, context: ErrorContext = {}): string {
  if (!isPrimitive(value)) {
    const isFile = isBytes(value);
    const received = isFile || Array.isArray(value) || value === null ? kindOf(value) : typeof value;
    throw new RequestBuildError(
      `${location} parameter '${shown(paramName)}' must serialize to a primitive; received ${received}`,
      { param: paramName, location, ...context },
      isFile ? 'UNSUPPORTED_FILE' : 'UNSUPPORTED_VALUE',
    );
  }
  return String(value);
}

/**
 * A record that is safe for any key: no prototype, so `constructor`,
 * `toString` and `__proto__` are ordinary own keys (assigning `__proto__`
 * creates a property instead of changing a prototype).
 */
function createRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * Copy a {@link createRecord} record into an ordinary object (the shape
 * consumers have always received), every key defined as an own data
 * property, so `__proto__` stays a key. Key order is the source's.
 */
function toPlainRecord<T>(source: Record<string, T>): Record<string, T> {
  const plain: Record<string, T> = {};
  for (const key of Object.keys(source)) {
    setOwnProperty(plain, key, source[key]);
  }
  return plain;
}

/**
 * The input value for `key`, read as an own property: an inherited member
 * (`toString`, `constructor`) is never a parameter value.
 */
function readInput(input: object | undefined, key: string): unknown {
  return input !== undefined && Object.hasOwn(input, key) ? (input as Record<string, unknown>)[key] : undefined;
}

/** The credential entries of each alternative of a choice of Security Requirements (`security.alternatives`). Internal. */
export function entriesByAlternative(entries: readonly ParameterMapper[]): Map<number, ParameterMapper[]> {
  const alternatives = new Map<number, ParameterMapper[]>();
  for (const entry of entries) {
    for (const index of entry.security?.alternatives ?? []) {
      const members = alternatives.get(index);
      if (members) members.push(entry);
      else alternatives.set(index, [entry]);
    }
  }
  return alternatives;
}

/** The `mutualTLS` schemes of a tool (`security.clientCertificates`), with the alternatives that need each. Internal. */
export function clientCertificatesOf(entries: readonly ParameterMapper[]): Array<{ scheme: string; alternatives: number[] }> {
  // The generator gives every entry the same list
  const lists = new Set(entries.map((entry) => entry.security?.clientCertificates));
  return [...lists].flatMap((certificates) => certificates ?? []);
}

/**
 * The credential entries the input gives that are not needed by the first alternative it gives completely: one
 * alternative of a choice is sent. None when the input gives no alternative completely. Whether there is a client
 * certificate is not known here, so an alternative that needs one is never chosen nor ruled out: its entries stay.
 */
function unchosenCredentials(mapper: readonly ParameterMapper[], input: object | undefined): Set<ParameterMapper> {
  const given = (entry: ParameterMapper): boolean => {
    const value = readInput(input, entry.inputKey);
    return value !== undefined && value !== null;
  };
  const alternatives = entriesByAlternative(mapper);
  const needCertificate = new Set(clientCertificatesOf(mapper).flatMap((certificate) => certificate.alternatives));
  const chosen = [...alternatives.keys()]
    .filter((index) => !needCertificate.has(index))
    .sort((a, b) => a - b)
    .map((index) => alternatives.get(index)!)
    .find((entries) => entries.every(given));
  if (chosen === undefined) return new Set();
  const kept = new Set([...chosen, ...[...needCertificate].flatMap((index) => alternatives.get(index) ?? [])]);
  return new Set(mapper.filter((entry) => entry.security?.alternatives !== undefined && !kept.has(entry)));
}

/**
 * What some servers read of `segment`: they take what follows a `;` as its
 * parameters (RFC 3986, section 3.3), leave them out and resolve what is left.
 * They read `..;v=1` as `..` and `;v=1` as an empty segment, also as `%3Bv=1`.
 */
function withoutParameters(segment: string): string {
  return segment.split(/;|%3b/i, 1)[0];
}

/**
 * Percent-encode text the input puts in the path: a parameter's value, an
 * item or a property name of it, or its `content` text. A path value is one
 * segment, so `/` and `\` are refused; with `allowSlashes` a `/` is sent as
 * `%2F`, and no segment it makes may be empty, `.` or `..` (or their `%2e`,
 * or any of them with parameters: `;v=1`, `..;v=1`).
 */
function encodePathText(text: string, mapper: ParameterMapper, allowSlashes: boolean): string {
  const fail = (reason: string): never => {
    throw new RequestBuildError(
      `path parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}') ${reason}`,
      { param: mapper.key, inputKey: mapper.inputKey, location: 'path' },
      'INVALID_PATH',
    );
  };
  if (text.includes('\\') || (!allowSlashes && text.includes('/'))) {
    fail(
      allowSlashes
        ? `cannot contain '\\'`
        : `cannot contain '/' or '\\' (allowPathSlashes: true accepts '/' and sends it as %2F)`,
    );
  }
  if (allowSlashes) {
    const segments = text.split('/').map(withoutParameters);
    // Text that is empty as a whole is left to assertPathNamesTemplateResource: an empty item of a list is sent
    if (segments.some((segment) => isDotSegment(segment) || (segment === '' && segments.length > 1))) {
      fail(`cannot have an empty, '.' or '..' segment`);
    }
  }
  return percentEncode(text, mapper.key, 'path');
}

/**
 * Serialize a PATH parameter per its style/explode (OpenAPI serialization
 * table), each primitive component percent-encoded by {@link encodePathText}.
 * The name, which style matrix writes too, is the document's own: it is
 * encoded as a whole, so a `/`, `?` or `;` in it stays part of the name.
 */
function serializePathValue(
  mapper: ParameterMapper,
  value: unknown,
  allowSlashes: boolean,
  repeated: RepeatedText,
): string {
  const style = mapper.style ?? 'simple';
  const explode = mapper.explode ?? false;
  const matrixName = style === 'matrix' ? percentEncode(mapper.key, mapper.key, 'path') : '';
  const encKey = (k: string) => encodePathText(k, mapper, allowSlashes);
  const enc = (v: unknown) => encKey(primitiveString(v, mapper.key, 'path'));

  if (Array.isArray(value)) {
    const repeatsName = style === 'matrix' && explode;
    const texts = repeated.itemsOf(value, repeatsName ? matrixName.length : 0, mapper.key, 'path').map(enc);
    if (style === 'label') return `.${texts.join(explode ? '.' : ',')}`;
    if (repeatsName) return texts.map((text) => `;${matrixName}=${text}`).join('');
    return `${style === 'matrix' ? `;${matrixName}=` : ''}${texts.join(',')}`;
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (style === 'label') {
      return explode
        ? entries.map(([k, v]) => `.${encKey(k)}=${enc(v)}`).join('')
        : `.${entries.map(([k, v]) => `${encKey(k)},${enc(v)}`).join(',')}`;
    }
    if (style === 'matrix') {
      return explode
        ? entries.map(([k, v]) => `;${encKey(k)}=${enc(v)}`).join('')
        : `;${matrixName}=${entries.map(([k, v]) => `${encKey(k)},${enc(v)}`).join(',')}`;
    }
    // simple
    return explode
      ? entries.map(([k, v]) => `${encKey(k)}=${enc(v)}`).join(',')
      : entries.map(([k, v]) => `${encKey(k)},${enc(v)}`).join(',');
  }

  const core = enc(value);
  if (style === 'label') return `.${core}`;
  if (style === 'matrix') return `;${matrixName}=${core}`;
  return core;
}

/**
 * Serialize a value per a style/explode into `[name, value]` pairs: a QUERY
 * parameter, and a field of an `application/x-www-form-urlencoded` or
 * `multipart/form-data` object whose Encoding Object gives `style`, `explode`
 * or `allowReserved` (OpenAPI "Encoding Object": "The behavior follows the
 * same values as `query` parameters, including default values"), so a form
 * field is serialized exactly like a query parameter with the same
 * style/explode. Values are raw (unencoded); the caller encodes them for the
 * query string, the form body, or not at all (multipart parts). Names may
 * gain deepObject brackets. A value joined with commas comes with the texts
 * it was joined from, which {@link queryText} encodes one by one; a value
 * joined with a space or `|` does not.
 *
 * Where the OpenAPI style table gives a value, this is it. Its _n/a_ cells
 * are undefined by the specification; what this writes for them predates
 * form-field support and is kept for query parameters, byte for byte:
 *
 * - an array with `deepObject` is written as `form` (exploded unless
 *   `explode: false`);
 * - `deepObject` nests brackets for an object property
 *   (`filter[author][name]=x`, implementation-defined beyond one level per
 *   OpenAPI Appendix C) and repeats the name for each item of an array
 *   property (`filter[tags]=a&filter[tags]=b`);
 * - an array of objects has no `deepObject` form (servers disagree:
 *   `items[0][key]=v`, `items[][key]=v`), so it is a RequestBuildError.
 *
 * A `deepObject` object is checked like a JSON value first (no cycle, at
 * most 1,000 levels, bounded size), so the walk is bounded. A name written for
 * each item or property is counted in `repeated` before it is made.
 *
 * `claimName` sees every pair name the INPUT chooses: the property names of
 * an exploded object, which replace the parameter's own name on the wire,
 * and every `deepObject` name (`filter[a]`, `filter[a][b]`), which another
 * entry may be named literally. Names are compared unencoded: the query
 * string writes every name percent-encoded, one-to-one, so two names that
 * differ unencoded differ on the wire, and `filter[a]` is the same name as an
 * entry literally named `filter[a]` (both are sent as `filter%5Ba%5D`).
 */
function serializeQueryPairs(
  mapper: Pick<ParameterMapper, 'key' | 'style' | 'explode'>,
  value: unknown,
  claimName: (name: string) => void,
  repeated: RepeatedText,
  location = 'query',
  context: ErrorContext = {},
): Array<[name: string, value: string, joined?: string[]]> {
  const style = mapper.style ?? 'form';
  // OpenAPI explode default: true for `form`, false for every other style
  const explode = mapper.explode ?? style === 'form';
  const name = mapper.key;
  const str = (v: unknown) => primitiveString(v, name, location, context);
  const delimiter = style === 'spaceDelimited' ? ' ' : style === 'pipeDelimited' ? '|' : ',';
  // An array item: a primitive; with deepObject an object gets its own error
  const item = (v: unknown) => {
    if (style === 'deepObject' && isPlainObject(v)) {
      throw new RequestBuildError(
        `${location} parameter '${shown(name)}' has style deepObject, which has no form for an array of objects: OpenAPI defines deepObject for an object with primitive properties, and servers write the items of an array differently (${shown(name)}[0][key]=value, ${shown(name)}[][key]=value)`,
        { param: name, location, style: 'deepObject', ...context },
        'UNSUPPORTED_VALUE',
      );
    }
    return str(v);
  };

  if (Array.isArray(value)) {
    // deepObject applies to objects; arrays fall back to form semantics
    if ((style === 'deepObject' ? mapper.explode ?? true : explode) || value.length === 0) {
      const items = repeated.itemsOf(value, name.length, name, location, context);
      return items.map((v) => [name, item(v)] as [string, string]);
    }
    const texts = repeated.itemsOf(value, 0, name, location, context).map(item);
    return [[name, texts.join(delimiter), delimiter === ',' ? texts : undefined]];
  }

  if (isPlainObject(value)) {
    if (style === 'deepObject') {
      // A cyclic, too deep or too large object never reaches the walk below
      assertJsonTree(value, name, location, context, 'with style deepObject');
      // Recursive bracket notation: filter[author][name]=x (one level per the
      // spec; nesting is a widely-implemented extension)
      const pairs: Array<[string, string]> = [];
      const walk = (prefix: string, node: Record<string, unknown>): void => {
        for (const [k, v] of Object.entries(node)) {
          if (v === undefined) continue;
          const items = repeated.itemsOf(Array.isArray(v) ? v : [v], prefix.length + k.length + 2, name, location, context);
          const pairName = `${prefix}[${k}]`;
          if (isPlainObject(v)) {
            walk(pairName, v);
          } else if (items.length > 0) {
            claimName(pairName);
            const write = Array.isArray(v) ? item : str;
            for (const element of items) pairs.push([pairName, write(element)]);
          }
        }
      };
      walk(name, value);
      return pairs;
    }
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (explode) {
      // form + explode: the parameter name disappears, each field is a pair
      return entries.map(([k, v]) => {
        claimName(k);
        return [k, str(v)] as [string, string];
      });
    }
    const texts = entries.flatMap(([k, v]) => [k, str(v)]);
    return [[name, texts.join(delimiter), delimiter === ',' ? texts : undefined]];
  }

  return [[name, str(value)]];
}

/** Serialize a HEADER parameter (style `simple`). */
function serializeHeaderValue(mapper: ParameterMapper, value: unknown, repeated: RepeatedText): string {
  const explode = mapper.explode ?? false;
  const name = mapper.key;
  const str = (v: unknown) => primitiveString(v, name, 'header');

  if (Array.isArray(value)) {
    return repeated.itemsOf(value, 0, name, 'header').map(str).join(',');
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    return explode
      ? entries.map(([k, v]) => `${k}=${str(v)}`).join(',')
      : entries.map(([k, v]) => `${k},${str(v)}`).join(',');
  }
  return str(value);
}

/**
 * Serialize a cookie parameter with OpenAPI 3.2 `style: cookie` ("Style
 * Values", "Style Examples"): name/value pairs joined by `; ` in the Cookie
 * header, values sent as given with no percent-encoding or other escaping.
 * Returns each cookie name with its values: a primitive is `[name, [v]]`; an
 * exploded array repeats the name (`color=blue; color=black`); an exploded
 * object makes each property its own cookie (`R=100; G=200`). An array or
 * object with `explode: false` is _n/a_ in the table (OpenAPI 3.2.1: the
 * Cookie header forbids the unencoded commas it would need), so it throws.
 * `claimName` sees each cookie name the INPUT chooses (an exploded object's
 * property names).
 */
function serializeCookieStyle(
  mapper: ParameterMapper,
  value: unknown,
  claimName: (name: string) => void,
  repeated: RepeatedText,
): Array<[string, string[]]> {
  const name = mapper.key;
  const str = (v: unknown) => primitiveString(v, name, 'cookie');
  if (!Array.isArray(value) && !isPlainObject(value)) {
    return [[name, [str(value)]]];
  }
  if (mapper.explode === false) {
    throw new RequestBuildError(
      `Cookie parameter '${shown(name)}' has style 'cookie' with explode false, which cannot serialize ${
        Array.isArray(value) ? 'an array' : 'an object'
      } (n/a in the OpenAPI style table: it would need commas, which the Cookie header forbids)`,
      { param: name, location: 'cookie', style: 'cookie' },
      'UNSUPPORTED_VALUE',
    );
  }
  if (Array.isArray(value)) {
    const values = repeated.itemsOf(value, name.length, name, 'cookie').map(str);
    return values.length > 0 ? [[name, values]] : [];
  }
  const groups: Array<[string, string[]]> = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    claimName(k);
    groups.push([k, [str(v)]]);
  }
  return groups;
}

export function assertHeaderSafe(name: string, value: string, context: Record<string, unknown> = {}): void {
  // Header NAMES come from the spec (mapper.key) — untrusted under
  // secureDefaults, so they get the RFC 7230 token check too.
  if (!/^[\w!#$%&'*+\-.^`|~]+$/.test(name)) {
    throw new RequestBuildError(
      `Invalid header name '${shown(name)}' (RFC 7230 token required)`,
      { header: name, ...context },
      'INVALID_HEADER_NAME',
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\x00]/.test(value)) {
    throw new RequestBuildError(
      `Header '${shown(name)}' value contains control characters (possible header injection)`,
      { header: name, ...context },
      'INVALID_HEADER_VALUE',
    );
  }
  // RFC 9110 field-value: tab, space, visible ASCII and obs-text (0x80-0xFF).
  // Anything else (another control, DEL, a character above U+00FF) is
  // refused by HTTP clients when the request is sent; refuse it here, where
  // the parameter is known.
  // eslint-disable-next-line no-control-regex
  const invalid = /[^\t\x20-\x7e\x80-\xff]/.exec(value);
  if (invalid) {
    const codePoint = invalid[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    throw new RequestBuildError(
      `Header '${shown(name)}' value contains U+${codePoint} at index ${invalid.index}, which a header value cannot hold (only tab, space, visible ASCII and U+0080 to U+00FF)`,
      { header: name, ...context },
      'INVALID_HEADER_VALUE',
    );
  }
}

/**
 * Refuses an entry sent in a header a tool has no say in: one the HTTP client writes (`Host`, `Content-Length`), and for
 * a credential also one that names another host, path or method (`X-HTTP-Method-Override`). The generator makes no such
 * entry; a tool can be made or changed elsewhere.
 */
export function assertHeaderOfTool({ key, inputKey, security }: ParameterMapper): void {
  if (security ? isCredentialHeader(key) : !isConnectionHeader(key)) return;
  throw new RequestBuildError(
    `Header '${shown(key)}' cannot be sent for ${security ? 'a credential' : 'a parameter'} of a tool (input key '${shown(inputKey)}'): the HTTP client or a proxy sets it`,
    { header: key, inputKey },
    'INVALID_HEADER_NAME',
  );
}

export function assertCookieName(name: string): void {
  if (!/^[\w!#$%&'*+\-.^`|~]+$/.test(name)) {
    throw new RequestBuildError(
      `Invalid cookie name '${shown(name)}' (RFC 6265 token required)`,
      { cookie: name },
      'INVALID_COOKIE_NAME',
    );
  }
}

/**
 * What breaks the Cookie header: a CTL, whitespace, DQUOTE, semicolon or backslash, and a character above U+00FF, which
 * no header can carry. Comma and the bytes 0x80-0xFF are tolerated, because arrays have always been comma-joined.
 */
// eslint-disable-next-line no-control-regex
const BREAKS_COOKIE = /[\x00-\x1f\x7f\s";\\]|[^\x00-\xff]/;

/**
 * A value is sent as it is ('=' etc. are legal cookie-octets and servers
 * compare raw values), so characters that break the Cookie header structure
 * must fail loudly.
 *
 * - `strict` (`style: cookie` and `content` cookies): only RFC 6265
 *   cookie-octets, `%x21 / %x23-2B / %x2D-3A / %x3C-5B / %x5D-7E`.
 * - Otherwise (a credential, and the texts {@link formCookieValue} gives):
 *   nothing that {@link BREAKS_COOKIE}.
 */
export function assertCookieValue(name: string, value: string, strict = false): void {
  if (strict ? !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(value) : BREAKS_COOKIE.test(value)) {
    throw new RequestBuildError(
      `Cookie '${shown(name)}' value contains characters that break the Cookie header (RFC 6265 cookie-octet violation)`,
      { cookie: name },
      'INVALID_COOKIE_VALUE',
    );
  }
}

/**
 * The value of a cookie parameter with the default style `form`, a list joined with commas. A value the header can carry
 * is sent as it is. Any other is percent-encoded (OpenAPI 3.2.0 Appendix D.1: "If automatic percent-encoding is desired,
 * `style: "form"` ... provides this behavior"), each item of a list by itself, a `%` as `%25`: decoded once, it is the
 * value that was given. In a value sent as it is a `%` stays one, so a server that decodes its cookies reads `%41` as `A`.
 *
 * Some servers split the Cookie header at a comma too. A value in which one of `credentials`, the names of the tool's
 * credential cookies in lower case, stands behind a comma (`x,session=1`) is percent-encoded for them; without
 * `credentials` their names are not known, and one with any name there is.
 */
function formCookieValue(
  name: string,
  value: unknown,
  credentials: ReadonlySet<string> | undefined,
  repeated: RepeatedText,
): string {
  const items = Array.isArray(value) ? repeated.itemsOf(value, 0, name, 'cookie') : [value];
  const texts = items.map((item) => primitiveString(item, name, 'cookie'));
  const plain = texts.join(',');
  const namesCredential = (text: string): boolean => {
    const end = text.indexOf('=');
    if (end === -1 || credentials === undefined) return end !== -1;
    return end <= MAX_NAME_LENGTH && credentials.has(text.slice(0, end).trim().toLowerCase());
  };
  const isPlain = !BREAKS_COOKIE.test(plain) && !plain.split(',').slice(1).some(namesCredential);
  return isPlain ? plain : texts.map((text) => percentEncode(text, name, 'cookie')).join(',');
}

/**
 * Format a security value per its scheme (mirrors SecurityResolver output).
 * Only `bearer`/`basic` get an automatic prefix — structured schemes like
 * digest (RFC 7616 username/realm/nonce/... fields) cannot be synthesized from
 * a raw credential, so their values pass through verbatim: provide the full
 * header value, or resolve credentials with SecurityResolver instead.
 *
 * NOTE: `basic` values are prefixed only, never encoded — supply the base64
 * `user:pass` token (as SecurityResolver produces), not raw credentials.
 */
function formatSecurityValue(mapper: ParameterMapper, value: string): string {
  const security = mapper.security!;
  if (security.type === 'http') {
    const scheme = (security.httpScheme ?? 'bearer').toLowerCase();
    if (scheme !== 'bearer' && scheme !== 'basic') {
      return value;
    }
    const prefix = scheme.charAt(0).toUpperCase() + scheme.slice(1);
    return value.toLowerCase().startsWith(`${scheme} `) ? value : `${prefix} ${value}`;
  }
  if (security.type === 'oauth2' || security.type === 'openIdConnect') {
    return value.toLowerCase().startsWith('bearer ') ? value : `Bearer ${value}`;
  }
  return value; // apiKey and friends: raw
}

/**
 * Deepest nesting {@link jsonText} serializes: the limit `copyJsonValue`
 * applies to spec values. Far beyond any real parameter, and far below the
 * depth at which `JSON.stringify` exhausts the stack.
 */
const MAX_JSON_DEPTH = 1000;

/**
 * Longest JSON text {@link jsonText} produces: V8's maximum string length
 * (`buffer.constants.MAX_STRING_LENGTH` in Node). A longer text cannot exist,
 * and V8's `JSON.stringify` only reports that after walking the whole value,
 * which for an object shared at many places (2^40 paths through 40 arrays)
 * never ends — so {@link assertJsonTree} refuses such a value first.
 */
const MAX_JSON_TEXT_LENGTH = 2 ** 29 - 24;

/**
 * Reject a value `JSON.stringify` would recurse too deep into or never finish,
 * before calling it: a cycle (an object that contains itself), nesting deeper
 * than {@link MAX_JSON_DEPTH}, or a text longer than
 * {@link MAX_JSON_TEXT_LENGTH} (judged by a lower bound of its length).
 *
 * Walked with an explicit stack, so the check itself never overflows. An
 * object reached again through another reference (shared, not cyclic) is not
 * walked again: its height and length bound are remembered, so the walk is
 * linear in the distinct objects and their slots.
 *
 * Returns whether the text can hold a file or bytes: the walk met one, whose
 * bytes it does not read, or an object with a `toJSON`, which can give one.
 */
function assertJsonTree(
  root: unknown,
  param: string,
  location: string,
  context: ErrorContext = {},
  serialization = 'as JSON',
): boolean {
  if (root === null || typeof root !== 'object') return false;
  if (isBytes(root)) return true;
  const fail = (reason: string): never => {
    throw new RequestBuildError(
      `${location} parameter '${shown(param)}' cannot be serialized ${serialization}: ${reason}`,
      { param, location, ...context },
      'INVALID_JSON',
    );
  };
  let canHoldBytes = false;
  const tooDeep = `it nests deeper than ${MAX_JSON_DEPTH} levels`;
  const tooLong = `its JSON text would be longer than ${MAX_JSON_TEXT_LENGTH} characters`;
  const done = new Map<object, { height: number; length: number }>();
  const onPath = new Set<object>();
  // `length` is a lower bound of the node's JSON text: brackets, commas,
  // quoted keys and strings, and at least one character per other value
  const stack: Array<{
    node: object;
    keys: string[] | undefined;
    slots: number;
    next: number;
    members: number;
    height: number;
    length: number;
  }> = [];
  const enter = (node: object): void => {
    if (stack.length >= MAX_JSON_DEPTH) fail(tooDeep);
    onPath.add(node);
    if (typeof (node as { toJSON?: unknown }).toJSON === 'function') canHoldBytes = true;
    const keys = Array.isArray(node) ? undefined : Object.keys(node);
    const slots = keys === undefined ? (node as unknown[]).length : keys.length;
    // Each has a character and a comma at least, a place without an item too
    if (slots > MAX_JSON_TEXT_LENGTH / 2) fail(tooLong);
    stack.push({ node, keys, slots, next: 0, members: 0, height: 1, length: 2 });
  };
  enter(root);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.next < frame.slots) {
      const index = frame.next++;
      const key = frame.keys?.[index];
      const child: unknown = (frame.node as Record<string, unknown>)[key ?? index];
      if (key !== undefined) {
        // an object member JSON.stringify leaves out
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
        frame.length += key.length + 3;
      }
      if (frame.members++ > 0) frame.length += 1;
      if (child === null || typeof child !== 'object') {
        frame.length += typeof child === 'string' ? child.length + 2 : 1;
      } else if (isBytes(child)) {
        canHoldBytes = true;
      } else {
        if (onPath.has(child)) fail('it contains itself (a cycle)');
        const known = done.get(child);
        if (known === undefined) {
          enter(child);
          continue;
        }
        if (stack.length + known.height > MAX_JSON_DEPTH) fail(tooDeep);
        frame.height = Math.max(frame.height, known.height + 1);
        frame.length += known.length;
      }
      if (frame.length > MAX_JSON_TEXT_LENGTH) fail(tooLong);
      continue;
    }
    stack.pop();
    onPath.delete(frame.node);
    done.set(frame.node, { height: frame.height, length: frame.length });
    if (stack.length > 0) {
      const parent = stack[stack.length - 1];
      parent.height = Math.max(parent.height, frame.height + 1);
      parent.length += frame.length;
      if (parent.length > MAX_JSON_TEXT_LENGTH) fail(tooLong);
    }
  }
  return canHoldBytes;
}

/** `JSON.stringify`, with a replacer that sees every value written */
type JsonReplacer = ((key: string, value: unknown) => unknown) | undefined;

/**
 * The JSON text of a parameter value (minimal whitespace, as `JSON.stringify`
 * writes it, or the texts `write` gives). A cyclic or too deeply nested value,
 * anything `JSON.stringify` refuses (a BigInt, a throwing `toJSON`) or cannot
 * represent (a function), and a file or bytes in it, which it would write as
 * `{}`, is a {@link RequestBuildError}. Bytes with a JSON form of their own
 * (the `toJSON` of a Node `Buffer`) are written as that.
 */
function jsonText(
  value: unknown,
  param: string,
  location: string,
  context: ErrorContext = {},
  write: (value: unknown, replacer: JsonReplacer) => string | undefined = (tree, replacer) =>
    JSON.stringify(tree, replacer),
): string {
  const refuseBytes = (_key: string, member: unknown): unknown => {
    if (!isBytes(member)) return member;
    throw new RequestBuildError(
      `${location} parameter '${shown(param)}' cannot be serialized as JSON: it holds a file or bytes, which JSON has no form for (send the bytes as a text, such as base64, where the API takes one)`,
      { param, location, ...context },
      'UNSUPPORTED_FILE',
    );
  };
  let text: string | undefined;
  try {
    // The check reads the value too (a getter, a proxy), so it fails inside
    // the same boundary as JSON.stringify
    text = write(value, assertJsonTree(value, param, location, context) ? refuseBytes : undefined);
  } catch (error) {
    if (error instanceof RequestBuildError) throw error;
    throw new RequestBuildError(
      `${location} parameter '${shown(param)}' cannot be serialized as JSON: ${reasonOf(error)}`,
      { param, location, ...context },
      'INVALID_JSON',
    );
  }
  if (text === undefined) {
    throw new RequestBuildError(
      `${location} parameter '${shown(param)}' has no JSON representation; received ${kindOf(value)}`,
      { param, location, ...context },
      'INVALID_JSON',
    );
  }
  return text;
}

/**
 * The fields of an Encoding Object (OpenAPI 3.x) the builder applies to one
 * field of a form, read and checked.
 */
interface FieldEncoding {
  /**
   * At least one of `style`, `explode` and `allowReserved` is given: the
   * field is serialized RFC 6570-style, like a query parameter with the same
   * style/explode, and `contentType` is ignored (OpenAPI 3.2.1 "If a value is
   * explicitly defined, then the value of `contentType` (implicit or
   * explicit) SHALL be ignored"; 3.0.4 RECOMMENDS the same). Otherwise the
   * field is serialized by its content type, explicit or the default.
   */
  styled: boolean;
  style?: string;
  explode?: boolean;
  allowReserved: boolean;
  /** The media types of an explicit `contentType`, in order (at least one) */
  contentTypes?: string[];
  /** `headers` as written (read only for `multipart/form-data`) */
  headers?: unknown;
}

/** An own property of an object, never an inherited one */
function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * The Encoding Object `owner` carries for the form field `field`
 * (`serialization.encoding[field]`, own properties only), or undefined when
 * it has none. A flattened body entry carries its own field's, a whole body,
 * a whole query or a `content` parameter the media type's whole map. A map or
 * an Encoding Object of the wrong shape is a RequestBuildError: guessing
 * could send another form than the document describes.
 */
function fieldEncoding(owner: ParameterMapper, field: string): FieldEncoding | undefined {
  const fail = (problem: string): never => {
    throw new RequestBuildError(
      `${owner.type} parameter '${shown(owner.key)}' (input key '${shown(owner.inputKey)}') has an invalid Encoding Object for '${shown(field)}' in serialization.encoding: ${problem}`,
      { param: owner.key, inputKey: owner.inputKey, location: owner.type, field },
      'INVALID_ENCODING_OBJECT',
    );
  };
  const map: unknown = owner.serialization?.encoding;
  if (map === undefined) return undefined;
  if (!isPlainObject(map)) return fail(`the encoding map must be an object; received ${describeValue(map)}`);
  const encoding = ownValue(map, field);
  if (encoding === undefined) return undefined;
  if (!isPlainObject(encoding)) return fail(`it must be an object; received ${describeValue(encoding)}`);

  const style = ownValue(encoding, 'style');
  const explode = ownValue(encoding, 'explode');
  const allowReserved = ownValue(encoding, 'allowReserved');
  const contentType = ownValue(encoding, 'contentType');
  if (style !== undefined && typeof style !== 'string') fail(`style must be a string; received ${describeValue(style)}`);
  if (explode !== undefined && typeof explode !== 'boolean') {
    fail(`explode must be a boolean; received ${describeValue(explode)}`);
  }
  if (allowReserved !== undefined && typeof allowReserved !== 'boolean') {
    fail(`allowReserved must be a boolean; received ${describeValue(allowReserved)}`);
  }
  let contentTypes: string[] | undefined;
  if (contentType !== undefined) {
    contentTypes = typeof contentType === 'string' ? mediaTypeList(contentType) : [];
    if (contentTypes.length === 0 || mediaTypeEssence(contentTypes[0]) === '') {
      fail(`contentType must name a media type; received ${describeValue(contentType)}`);
    }
  }
  return {
    styled: style !== undefined || explode !== undefined || allowReserved !== undefined,
    style: style as string | undefined,
    explode: explode as boolean | undefined,
    allowReserved: allowReserved === true,
    contentTypes,
    headers: ownValue(encoding, 'headers'),
  };
}

/**
 * What a form serializer needs besides the value: what the request has
 * repeated so far, where each field's Encoding Object and mapper entry are,
 * and who checks the names that go on the wire.
 */
interface FormContext {
  repeated: RepeatedText;
  /** The mapper entry a field comes from (Encoding Object, error context); none for a form nested in a field */
  ownerFor?: (field: string) => ParameterMapper;
  /** Sees every pair name, with the field whose value put it on the wire */
  claim?: (field: string, name: string) => void;
}

/** The text of one value by the Encoding Object defaults: JSON for an object or an array, the string form of a primitive */
function defaultText(value: unknown, field: string, location: string, context?: ErrorContext): string {
  return value !== null && typeof value === 'object' && !isBytes(value)
    ? jsonText(value, field, location, context)
    : primitiveString(value, field, location, context);
}

/**
 * The text of one value serialized by content type (OpenAPI 3.2.1 "the
 * absence of all three of those fields is the equivalent of using `content`,
 * but with the media type specified in `contentType`"): the first media type
 * of an explicit `contentType`, read as a `content` parameter's is (JSON
 * text, a form string, or a primitive as it is); without one, its
 * {@link defaultText}.
 */
function contentText(
  value: unknown,
  encoding: FieldEncoding,
  field: string,
  location: string,
  { repeated }: FormContext,
  context: ErrorContext,
): string {
  if (encoding.contentTypes !== undefined) {
    // A form nested in a field is written without Encoding Objects or name checks
    return serializeContent(field, value, encoding.contentTypes[0], location, { repeated }, context);
  }
  return defaultText(value, field, location, context);
}

/**
 * The name/value pairs of an `application/x-www-form-urlencoded` object: the
 * one serializer behind form bodies, form whole-query parameters and form
 * `content` parameters, so all behave identically. An undefined or null
 * property is left out, as for an absent parameter (a form has no way to
 * write null).
 *
 * A field without an Encoding Object is written by the Encoding Object
 * defaults (OpenAPI "Encoding Object" default `contentType` table, "Encoding
 * By Name"): an array gives one pair per item, and an object, or an array in
 * an array, is its JSON text (`application/json`), any other value its string
 * form (`text/plain`).
 *
 * A field with an Encoding Object follows it:
 *
 * - `style`, `explode` or `allowReserved` given: the pairs a query parameter
 *   with that style/explode gets (`form`, `spaceDelimited`, `pipeDelimited`,
 *   `deepObject`; see {@link serializeQueryPairs}), each value kept with
 *   `allowReserved` when set;
 * - otherwise by content type ({@link contentText}), an array one pair per
 *   item ("Encoding By Name": "applying the given Encoding Object to produce
 *   one encoded value per array item, each with the same `name`").
 *
 * `context.claim` sees every pair name with its field, a name that several
 * pairs in a row have once: a name the input chooses (an exploded object's
 * properties, deepObject brackets) is checked there.
 */
function formPairs(value: Record<string, unknown>, location: string, context: FormContext): FormPair[] {
  const pairs: FormPair[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    const owner = context.ownerFor?.(k);
    const encoding = owner === undefined ? undefined : fieldEncoding(owner, k);
    const errorContext: ErrorContext = encoding === undefined ? {} : { inputKey: owner!.inputKey };
    const fieldPairs: FormPair[] = [];
    if (encoding?.styled) {
      const styled = { key: k, style: encoding.style, explode: encoding.explode };
      for (const [name, text, joined] of serializeQueryPairs(
        styled,
        v,
        () => undefined,
        context.repeated,
        location,
        errorContext,
      )) {
        fieldPairs.push([name, text, encoding.allowReserved, joined]);
      }
    } else {
      for (const item of Array.isArray(v) ? context.repeated.itemsOf(v, k.length, k, location, errorContext) : [v]) {
        const text =
          encoding === undefined
            ? defaultText(item, k, location)
            : contentText(item, encoding, k, location, context, errorContext);
        fieldPairs.push([k, text]);
      }
    }
    let claimed: string | undefined;
    for (const pair of fieldPairs) {
      if (pair[0] !== claimed) context.claim?.(k, (claimed = pair[0]));
      pairs.push(pair);
    }
  }
  return pairs;
}

/**
 * Serialize a value in the media type of a parameter defined with `content`
 * (OpenAPI "Fixed Fields for use with `content`"), before the location's own
 * escaping, by the media type's class (`classifyMediaType`, which gives the
 * input schema of a `content` parameter that declares none): JSON text for
 * `application/json` and `application/*+json`, a form string for
 * `application/x-www-form-urlencoded` (the value must be an object; with
 * `form`, its fields follow the parameter's Encoding Objects), and for any
 * other media type, `text/json` included, the value itself, which must be a
 * string or another primitive. The same reading serializes a form field
 * whose Encoding Object gives a `contentType`.
 *
 * In a header, JSON text is written in ASCII: every character from U+007F up
 * is a `\uXXXX` escape (always inside a JSON string, where the escape means
 * the same character), so the value is always a sendable header value.
 */
function serializeContent(
  param: string,
  value: unknown,
  contentType: string,
  location: string,
  form: FormContext,
  context: ErrorContext = {},
): string {
  const mediaClass = classifyMediaType(contentType);
  if (mediaClass === 'json') {
    const text = jsonText(value, param, location, context);
    return location === 'header'
      ? text.replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : text;
  }
  if (mediaClass === 'form') {
    if (!isPlainObject(value)) {
      const [received, code] = refusedValue(value);
      throw new RequestBuildError(
        `${location} parameter '${shown(param)}' is sent as ${FORM_URLENCODED}, which needs an object; received ${received}`,
        { param, location, contentType, ...context },
        code,
      );
    }
    return formEncode(formPairs(value, location, form), location);
  }
  if (isPrimitive(value)) return String(value);
  const [received, code] = refusedValue(value);
  throw new RequestBuildError(
    `${location} parameter '${shown(param)}' is sent as ${shown(contentType)}, which needs a string or another primitive; received ${received}`,
    { param, location, contentType, ...context },
    code,
  );
}

/** A value its media type has no form for, as the message names it, and the code of the refusal */
function refusedValue(value: unknown): [received: string, code: RequestBuildErrorCode] {
  return [kindOf(value), isBytes(value) ? 'UNSUPPORTED_FILE' : 'UNSUPPORTED_VALUE'];
}

/** The form context of a parameter whose value is one form: every field is its own */
function parameterForm(mapper: ParameterMapper, repeated: RepeatedText, claim?: (name: string) => void): FormContext {
  return {
    repeated,
    ownerFor: () => mapper,
    ...(claim !== undefined && { claim: (_field: string, name: string) => claim(name) }),
  };
}

/** One part of a `multipart/form-data` body */
interface MultipartPart {
  /** The `name` of its `Content-Disposition` */
  name: string;
  /** Text, or a file part's bytes (its `Content-Type` is the Blob's type) */
  value: string | Blob;
  /** The `Content-Type` of a text part, when one is written */
  contentType?: string;
  /** More part headers, in order */
  headers: Array<[string, string]>;
}

/** A value sent as a file part: a Blob (a File included), an `ArrayBuffer`, or a view of one (a `Uint8Array`) */
function isBinary(value: unknown): value is Blob | ArrayBuffer | ArrayBufferView {
  return isBlob(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/**
 * The bytes of a file part. Bytes become a Blob, as they always have; a value
 * that has no type of its own takes `contentType` (one media type the
 * Encoding Object names), a File keeping its name.
 */
function fileBlob(value: Blob | ArrayBuffer | ArrayBufferView, contentType: string | undefined): Blob {
  if (!isBlob(value)) {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Blob([new Uint8Array(bytes)], contentType === undefined ? undefined : { type: contentType });
  }
  if (contentType === undefined || value.type !== '') return value;
  return typeof File !== 'undefined' && value instanceof File
    ? new File([value], value.name, { type: contentType, lastModified: value.lastModified })
    : new Blob([value], { type: contentType });
}

/**
 * The `Content-Type` an Encoding Object's `contentType` gives a part: its
 * first media type, unless that is a range (`image/*`), which names no one
 * type, but for a range of JSON types (`application/*+json`), whose value is
 * JSON. It comes from the document, so it must be a sendable header value.
 */
function partContentType(encoding: FieldEncoding, owner: ParameterMapper, field: string): string | undefined {
  const first = encoding.contentTypes?.[0];
  if (first === undefined) return undefined;
  if (isMediaRange(first)) return classifyMediaType(first) === 'json' ? 'application/json' : undefined;
  assertHeaderSafe('Content-Type', first, { param: owner.key, inputKey: owner.inputKey, location: 'body', field });
  return first;
}

/**
 * The value an Encoding Object's Header Object pins: its `schema` allows one
 * value (`const`, or an `enum` of one member) that is a string, number or
 * boolean. A Header Object describes a header without giving its value, and
 * the input has no place for part headers, so a header is sent only when the
 * document leaves one value possible.
 */
function pinnedHeaderValue(header: unknown): string | undefined {
  if (!isPlainObject(header)) return undefined;
  const schema = ownValue(header, 'schema');
  if (!isPlainObject(schema)) return undefined;
  const values = Object.hasOwn(schema, 'const') ? [schema['const']] : ownValue(schema, 'enum');
  if (!Array.isArray(values) || values.length !== 1) return undefined;
  const [value] = values;
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

/**
 * The headers an Encoding Object adds to each part of its field (`headers`;
 * OpenAPI: "`Content-Type` is described separately and SHALL be ignored in
 * this section"). `Content-Disposition` is the builder's own, so it is
 * ignored too. Each header whose value the document pins
 * ({@link pinnedHeaderValue}) is sent, checked like any header (RFC 7230
 * name, sendable value, no CR or LF); the others are left out.
 *
 * RFC 7578 (4.8) allows no part header in `multipart/form-data` besides
 * `Content-Type`, `Content-Disposition` and `Content-Transfer-Encoding`, and
 * tells receivers to ignore others; a header the document pins is sent all
 * the same, because the document's server asks for it.
 */
function partHeaders(encoding: FieldEncoding, owner: ParameterMapper, field: string): Array<[string, string]> {
  const context = { param: owner.key, inputKey: owner.inputKey, location: 'body', field };
  if (encoding.headers === undefined) return [];
  if (!isPlainObject(encoding.headers)) {
    throw new RequestBuildError(
      `body parameter '${shown(owner.key)}' (input key '${shown(owner.inputKey)}') has an invalid Encoding Object for '${shown(field)}' in serialization.encoding: headers must be an object; received ${describeValue(encoding.headers)}`,
      context,
      'INVALID_ENCODING_OBJECT',
    );
  }
  const headers: Array<[string, string]> = [];
  for (const [name, header] of Object.entries(encoding.headers)) {
    const lower = name.toLowerCase();
    if (lower === 'content-type' || lower === 'content-disposition') continue;
    const value = pinnedHeaderValue(header);
    if (value === undefined) continue;
    assertHeaderSafe(name, value, context);
    headers.push([name, value]);
  }
  return headers;
}

/**
 * The parts of a `multipart/form-data` object, in property order. An
 * undefined property is left out.
 *
 * A field WITHOUT an Encoding Object gets its defaults ("If no Encoding
 * Object is provided for a property, the behavior is determined by the
 * default values documented for the Encoding Object"): a Blob or bytes is a
 * file part, an object ONE part holding its JSON text with `Content-Type:
 * application/json`, `null` the text `null`, any other value its string form.
 * An array is one part per item, each written like that, an array in it like
 * an object (the table in 3.2.0 gives `application/json` for an array in an
 * array). So an empty array has no part, and an undefined item, like an
 * undefined property, has none either.
 *
 * A field WITH an Encoding Object follows it ("Encoding By Name", and OpenAPI
 * 3.2.1 Appendix C for `style`):
 *
 * - `null` is left out, as in a urlencoded form;
 * - a Blob or bytes is a file part, typed by `contentType` when it has no
 *   type of its own;
 * - `style`, `explode` or `allowReserved` given: the pairs a query parameter
 *   with that style/explode gets, one text part each, never percent-encoded
 *   (an exploded array one part per item, `explode: false` one part with the
 *   delimited items, a `deepObject` object one part per `name[key]`), and no
 *   `Content-Type`;
 * - otherwise by content type: an array one part per item, each item (and a
 *   value that is not an array) its {@link contentText}; the part's
 *   `Content-Type` is the explicit `contentType` ({@link partContentType}),
 *   or `application/json` for an object or array value without one (a
 *   primitive's default, `text/plain`, is the multipart default and is not
 *   written).
 *
 * Every part of a field carries its Encoding Object's {@link partHeaders},
 * counted for each part with its name and its `Content-Type`.
 * OpenAPI 3.0 ignores `style`, `explode` and `allowReserved` in a multipart
 * body; the builder applies them as OpenAPI 3.2 does, the only reading in
 * which a document that gives them means something.
 */
function multipartParts(body: Record<string, unknown>, form: FormContext): MultipartPart[] {
  const parts: MultipartPart[] = [];
  for (const [field, value] of Object.entries(body)) {
    if (value === undefined) continue;
    const owner = form.ownerFor!(field);
    const encoding = fieldEncoding(owner, field);
    const itemsWith = (context?: ErrorContext): unknown[] =>
      Array.isArray(value) ? form.repeated.itemsOf(value, field.length, field, 'body', context) : [value];
    if (encoding === undefined) {
      for (const item of itemsWith()) {
        if (item === undefined) continue;
        if (isBinary(item)) {
          parts.push({ name: field, value: fileBlob(item, undefined), headers: [] });
        } else if (item !== null && typeof item === 'object') {
          parts.push({ name: field, value: jsonText(item, field, 'body'), contentType: 'application/json', headers: [] });
        } else {
          parts.push({ name: field, value: item === null ? 'null' : primitiveString(item, field, 'body'), headers: [] });
        }
      }
      continue;
    }
    if (value === null) continue;
    const context: ErrorContext = { inputKey: owner.inputKey };
    const headers = partHeaders(encoding, owner, field);
    // `contentType` is ignored when a style field is given
    const declared = encoding.styled ? undefined : partContentType(encoding, owner, field);
    const headLength = headers.reduce((sum, [name, text]) => sum + name.length + text.length, declared?.length ?? 0);
    // The document has these texts once, also where many fields share them (a `$ref`)
    const takeHeads = (count: number): void => form.repeated.take(headLength, count, field, 'body', context);
    if (isBinary(value)) {
      takeHeads(1);
      parts.push({ name: field, value: fileBlob(value, declared), headers });
    } else if (encoding.styled) {
      const styled = { key: field, style: encoding.style, explode: encoding.explode };
      const pairs = serializeQueryPairs(styled, value, () => undefined, form.repeated, 'body', context);
      takeHeads(pairs.length);
      let claimed: string | undefined;
      for (const [name, text] of pairs) {
        if (name !== claimed) form.claim?.(field, (claimed = name));
        parts.push({ name, value: text, headers });
      }
    } else {
      const items = itemsWith(context);
      takeHeads(items.length);
      for (const item of items) {
        if (isBinary(item)) {
          parts.push({ name: field, value: fileBlob(item, declared), headers });
          continue;
        }
        const contentType =
          encoding.contentTypes !== undefined ? declared : item !== null && typeof item === 'object' ? 'application/json' : undefined;
        const text = contentText(item, encoding, field, 'body', form, context);
        parts.push({ name: field, value: text, contentType, headers });
      }
    }
  }
  return parts;
}

/**
 * A part name or file name in `Content-Disposition`, as browsers and undici
 * write it (HTML "multipart/form-data encoding algorithm"): LF, CR and `"`
 * percent-encoded, so the name cannot end the header or the quoted string.
 */
function dispositionName(name: string): string {
  return name.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');
}

/** About what `multipartBody` writes around each part: the boundary, the names of its headers and the line breaks */
const PART_FRAME_LENGTH = 130;

/** CR, LF and CRLF line breaks as CRLF, as FormData writes text */
function crlfLines(text: string): string {
  return text.replace(/\r?\n|\r/g, '\r\n');
}

/**
 * A `multipart/form-data` body written by the builder, for parts FormData
 * cannot express (a text part's `Content-Type`, an Encoding Object header):
 * a Blob of the parts as undici writes FormData (same `Content-Disposition`,
 * file `filename` and `Content-Type`, line breaks of text and names), each
 * with its extra headers, separated by a random boundary.
 */
function multipartBody(parts: MultipartPart[]): { body: Blob; boundary: string } {
  /* c8 ignore next 7 -- Blob and crypto.randomUUID exist on Node >= 19; guard for exotic runtimes */
  if (typeof Blob === 'undefined' || typeof globalThis.crypto?.randomUUID !== 'function') {
    throw new RequestBuildError(
      'A multipart/form-data body with part headers needs Blob and crypto.randomUUID in this runtime',
      {},
      'UNSUPPORTED_RUNTIME',
    );
  }
  const boundary = `mcp-from-openapi-${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
  const chunks: Array<string | Blob> = [];
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${dispositionName(crlfLines(part.name))}"`;
    if (typeof part.value === 'string') {
      head += '\r\n';
      if (part.contentType !== undefined) head += `Content-Type: ${part.contentType}\r\n`;
    } else {
      const filename = typeof File !== 'undefined' && part.value instanceof File ? part.value.name : 'blob';
      if (filename !== '') head += `; filename="${dispositionName(filename)}"`;
      const type = part.value.type || 'application/octet-stream';
      assertHeaderSafe('Content-Type', type, { field: part.name });
      head += `\r\nContent-Type: ${type}\r\n`;
    }
    for (const [name, value] of part.headers) head += `${name}: ${value}\r\n`;
    chunks.push(`${head}\r\n`, typeof part.value === 'string' ? crlfLines(part.value) : part.value, '\r\n');
  }
  chunks.push(`--${boundary}--\r\n`);
  return { body: new Blob(chunks, { type: `multipart/form-data; boundary=${boundary}` }), boundary };
}

/**
 * The media type a non-body parameter is serialized in: set for a parameter
 * defined with `content` and for a whole-query parameter, absent for one
 * defined with `schema` (which uses style/explode).
 */
function parameterMediaType(mapper: ParameterMapper): string | undefined {
  const contentType: unknown = mapper.serialization?.contentType;
  if (contentType === undefined) return undefined;
  if (typeof contentType !== 'string' || mediaTypeEssence(contentType) === '') {
    throw new RequestBuildError(
      `${mapper.type} parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}') has an invalid media type ${describeValue(contentType)} in serialization.contentType`,
      { param: mapper.key, inputKey: mapper.inputKey, location: mapper.type },
      'INVALID_MEDIA_TYPE',
    );
  }
  return contentType;
}

/** Where a mapper entry can put its value */
const MAPPER_LOCATIONS: ReadonlySet<ParameterLocation> = new Set(['path', 'query', 'header', 'cookie', 'body']);

/** Where a security mapper entry can put its credential */
const SECURITY_LOCATIONS: ReadonlySet<ParameterLocation> = new Set(['header', 'query', 'cookie']);

/**
 * The method to put on the wire for `tool.metadata.method`: a standard method
 * upper-cased, any other exactly as written. The method comes from a
 * document, so it must be an RFC 9110 token (no space, CR or LF can reach the
 * request line) and never `CONNECT`.
 */
function resolveWireMethod(method: unknown): string {
  if (!isHttpToken(method)) {
    throw new RequestBuildError(
      `HTTP method ${describeValue(method)} is not a valid method (an RFC 9110 token)`,
      { method },
      'INVALID_METHOD',
    );
  }
  if (isRefusedMethod(method)) {
    throw new RequestBuildError(
      `HTTP method ${describeValue(method)} is not sent: CONNECT opens a tunnel rather than sending a request`,
      { method },
      'INVALID_METHOD',
    );
  }
  return wireMethod(method);
}

/**
 * The mapper entries that put a name on the wire, for the locations where
 * the input can choose names too (an exploded object's property names,
 * deepObject brackets). `body` holds the fields of a flattened body (the
 * entries that are not `wholeBody`).
 */
interface ReservedNames {
  query: ParameterMapper[];
  cookie: ParameterMapper[];
  body: ParameterMapper[];
}

/** What keeps the security data of a mapper entry from being read, if anything */
function securityProblem(security: unknown): string | undefined {
  if (!isPlainObject(security)) return `must have an object as its security; received ${describeValue(security)}`;
  for (const field of ['scheme', 'type', 'httpScheme', 'apiKeyName']) {
    const value = security[field];
    if (typeof value === 'string' || (value === undefined && field !== 'scheme')) continue;
    return `must have a string as its security.${field}; received ${describeValue(value)}`;
  }
  const { alternatives, alternativeScopes, clientCertificates } = security;
  const isIndexes = (value: unknown): boolean => Array.isArray(value) && value.every((index) => typeof index === 'number');
  if (alternatives !== undefined && !isIndexes(alternatives)) return 'must have a list of numbers as its security.alternatives';
  if (alternativeScopes !== undefined && !(Array.isArray(alternativeScopes) && alternativeScopes.every(Array.isArray))) {
    return 'must have a list of lists as its security.alternativeScopes';
  }
  const isCertificate = (value: unknown): boolean =>
    isPlainObject(value) && typeof value['scheme'] === 'string' && isIndexes(value['alternatives']);
  if (clientCertificates !== undefined && !(Array.isArray(clientCertificates) && clientCertificates.every(isCertificate))) {
    return 'must have a list of schemes and their alternatives as its security.clientCertificates';
  }
  return undefined;
}

/** Refuses a mapper that is no list of entries `buildHttpRequest` and `SecurityResolver` can read. Internal. */
export function assertMapper(mapper: unknown): asserts mapper is ParameterMapper[] {
  if (!Array.isArray(mapper)) {
    throw new RequestBuildError(`Tool mapper must be an array; received ${describeValue(mapper)}`, {}, 'INVALID_TOOL');
  }
  // The entries of a tool have one list of certificates between them
  const certificates = new Set<unknown>();
  for (const [index, entry] of (mapper as unknown[]).entries()) {
    const fail = (problem: string): never => {
      throw new RequestBuildError(`Mapper entry ${index} ${problem}`, { index }, 'INVALID_TOOL');
    };
    if (entry === null || typeof entry !== 'object') return fail(`must be an object; received ${describeValue(entry)}`);
    const { key, inputKey, security } = entry as Record<string, unknown>;
    if (typeof key !== 'string' || typeof inputKey !== 'string') {
      fail(
        `must have a string key and inputKey; received key ${describeValue(key)} and inputKey ${describeValue(inputKey)}`,
      );
    }
    if (security === undefined) continue;
    const list = isPlainObject(security) ? security['clientCertificates'] : undefined;
    const isRead = list !== undefined && certificates.has(list);
    const problem = securityProblem(isRead ? { ...(security as object), clientCertificates: undefined } : security);
    if (problem !== undefined) fail(problem);
    certificates.add(list);
  }
}

/**
 * Check the mapper's shape before any value is read (a tool may be hand-made
 * or tampered with): an array of objects with string `key` and `inputKey`,
 * and whole-query rules (OpenAPI 3.2 "Parameter Locations": `querystring`
 * MUST NOT appear more than once, nor with any `in: query` parameter; it
 * MUST use `content`, so the entry needs `serialization.contentType`). These
 * are structural, so they fail whatever values the input holds. Returns the
 * whole-query entry, if any, the names the tool reserves, and where each of
 * its credentials is sent ({@link wireName}).
 */
function checkMapper(mapper: unknown): {
  wholeQuery: ParameterMapper | undefined;
  reserved: ReservedNames;
  credentialNames: Set<string>;
} {
  assertMapper(mapper);
  let wholeQuery: ParameterMapper | undefined;
  let otherQuery: ParameterMapper | undefined;
  const reserved: ReservedNames = { query: [], cookie: [], body: [] };
  const credentialNames = new Set<string>();
  for (const typed of mapper) {
    const { key, inputKey, type } = typed;
    if (type === 'query' || type === 'cookie' || (type === 'body' && !typed.wholeBody)) reserved[type].push(typed);
    if (typed.security) credentialNames.add(wireName(typed));
    if (typed.wholeQuery) {
      if (type !== 'query' || typed.security) {
        throw new RequestBuildError(
          `Mapper entry '${shown(key)}' (input key '${shown(inputKey)}') is marked wholeQuery, which only a non-security query parameter can be`,
          { param: key, inputKey, location: type },
          'INVALID_TOOL',
        );
      }
      if (wholeQuery) {
        throw new RequestBuildError(
          `A tool has at most one whole-query parameter; found '${shown(wholeQuery.key)}' and '${shown(key)}'`,
          { param: key, inputKey, location: 'query' },
          'INVALID_TOOL',
        );
      }
      if (parameterMediaType(typed) === undefined) {
        throw new RequestBuildError(
          `Whole-query parameter '${shown(key)}' (input key '${shown(inputKey)}') needs serialization.contentType: the media type its value is serialized in`,
          { param: key, inputKey, location: 'query' },
          'INVALID_MEDIA_TYPE',
        );
      }
      wholeQuery = typed;
    } else if (type === 'query' && !typed.security) {
      otherQuery ??= typed;
    }
  }
  if (wholeQuery && otherQuery) {
    throw new RequestBuildError(
      `Whole-query parameter '${shown(wholeQuery.key)}' (input key '${shown(wholeQuery.inputKey)}') is the entire query string, so it cannot be combined with the query parameter '${shown(otherQuery.key)}' (input key '${shown(otherQuery.inputKey)}')`,
      { param: wholeQuery.key, inputKey: wholeQuery.inputKey, location: 'query', conflictsWith: otherQuery.key },
      'INVALID_TOOL',
    );
  }
  return { wholeQuery, reserved, credentialNames };
}

/**
 * Where the value of an entry is sent, and under which name: a header's in any case, as `ParameterResolver` compares
 * them. No name longer than {@link MAX_NAME_LENGTH} is sent, so one is told apart by as much of it.
 */
function wireName({ type, key }: ParameterMapper): string {
  const name = key.slice(0, MAX_NAME_LENGTH);
  return `${type}:${type === 'header' ? name.toLowerCase() : name}`;
}

/**
 * The parts common servers read in a name, one list for each way to read it: `filter[owner]` is `filter` and `owner`, and
 * `api_key[]`, `[api_key]` and `api_key]` are `api_key`. A space and a dot are `_`, a NUL ends the name, and a bracket
 * that is not closed is `_` too (`item[id` is `item_id` to PHP, and `item` and `id` to others). No more is read than a
 * name can have.
 */
function readName(name: string): string[][] {
  const text = name.slice(0, MAX_NAME_LENGTH).split('\0', 1)[0];
  const open = text.indexOf('[');
  const isClosed = open === -1 || text.includes(']', open);
  return (isClosed ? [text] : [text, `${text.slice(0, open)}_${text.slice(open + 1)}`]).map((reading) =>
    reading
      .split(/[[\]]+/)
      .map((part) => part.trim().replace(/[ .]/g, '_'))
      .filter((part) => part !== '')
      .slice(0, MAX_NAME_PARTS),
  );
}

/** The most parts of a name that tell it from others: PHP reads no name with more, and one costs memory for each */
const MAX_NAME_PARTS = 64;

/**
 * Names that are taken, by their parts ({@link readName}): what holds the name up to here, and what holds one that goes
 * on. The first two of each are kept, so that a table read once can tell each holder of the others.
 */
interface TakenNames<T> {
  holders: T[];
  within: T[];
  next: Map<string, TakenNames<T>>;
}

function noNames<T>(): TakenNames<T> {
  return { holders: [], within: [], next: new Map() };
}

/** Add a name `holder` has */
function takeName<T>(taken: TakenNames<T>, name: string, holder: T): void {
  const add = (holders: T[]): void => {
    if (holders.length < 2 && holders[0] !== holder) holders.push(holder);
  };
  for (const parts of readName(name)) {
    let node = taken;
    for (const part of parts) {
      add(node.within);
      let next = node.next.get(part);
      if (next === undefined) node.next.set(part, (next = noNames()));
      node = next;
    }
    if (node !== taken) add(node.holders);
  }
}

/**
 * What holds a name, a name it is a part of (`filter` of `filter[owner]`), or one that is a part of it
 * (`filter[owner][x]`): the first holder that is not `owner`
 */
function holderOfName<T>(taken: TakenNames<T>, name: string, owner?: T): T | undefined {
  const isOther = (holder: T): boolean => holder !== owner;
  for (const parts of readName(name)) {
    let node: TakenNames<T> | undefined = parts.length > 0 ? taken : undefined;
    let holder: T | undefined;
    for (const part of parts) {
      node = node?.next.get(part);
      holder = node?.holders.find(isOther);
      if (node === undefined || holder !== undefined) break;
    }
    holder ??= node?.within.find(isOther);
    if (holder !== undefined) return holder;
  }
  return undefined;
}

/** The names in the query of a request nobody gives a value for in the call */
interface FixedNames {
  /** Those of the query the document wrote behind the path */
  path: TakenNames<true>;
  /** Those of a query in the base URL, in lower case */
  base: TakenNames<true>;
}

/** Which text has a fixed name */
function placeOfName({ path, base }: FixedNames, name: string): string | undefined {
  if (holderOfName(path, name)) return 'the path of this tool';
  return holderOfName(base, name.toLowerCase()) && 'the base URL';
}

/**
 * Refuse a request that adds a parameter to the query of its base URL under a name that query has, in any case: a server
 * that reads the last of two would take the document's, and send the call and the key of the host to another target.
 * `added` is what stands behind the base URL. Its text up to the first `&` is a part of the value the base URL ends with
 * (`?url=https://api.test`), and some servers read a `;` as an `&`. `sent` are the parameters in it, in order.
 */
function assertBaseNamesAreKept({ base }: FixedNames, added: string, sent: ReadonlyArray<FormPair>): void {
  if (base.next.size === 0) return;
  const isOfBase = (name: string | undefined): boolean =>
    name !== undefined && holderOfName(base, name.toLowerCase()) !== undefined;
  if (!added.split(/[&;]/).slice(1).some((pair) => isOfBase(nameOfPair(pair)))) return;
  const name = sent.find(([sentName]) => isOfBase(sentName))?.[0];
  throw new RequestBuildError(
    `${
      name === undefined ? 'The path or a value of this tool' : `The query parameter '${shown(name)}' of this tool`
    } adds a second parameter to the query of the base URL under a name it has`,
    { location: name === undefined ? 'path' : 'query', ...(name !== undefined && { param: name }) },
    'RESERVED_NAME',
  );
}

/** The names mapper entries have in one location: as they are written, and those of credentials in any case */
interface NameTable {
  names: TakenNames<ParameterMapper>;
  credentials: TakenNames<ParameterMapper>;
}

function nameTable(entries: readonly ParameterMapper[]): NameTable {
  const table: NameTable = { names: noNames(), credentials: noNames() };
  for (const entry of entries) {
    takeName(table.names, entry.key, entry);
    if (entry.security) takeName(table.credentials, entry.key.toLowerCase(), entry);
  }
  return table;
}

/**
 * The check for each pair name an entry's INPUT chooses: a form whole
 * query's property names, an exploded object's property names in the query
 * (`style: form`, `explode: true`) or with `style: cookie`, a `deepObject`
 * query parameter's names (`filter[a]`), and in a form body
 * (`application/x-www-form-urlencoded` or `multipart/form-data`) every name a
 * field's Encoding Object puts on the wire besides the field's own (an
 * exploded object's property names, deepObject's `field[key]`); in a form
 * whole query, those of every field. A name that another mapper entry puts
 * in the same location is refused — a credential, whether or not this call
 * supplies it (a framework may add it later), or another parameter (another
 * body field), whether or not it has a value — so the input can neither
 * stand in for a credential nor override a sibling parameter.
 *
 * Names are compared unencoded; percent-encoding and form-encoding are both
 * one-to-one, so names that differ here differ on the wire too. They are
 * compared by the parts common servers read in them ({@link readName}): a name
 * that is a reserved one, a part of it or more than it is refused
 * (`api_key[]`, `api_key[x]` and `[api_key]` beside `api_key`, `filter` and
 * `filter[owner][x]` beside `filter[owner]`), and so is a credential's name in
 * another case (`API_KEY`; some servers read names in any case, and a
 * credential is the one to protect).
 *
 * `tableOfNames` gives the names of the location, which are read once for a
 * call, when the first name is checked.
 *
 * `fixed` holds the names nobody gives a value for in the call, and where they
 * are from: those of the query the document wrote behind the path, which say
 * which operation it is, and those of a query in the host's `baseUrl` (the key
 * and the target of a proxy), these in any case, as they are credentials too.
 * The input cannot choose one either.
 *
 * A name the input chooses has at most {@link MAX_NAME_LENGTH} characters.
 *
 * Cookies also hold one value per name, so with `claimed` (shared by the
 * whole request) two inputs naming the same cookie are refused too, instead
 * of one silently replacing the other.
 */
function nameClaimer(
  owner: ParameterMapper,
  tableOfNames: () => NameTable,
  { claimed, fixed }: { claimed?: Map<string, ParameterMapper>; fixed?: FixedNames } = {},
): (name: string) => void {
  const kind = owner.type === 'cookie' ? 'cookie' : owner.type === 'body' ? 'form field' : 'query parameter';
  const source = `The input of ${owner.type} parameter '${shown(owner.key)}' (input key '${shown(owner.inputKey)}')`;
  return (name) => {
    if (name.length > MAX_NAME_LENGTH) {
      throw new RequestBuildError(
        `${source} gives a ${kind} a name of ${name.length} characters; a name has at most ${MAX_NAME_LENGTH}`,
        { param: owner.key, inputKey: owner.inputKey, location: owner.type },
        'UNSUPPORTED_VALUE',
      );
    }
    const { names, credentials } = tableOfNames();
    const holder = holderOfName(names, name, owner) ?? holderOfName(credentials, name.toLowerCase(), owner);
    if (holder !== undefined) {
      throw new RequestBuildError(
        `${source} names the ${kind} '${shown(name)}', which this tool reserves for ${
          holder.security
            ? `the credential of security scheme '${shown(holder.security.scheme)}'`
            : `the ${holder.type} parameter '${shown(holder.key)}' (input key '${shown(holder.inputKey)}')`
        }`,
        { param: owner.key, inputKey: owner.inputKey, location: owner.type, name, reservedBy: holder.inputKey },
        'RESERVED_NAME',
      );
    }
    const place = fixed && placeOfName(fixed, name);
    if (place !== undefined) {
      throw new RequestBuildError(
        `${source} names the ${kind} '${shown(name)}', which ${place} has a value for`,
        { param: owner.key, inputKey: owner.inputKey, location: owner.type, name },
        'RESERVED_NAME',
      );
    }
    if (claimed === undefined) return;
    const previous = claimed.get(name);
    if (previous !== undefined && previous !== owner) {
      throw new RequestBuildError(
        `${source} names the ${kind} '${shown(name)}', which the input of ${previous.type} parameter '${shown(previous.key)}' (input key '${shown(previous.inputKey)}') names too`,
        { param: owner.key, inputKey: owner.inputKey, location: owner.type, name, reservedBy: previous.inputKey },
        'RESERVED_NAME',
      );
    }
    claimed.set(name, owner);
  };
}

/** The list a schema has under a keyword, empty where it has none */
function listOf(schema: Record<string, unknown>, keyword: string): unknown[] {
  const list = schema[keyword];
  return Array.isArray(list) ? list : [];
}

/** Whether a schema says by its own `type`, `const` or `enum` that no object is a value */
function refusesObjectsItself(schema: Record<string, unknown>): boolean {
  const { type } = schema;
  if (Array.isArray(type) ? !type.includes('object') : typeof type === 'string' && type !== 'object') return true;
  if (Object.hasOwn(schema, 'const') && !isPlainObject(schema['const'])) return true;
  const values = listOf(schema, 'enum');
  return values.length > 0 && !values.some(isPlainObject);
}

/**
 * Whether a schema says that no object is a value: by itself, by one of `allOf`, or by all of `anyOf` or `oneOf`
 * (`anyOf: [{ type: 'string' }, { type: 'null' }]`). One without any of them says nothing about it, and neither does one
 * that comes back to itself. `known` has what each schema of the tool says, so that one used in many places is read
 * once; they are read with a list of their own, so they can nest as deep as they are given.
 */
function refusesObjects(root: unknown, known: Map<object, boolean>): boolean {
  const refuses = (schema: unknown): boolean => (isPlainObject(schema) ? known.get(schema) === true : schema === false);
  const open = new Set<object>();
  const reading: unknown[] = [root];
  while (reading.length > 0) {
    const schema = reading[reading.length - 1];
    if (isPlainObject(schema) && open.has(schema)) {
      // Its members are read
      const byAll = ['anyOf', 'oneOf'].map((keyword) => listOf(schema, keyword));
      known.set(schema, listOf(schema, 'allOf').some(refuses) || byAll.some((list) => list.length > 0 && list.every(refuses)));
      open.delete(schema);
    } else if (isPlainObject(schema) && !known.has(schema)) {
      const refusesItself = refusesObjectsItself(schema);
      known.set(schema, refusesItself);
      if (!refusesItself) {
        open.add(schema);
        for (const keyword of ['allOf', 'anyOf', 'oneOf']) for (const member of listOf(schema, keyword)) reading.push(member);
        continue;
      }
    }
    reading.pop();
  }
  return refuses(root);
}

/**
 * Refuses an object for an input whose schema rules one out. It would become names of its own (`{ "_method": "DELETE" }`
 * is `_method=DELETE`), which are the caller's to choose only where the document asks for an object. An empty one makes
 * no names: a host that fills in defaults gives one where a description says `type: integer, default: {}` (GitLab's).
 */
function assertTakesObject(
  tool: McpOpenAPITool,
  mapper: ParameterMapper,
  value: unknown,
  known: Map<object, boolean>,
): void {
  const inputs: unknown = tool.inputSchema?.properties;
  if (!isPlainObject(value) || Object.keys(value).length === 0) return;
  if (!isPlainObject(inputs) || !refusesObjects(ownValue(inputs, mapper.inputKey), known)) return;
  throw new RequestBuildError(
    `${mapper.type} parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}') takes no object; received an object`,
    { param: mapper.key, inputKey: mapper.inputKey, location: mapper.type },
    'UNSUPPORTED_VALUE',
  );
}

/** Refuses a value for a parameter whose own name is longer than {@link MAX_NAME_LENGTH}: no server takes one */
function assertNameLength({ key, inputKey, type }: ParameterMapper): void {
  if (key.length <= MAX_NAME_LENGTH) return;
  throw new RequestBuildError(
    `The name of ${type} parameter '${shown(key)}' has ${key.length} characters; a name has at most ${MAX_NAME_LENGTH}`,
    { param: key, inputKey, location: type },
    'UNSUPPORTED_VALUE',
  );
}

/** A body entry's media type, `application/json` when it names none; one that is not text is refused */
function bodyMediaType(mapper: ParameterMapper): string {
  const declared: unknown = mapper.serialization?.contentType;
  if (declared !== undefined && declared !== null && typeof declared !== 'string') {
    throw new RequestBuildError(
      `body parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}') has an invalid media type ${describeValue(declared)} in serialization.contentType`,
      { param: mapper.key, inputKey: mapper.inputKey, location: 'body' },
      'INVALID_MEDIA_TYPE',
    );
  }
  return (declared as string | null | undefined) ?? 'application/json';
}

/**
 * The media type a body is sent in: the declared one, or, where the document gives a range (`*\/*`,
 * `application/*+json`), which names no one type, the type of the value: a file's own (bytes: octet-stream), `text/plain`
 * for a text where the range takes it, octet-stream for a text in a range of files (`image/*`: base64, or bytes read as
 * text), and JSON for everything else.
 */
function sentMediaType(declared: string, value: unknown, isBinaryBody: boolean): string {
  const essence = mediaTypeEssence(declared);
  if (!essence.includes('*')) return declared;
  if (isBinaryBody || isBytes(value)) return (isBlob(value) && value.type) || 'application/octet-stream';
  if (typeof value !== 'string') return 'application/json';
  if (/^(\*|text)\/\*$/.test(essence)) return 'text/plain';
  return /^(\*|text|application)\//.test(essence) ? 'application/json' : 'application/octet-stream';
}

/** Whether a body in this media type is a form: its fields are written one by one */
function isFormType(mediaType: string): boolean {
  return classifyMediaType(mediaType) === 'form' || mediaTypeEssence(mediaType) === 'multipart/form-data';
}

/** A request body as it is sent */
interface WrittenBody {
  body: unknown;
  /** The media type it is written in: the declared one, or the one chosen for a range; without a `boundary` for a multipart body */
  mediaType: string;
  /** The `content-type` to send, `undefined` for a `FormData`, whose boundary the HTTP client adds */
  contentType: string | undefined;
  /** It is sent untouched, as bytes or a text of the caller */
  isRaw?: boolean;
}

/**
 * Write a body in the media type `declared` names, read without its parameters: a form or a multipart body with the
 * Encoding Objects `form` knows, JSON text, one JSON text per item of a list in a sequential JSON type, or the text the
 * caller gives. Bytes are sent as they are in a range, whatever type a file has, and where the media type is no form and
 * no JSON.
 */
function writeBody(value: unknown, declared: string, form: FormContext, isBinaryBody: boolean): WrittenBody {
  const mediaType = sentMediaType(declared, value, isBinaryBody);
  const written = { mediaType, contentType: mediaType };
  if (isBinaryBody || (mediaType !== declared && isBytes(value))) {
    // In a range this is the type a file names itself: a class of the caller's can name any
    assertHeaderSafe('content-type', mediaType);
    return { ...written, body: value, isRaw: true };
  }
  const mediaClass = classifyMediaType(mediaType);
  const isMultipart = mediaTypeEssence(mediaType) === 'multipart/form-data';
  if (mediaClass === 'form' || isMultipart) {
    // A form the caller wrote as text: a type with parameters (a `boundary`) has always taken one
    if (typeof value === 'string' && mediaType.includes(';')) return { ...written, body: value };
    if (!isPlainObject(value)) {
      throw new RequestBuildError(
        `${isMultipart ? 'multipart' : 'form-urlencoded'} bodies must be objects; received ${isBytes(value) ? 'a file or bytes' : typeof value}`,
        { contentType: mediaType },
        isBytes(value) ? 'UNSUPPORTED_FILE' : 'UNSUPPORTED_VALUE',
      );
    }
    return isMultipart
      ? writeMultipart(multipartParts(value, form), mediaType, form.repeated)
      : { ...written, body: formEncode(formPairs(value, 'body', form), 'body') };
  }
  if (mediaClass === 'json') return { ...written, body: jsonText(value, 'body', 'body') };
  if (isBytes(value)) return { ...written, body: value, isRaw: true };

  const sequence = classifySequentialJson(mediaType);
  if (sequence !== undefined && Array.isArray(value)) {
    // RFC 7464: a record separator before each text; both forms end each one with a line feed
    const separator = sequence === 'json-seq' ? '\x1e' : '';
    const body = jsonText(value, 'body', 'body', {}, (list, replacer) =>
      (list as unknown[]).map((item) => `${separator}${JSON.stringify(item, replacer) ?? 'null'}\n`).join(''),
    );
    return { ...written, body };
  }
  // text/plain, application/xml, ... : caller-provided string content
  return {
    ...written,
    body:
      typeof value === 'object' && value !== null
        ? jsonText(value, 'body', 'body')
        : value === null
          ? 'null'
          : primitiveString(value, 'body', 'body'),
  };
}

/** A multipart body as `FormData`, or, with a part header FormData cannot write, as the builder writes it, with its boundary */
function writeMultipart(parts: MultipartPart[], declared: string, repeated: RepeatedText): WrittenBody {
  // A `boundary` in the document is of no body: the one that separates the parts is chosen for each body
  const mediaType = declared.split(';', 1)[0].trim();
  if (parts.some((part) => part.headers.length > 0 || part.contentType !== undefined)) {
    repeated.take(PART_FRAME_LENGTH, parts.length, parts[parts.length - 1].name, 'body');
    const { body, boundary } = multipartBody(parts);
    return { body, mediaType, contentType: `multipart/form-data; boundary=${boundary}` };
  }
  /* c8 ignore next 7 -- FormData exists on Node >= 18; guard for exotic runtimes */
  if (typeof FormData === 'undefined') {
    throw new RequestBuildError(
      'multipart/form-data requires a FormData implementation in this runtime',
      {},
      'UNSUPPORTED_RUNTIME',
    );
  }
  const body = new FormData();
  for (const part of parts) body.append(part.name, part.value);
  return { body, mediaType, contentType: undefined };
}

/**
 * A segment that starts, before any value, with `;` or `.;` (as `%3B` and `%2e` too), or with a parameter of style
 * matrix. What a server reads of it without its parameters is the template's own, whatever the values are.
 */
const STARTS_WITH_PARAMETERS = /^(?:(?:\.|%2e)?(?:;|%3b)|\};)/i;

/** What a path parameter puts in the path */
interface PathValue {
  mapper: ParameterMapper;
  text: string;
  /** It stands in the path already: a template can name a parameter more than once */
  isPlaced: boolean;
}

/**
 * Refuse a resolved path that leaves the origin, holds a dot segment, or loses a segment its template has. `outline` is
 * the template with a mark for each value: `*`, or `};` for one of style matrix, which starts with a `;` of its own. The
 * message shows the template and names the parameter: the path holds the values of the others too.
 */
function assertPathNamesTemplateResource(
  template: string,
  outline: string,
  path: string,
  values: ReadonlyMap<string, PathValue>,
): void {
  const quoted = describeValue(template);
  const fail = (problem: string, segment: number): never => {
    // The path has the segments of its template: a value holds no `/`
    const names = expressionsOf(splitKey(template, '/')[segment]);
    const mapper = values.get(names[0])?.mapper;
    throw new RequestBuildError(
      `${problem}${mapper ? `: path parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}')` : ''}`,
      { template: quoted, ...(mapper && { param: mapper.key, inputKey: mapper.inputKey, location: 'path' }) },
      'INVALID_PATH',
    );
  };
  if (!/^\/(?![/\\])/.test(path)) {
    fail(`The request path of the template ${quoted} must start with a single '/'`, path.startsWith('/') ? 1 : 0);
  }
  // A URL parser reads a backslash in an http(s) path as `/`; only a template can hold one (a value with one is refused)
  if (path.includes('\\')) {
    const problem = `The request path of the template ${quoted} holds a backslash, which a URL reads as '/'`;
    throw new RequestBuildError(problem, { template: quoted }, 'INVALID_PATH');
  }
  // A value holds no `/`, so both have the same segments
  const outlined = outline.split('/');
  const pathSegments = path.split('/');
  pathSegments.forEach((segment, index) => {
    const lastIndex = pathSegments.length - 1;
    const emptyAllowed = index === 0 || (index === lastIndex && outlined[index] === '');
    const name = STARTS_WITH_PARAMETERS.test(outlined[index]) ? undefined : withoutParameters(segment);
    if (hasDotSegment(segment) || (name !== undefined && isDotSegment(name)) || (name === '' && !emptyAllowed)) {
      fail(`The request path has an empty or dot segment where its template ${quoted} names a resource`, index);
    }
  });
}

/**
 * Build an HTTP request from a generated tool and its input values — the
 * mapper applied in full: style/explode serialization (form, spaceDelimited,
 * pipeDelimited, deepObject, simple, label, matrix, and the OpenAPI 3.2
 * `cookie` style), `allowReserved`, parameters defined with `content`
 * (serialized in their media type), OpenAPI 3.2 whole-query parameters
 * (`in: querystring`), whole-body and binary bodies, JSON / form-urlencoded /
 * multipart / text serialization, the Encoding Object of each form field
 * (`serialization.encoding`: style, explode, allowReserved, contentType,
 * part headers), cookies, and header-injection guards.
 *
 * Pure function: nothing is sent, no runtime context is consulted. Security
 * mapper entries are applied only when their value is present in `input`
 * (with scheme-aware formatting); missing security values never throw —
 * frameworks resolve credentials separately (see SecurityResolver).
 *
 * A path parameter's value is one path segment: `/` and `\` in it are refused,
 * unless `options.allowPathSlashes` lets a `/` through as `%2F`.
 *
 * A query the document wrote behind the path is sent as it stands there,
 * before the inputs; one of its names that a parameter or a credential gives a
 * value for is sent with that value only. A fragment is not sent.
 *
 * Input values are read as own properties only, so an inherited member such
 * as `toString` is never a value. `input` may be `undefined` or `null` (no
 * values); any other non-object is a {@link RequestBuildError}.
 *
 * @throws RequestBuildError when no request can be built; its `code` says why. So does a value that throws while it is
 * read (a getter, a proxy): `INVALID_INPUT`
 */
export function buildHttpRequest(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  options: BuildHttpRequestOptions = {},
): BuiltHttpRequest {
  const progress: BuildProgress = {};
  try {
    return composeRequest(tool, input, options, progress);
  } catch (error) {
    if (error instanceof RequestBuildError) throw error;
    const { reading } = progress;
    throw new RequestBuildError(
      reading === undefined
        ? `The request cannot be built: ${reasonOf(error)}`
        : `The value of ${reading.type} parameter '${shown(reading.key)}' (input key '${shown(reading.inputKey)}') cannot be read: ${reasonOf(error)}`,
      reading && { param: reading.key, inputKey: reading.inputKey, location: reading.type },
      'INVALID_INPUT',
    );
  }
}

/** How far a request is built: the entry whose value is being read */
interface BuildProgress {
  reading?: ParameterMapper;
}

function composeRequest(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  options: BuildHttpRequestOptions,
  progress: BuildProgress,
): BuiltHttpRequest {
  if (tool === null || typeof tool !== 'object' || tool.metadata === null || typeof tool.metadata !== 'object') {
    throw new RequestBuildError('Tool must be an object with a metadata object', {}, 'INVALID_TOOL');
  }
  const method = resolveWireMethod(tool.metadata.method);
  const base = readBaseUrl(tool, options.baseUrl);

  if (typeof tool.metadata.path !== 'string') {
    throw new RequestBuildError(
      `Tool path must be a string; received ${describeValue(tool.metadata.path)}`,
      {},
      'INVALID_TOOL',
    );
  }
  const template = readPathKey(tool.metadata.path);
  const { wholeQuery: wholeQueryEntry, reserved, credentialNames } = checkMapper(tool.mapper);
  if (input !== undefined && input !== null && typeof input !== 'object') {
    throw new RequestBuildError(`Tool input must be an object; received ${kindOf(input)}`, {}, 'INVALID_INPUT');
  }
  const values: object | undefined = input ?? undefined;
  const unchosen = unchosenCredentials(tool.mapper, values);
  // Credentials sent as a whole `Cookie` header. The cookies in one are its names, as that of a cookie credential is
  const cookieHeaders: Array<{ key: string; text: string }> = [];
  // One that is not in the input: the host can add it to the request itself, and its cookies are not known here
  let hasUnknownCookies = false;
  for (const mapper of tool.mapper) {
    if (!mapper.security || wireName(mapper) !== 'header:cookie') continue;
    const text = unchosen.has(mapper) ? undefined : readInput(values, mapper.inputKey);
    if (typeof text !== 'string') {
      hasUnknownCookies = true;
      continue;
    }
    cookieHeaders.push({ key: mapper.key, text });
    const names = new Set(text.split(';').map((pair) => pair.split('=', 1)[0].trim().slice(0, MAX_NAME_LENGTH)));
    for (const key of names) {
      credentialNames.add(wireName({ ...mapper, type: 'cookie', key }));
      reserved.cookie.push({ ...mapper, key });
    }
  }
  const credentialCookies = hasUnknownCookies
    ? undefined
    : new Set(reserved.cookie.filter(({ security }) => security).map(({ key }) => key.toLowerCase()));
  const tables: Partial<Record<keyof ReservedNames, NameTable>> = {};
  const namesIn = (location: keyof ReservedNames) => (): NameTable =>
    (tables[location] ??= nameTable(reserved[location]));

  const allowPathSlashes = options.allowPathSlashes === true;
  const repeated = new RepeatedText();
  // What the schemas of the inputs say about an object, each once
  const objectRefusals = new Map<object, boolean>();
  // The text each path parameter with a value puts in the path and in the query behind it
  const pathValues = new Map<string, PathValue>();
  // The query the document wrote behind the path, sent as it stands there
  const writtenPairs = splitKey(template.query, '&');
  const fixed: FixedNames = { path: noNames(), base: noNames() };
  for (const pair of writtenPairs) {
    // An expression in a name is a part the input chooses
    const name = nameOfPair(fillExpressions(nameTextOf(pair), () => '{}'));
    if (name !== undefined) takeName(fixed.path, name, true);
  }
  for (const [name] of readPairs(queryOf(base))) takeName(fixed.base, name.toLowerCase(), true);
  const queryPairs: FormPair[] = [];
  // Set when the whole-query parameter's media type is form-urlencoded (its
  // pairs are in queryPairs) or any other (its percent-encoded text)
  let formWholeQuery = false;
  let wholeQueryText: string | undefined;
  const headers = createRecord<string>();
  // Every value of each cookie name, in the order sent (style: cookie arrays
  // repeat a name); a later entry for the same name replaces earlier values
  const cookieValues = createRecord<string[]>();
  // Cookie names chosen by an input so far, and by which entry
  const inputCookieNames = new Map<string, ParameterMapper>();
  let rawBody: unknown;
  let bodyObject: Record<string, unknown> | undefined;
  let contentType: string | undefined;
  let hasBody = false;
  let binaryBody = false;
  // The mapper entry of each field of a flattened body, or of the whole body
  const bodyFields = new Map<string, ParameterMapper>();
  let wholeBodyOwner: ParameterMapper | undefined;

  for (const mapper of tool.mapper) {
    // Checked before anything else, so an entry that is skipped for lack of a
    // value is rejected too, and nothing is dropped or sent somewhere else
    if (!MAPPER_LOCATIONS.has(mapper.type)) {
      throw new RequestBuildError(
        `Unknown parameter location ${describeValue(mapper.type)} for '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}')`,
        { param: mapper.key, inputKey: mapper.inputKey, location: mapper.type },
        'INVALID_TOOL',
      );
    }
    if (mapper.security && !SECURITY_LOCATIONS.has(mapper.type)) {
      throw new RequestBuildError(
        `Security parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}') cannot be sent in the ${mapper.type}; credentials go in a header, the query string or a cookie`,
        { param: mapper.key, inputKey: mapper.inputKey, location: mapper.type },
        'INVALID_TOOL',
      );
    }
    // A name a credential of the tool is sent under is the credential's: the generator makes no such parameter, and an
    // entry written by hand is left out the same way. A whole query's name is not sent.
    if (!mapper.security && !mapper.wholeQuery && credentialNames.has(wireName(mapper))) continue;

    progress.reading = mapper;
    const value = readInput(values, mapper.inputKey);

    if (mapper.security) {
      // Security entries apply only when a value was provided, of the alternative chosen; they are never
      // treated as required here (frameworks resolve credentials separately).
      if (value === undefined || value === null || unchosen.has(mapper)) continue;
      assertNameLength(mapper);
      const formatted = formatSecurityValue(mapper, primitiveString(value, mapper.key, mapper.type));
      if (mapper.type === 'header') {
        assertHeaderOfTool(mapper);
        assertHeaderSafe(mapper.key, formatted);
        headers[mapper.key] = formatted;
      } else if (mapper.type === 'query') {
        queryPairs.push([mapper.key, formatted]);
      } else {
        assertCookieName(mapper.key);
        cookieValues[mapper.key] = [formatted];
      }
      continue;
    }

    // `null` leaves a parameter out, but for a required one written as JSON, where it is a value
    const isAbsent =
      value === undefined ||
      (value === null &&
        mapper.type !== 'body' &&
        !(mapper.required && classifyMediaType(mapper.serialization?.contentType) === 'json'));
    if (isAbsent) {
      if (mapper.required) {
        throw new RequestBuildError(
          `Required ${mapper.type} parameter '${shown(mapper.key)}' (input key '${shown(mapper.inputKey)}') is missing`,
          { param: mapper.key, inputKey: mapper.inputKey, location: mapper.type },
          'MISSING_PARAMETER',
        );
      }
      continue;
    }

    assertNameLength(mapper);
    if (mapper.type !== 'body' && parameterMediaType(mapper) === undefined) {
      assertTakesObject(tool, mapper, value, objectRefusals);
    }

    // every location in MAPPER_LOCATIONS has a case: none is dropped here
    switch (mapper.type) {
      case 'path': {
        const mediaType = parameterMediaType(mapper);
        const replacement =
          mediaType === undefined
            ? serializePathValue(mapper, value, allowPathSlashes, repeated)
            : encodePathText(
                serializeContent(mapper.key, value, mediaType, 'path', parameterForm(mapper, repeated)),
                mapper,
                allowPathSlashes,
              );
        // The first entry with a value for a name fills its places
        if (!pathValues.has(mapper.key)) pathValues.set(mapper.key, { mapper, text: replacement, isPlaced: false });
        break;
      }

      case 'query': {
        const mediaType = parameterMediaType(mapper);
        if (mapper.wholeQuery) {
          // checkMapper made sure a whole-query entry has a media type
          const wholeType = mediaType as string;
          if (classifyMediaType(wholeType) === 'form') {
            // The object's properties are the query pairs, exactly as in a
            // form body; the composed string is form-urlencoded below. The
            // input chooses these names, so none may be a reserved one.
            if (!isPlainObject(value)) {
              const [received, code] = refusedValue(value);
              throw new RequestBuildError(
                `Whole-query parameter '${shown(mapper.key)}' is sent as ${FORM_URLENCODED}, which needs an object; received ${received}`,
                { param: mapper.key, inputKey: mapper.inputKey, location: 'query', contentType: wholeType },
                code,
              );
            }
            const claim = nameClaimer(mapper, namesIn('query'), { fixed });
            for (const pair of formPairs(value, 'query', parameterForm(mapper, repeated, claim))) queryPairs.push(pair);
            formWholeQuery = true;
          } else {
            // The serialized value IS the query string, percent-encoded
            const text = serializeContent(mapper.key, value, wholeType, 'query', { repeated });
            wholeQueryText = percentEncode(text, mapper.key, 'query');
          }
        } else if (mediaType !== undefined) {
          const text = serializeContent(mapper.key, value, mediaType, 'query', parameterForm(mapper, repeated));
          queryPairs.push([mapper.key, text]);
        } else {
          const claim = nameClaimer(mapper, namesIn('query'), { fixed });
          for (const [k, v, joined] of serializeQueryPairs(mapper, value, claim, repeated)) {
            queryPairs.push([k, v, mapper.allowReserved, joined]);
          }
        }
        break;
      }

      case 'header': {
        // A `content` header is its media type's text, sent unchanged (no
        // percent-encoding); JSON text there is ASCII and never holds a raw
        // CR, LF or NUL
        const mediaType = parameterMediaType(mapper);
        const headerValue =
          mediaType === undefined
            ? serializeHeaderValue(mapper, value, repeated)
            : serializeContent(mapper.key, value, mediaType, 'header', parameterForm(mapper, repeated));
        assertHeaderOfTool(mapper);
        assertHeaderSafe(mapper.key, headerValue);
        headers[mapper.key] = headerValue;
        break;
      }

      case 'cookie': {
        const mediaType = parameterMediaType(mapper);
        if (mediaType !== undefined) {
          // A `content` cookie is its media type's text, sent unchanged: it
          // must already be a valid cookie value (RFC 6265, comma included).
          // The text of a form is percent-encoded as a whole, as in the query:
          // a server that decodes its cookies gets the form back
          assertCookieName(mapper.key);
          const text = serializeContent(mapper.key, value, mediaType, 'cookie', parameterForm(mapper, repeated));
          const isForm = classifyMediaType(mediaType) === 'form';
          const cookieValue = isForm ? percentEncode(text, mapper.key, 'cookie') : text;
          assertCookieValue(mapper.key, cookieValue, true);
          cookieValues[mapper.key] = [cookieValue];
        } else if (mapper.style === 'cookie') {
          // Every name sent is checked: the parameter's own name, or each
          // property name of an exploded object (the parameter's is unused),
          // which the input chooses, so none may be a reserved one
          const claim = nameClaimer(mapper, namesIn('cookie'), { claimed: inputCookieNames });
          for (const [name, cookieValueList] of serializeCookieStyle(mapper, value, claim, repeated)) {
            assertCookieName(name);
            for (const cookieValue of cookieValueList) assertCookieValue(name, cookieValue, true);
            cookieValues[name] = cookieValueList;
          }
        } else {
          assertCookieName(mapper.key);
          cookieValues[mapper.key] = [formCookieValue(mapper.key, value, credentialCookies, repeated)];
        }
        break;
      }

      case 'body': {
        const declared = bodyMediaType(mapper);
        // The text of a JSON body would leave such a property out without a word; a form refuses it itself
        const hasNoText = typeof value === 'function' || typeof value === 'symbol';
        if (hasNoText && !mapper.wholeBody && !isFormType(declared)) {
          jsonText(value, mapper.key, 'body', { inputKey: mapper.inputKey });
        }
        hasBody = true;
        contentType = contentType ?? declared;
        // `binary` on a flattened param marks a FILE PART inside a multipart
        // form; only a whole-body binary mapper makes the entire payload raw
        if (mapper.serialization?.binary && mapper.wholeBody) binaryBody = true;
        if (mapper.wholeBody) {
          rawBody = value;
          wholeBodyOwner = mapper;
        } else {
          bodyFields.set(mapper.key, mapper);
          if (bodyObject === undefined) bodyObject = {};
          setOwnProperty(bodyObject, mapper.key, value);
        }
        break;
      }
    }
  }

  progress.reading = undefined;

  // A required body is sent though the input gave none of its properties: empty
  const requiredBody = hasBody
    ? undefined
    : tool.mapper.find((mapper) => mapper.type === 'body' && mapper.serialization?.requiredBody === true);
  if (requiredBody) {
    hasBody = true;
    contentType = bodyMediaType(requiredBody);
    bodyObject = {};
  }

  const place = (name: string): string | undefined => {
    const value = pathValues.get(name);
    if (value === undefined) return undefined;
    if (value.isPlaced) repeated.take(value.text.length, 1, value.mapper.key, 'path');
    value.isPlaced = true;
    return value.text;
  };
  const path = fillExpressions(template.path, place);
  const outline = fillExpressions(template.path, (name) => {
    // Only style matrix writes a `;`: that of a value is encoded
    const text = pathValues.get(name)?.text;
    return text?.startsWith(';') ? '};' : text === undefined ? undefined : '*';
  });

  // A parameter or a credential with a value takes the place of the pair of its name in the fixed query
  const sentNames = new Set<string | undefined>(queryPairs.map(([name]) => name));
  const fixedPairs = writtenPairs
    .map((written) => {
      const pair = fillExpressions(written, (expression) => {
        const text = place(expression);
        return text === undefined ? undefined : inQuery(text);
      });
      const name = nameOfPair(pair);
      if (name !== undefined && name.length > MAX_NAME_LENGTH) {
        throw new RequestBuildError(
          `The query in the path of this tool has a name of ${name.length} characters; a name has at most ${MAX_NAME_LENGTH}`,
          { location: 'path' },
          'UNSUPPORTED_VALUE',
        );
      }
      // `/f?{field}=x`: the input chooses this name, as it does those of an object, so it cannot be a reserved one either
      const chosenBy = expressionsOf(nameTextOf(written)).find((expression) => pathValues.has(expression));
      if (name !== undefined && chosenBy !== undefined) {
        nameClaimer(pathValues.get(chosenBy)!.mapper, namesIn('query'), { fixed })(name);
      }
      return { written, pair, isReplaced: chosenBy === undefined && sentNames.has(name) };
    })
    .filter(({ isReplaced }) => !isReplaced);
  const fixedQuery = fixedPairs.map(({ pair }) => pair).join('&');

  if (path.includes('{') || fixedQuery.includes('{')) {
    // As the document writes them, for they hold the values of the other parameters
    const unfilled = [
      ...(path.includes('{') ? [template.path] : []),
      ...(fixedQuery.includes('{') ? [fixedPairs.map(({ written }) => written).join('&')] : []),
    ].join('?');
    const names = expressionsOf(unfilled);
    const missing = names.filter((name) => !pathValues.has(name));
    const list = missing.length === names.length ? '' : `: ${shown(missing.map((name) => `'{${name}}'`).join(', '))}`;
    throw new RequestBuildError(
      `Unresolved path parameters remain in '${shown(unfilled)}'${list}`,
      { path: printable(shown(unfilled)) },
      'UNRESOLVED_PATH_PARAMETER',
    );
  }
  assertPathNamesTemplateResource(template.path, outline, path, pathValues);

  if (bodyObject !== undefined) rawBody = bodyObject;
  // A form body's fields: each one's mapper entry (a flattened body) or the
  // whole body's. A name a field's input chooses may not be another field's.
  const fieldClaimers = new Map<ParameterMapper, (name: string) => void>();
  const bodyForm: FormContext = {
    repeated,
    ownerFor: (field) => (bodyObject !== undefined ? bodyFields.get(field)! : wholeBodyOwner!),
    claim: (field, name) => {
      // the field's own name, or a whole body (no other field to collide with)
      if (name === field || bodyObject === undefined) return;
      const owner = bodyFields.get(field)!;
      let claim = fieldClaimers.get(owner);
      if (claim === undefined) {
        assertTakesObject(tool, owner, bodyObject[field], objectRefusals);
        fieldClaimers.set(owner, (claim = nameClaimer(owner, namesIn('body'))));
      }
      claim(name);
    },
  };

  const query = createRecord<string[]>();
  for (const [k, v] of readPairs(fixedQuery)) (query[k] ??= []).push(v);
  let queryString: string;
  if (wholeQueryText !== undefined) {
    // Only a security credential can be in queryPairs here (checkMapper
    // rejects any other query entry next to a whole-query one)
    if (queryPairs.length > 0) {
      throw new RequestBuildError(
        `Security parameter '${shown(queryPairs[0][0])}' cannot be added to the query string: whole-query parameter '${shown(wholeQueryEntry!.key)}' is serialized as ${shown(wholeQueryEntry!.serialization!.contentType!)}, which has no name=value pairs to add a credential to; send the credential in a header or a cookie instead`,
        { param: queryPairs[0][0], location: 'query', wholeQuery: wholeQueryEntry!.key },
        'WHOLE_QUERY_CONFLICT',
      );
    }
    if (fixedQuery !== '') {
      throw new RequestBuildError(
        `The query in the path of this tool cannot be combined with whole-query parameter '${shown(wholeQueryEntry!.key)}', which is serialized as ${shown(wholeQueryEntry!.serialization!.contentType!)}, one value without name=value pairs`,
        { location: 'query', wholeQuery: wholeQueryEntry!.key },
        'WHOLE_QUERY_CONFLICT',
      );
    }
    queryString = wholeQueryText;
  } else {
    for (const [k, v] of queryPairs) {
      (query[k] ??= []).push(v);
    }
    queryString = formWholeQuery
      ? // A form-urlencoded whole query: every pair (credentials included)
        // encoded per the media type, as in a form body (space as `+`)
        formEncode(queryPairs, 'query', true)
      : // Names and values encoded here. A name is encoded in full, whatever
        // `allowReserved` says, which is about values: the brackets of a
        // deepObject name or of a name such as `ids[]` "MUST be
        // percent-encoded to comply with RFC3986" (OpenAPI 3.0.4 and 3.1.1
        // Appendix E.5, 3.2.0 E.6)
        queryPairs
          .map(([k, v, allowReserved, joined]) => {
            const text = queryText(v, joined, (part) => percentEncode(part, k, 'query', allowReserved));
            return `${percentEncode(k, k, 'query')}=${text}`;
          })
          .join('&');
    queryString = [fixedQuery, queryString].filter((part) => part !== '').join('&');
  }

  const pathAndQuery = `${path}${queryString ? `?${queryString}` : ''}`;
  assertBaseNamesAreKept(fixed, pathAndQuery, queryPairs);

  // Fold cookies into a single Cookie header — values verbatim, so the
  // header always matches the `cookies` record
  const cookieNames = Object.keys(cookieValues);
  const cookies = createRecord<string>();
  if (cookieNames.length > 0 || cookieHeaders.length > 1) {
    const cookiePairs: string[] = [];
    for (const name of cookieNames) {
      for (const cookieValue of cookieValues[name]) {
        assertCookieValue(name, cookieValue);
        cookiePairs.push(`${name}=${cookieValue}`);
      }
      cookies[name] = cookieValues[name][0];
    }
    // A header parameter of that name, which is no credential, stays where it is
    for (const { key } of cookieHeaders) delete headers[key];
    headers['Cookie'] = [...cookieHeaders.map(({ text }) => text), ...cookiePairs].join('; ');
  }

  // Serialize the body per content type. Resolve any existing content-type
  // header case-insensitively first — a spec-declared `Content-Type` header
  // parameter must not end up duplicated alongside a lowercase variant.
  const contentTypeKey = Object.keys(headers).find((h) => h.toLowerCase() === 'content-type') ?? 'content-type';
  const hasExplicitContentType = contentTypeKey in headers;
  let body: unknown;
  if (hasBody && rawBody !== undefined) {
    // A key of the document's `content` map: it is sent as a header value
    assertHeaderSafe(contentTypeKey, contentType!);
    progress.reading = wholeBodyOwner;
    const written = writeBody(rawBody, contentType!, bodyForm, binaryBody);
    body = written.body;
    contentType = written.mediaType;
    if (written.contentType === undefined) {
      // Do NOT set content-type: the HTTP client must add the boundary. A
      // spec-mapped Content-Type header would ship WITHOUT a boundary and
      // break the multipart body, so it is removed too.
      if (hasExplicitContentType) delete headers[contentTypeKey];
    } else if (!written.isRaw || !hasExplicitContentType) {
      headers[contentTypeKey] = written.contentType;
    }
  }

  return {
    url: `${base}${pathAndQuery}`,
    method,
    headers: toPlainRecord(headers),
    query: toPlainRecord(query),
    ...(wholeQueryText !== undefined && { queryString: wholeQueryText }),
    cookies: toPlainRecord(cookies),
    contentType,
    body,
    rawBody,
  };
}
