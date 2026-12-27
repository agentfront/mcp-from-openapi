/**
 * The URIs of an OpenAPI document, and the decisions that depend on them
 * (OpenAPI 3.2.1 "Establishing the Base URI", RFC 3986 section 5.1).
 *
 * A document has two kinds of URI, kept apart on purpose:
 *
 * - **Identity**: the URIs that name the document, so a `$ref` to them is a
 *   reference to the document itself and stays local instead of being
 *   fetched (`findSelfReferences`), and a Security Requirement key that is
 *   such a URI names one of its schemes (`resolveSecuritySchemeUri`). These
 *   are its retrieval URI and, from OpenAPI 3.2, its `$self` (resolved
 *   against the retrieval URI), as the specification describes.
 * - **Retrieval base**: what a relative reference to another document is
 *   resolved against before it is read. This is the retrieval URI (the final
 *   URL of `fromURL`, the file of `fromFile`, or `LoadOptions.documentUri`)
 *   whenever one is known, so a file reads the files next to it and a mirror
 *   serves its own copies. Only a document with no retrieval URI at all
 *   (`fromJSON`/`fromYAML` without `documentUri`) and an absolute `$self`
 *   resolves relative references against `$self`. The specification takes
 *   `$self` as the base for both; where to retrieve a document from is left
 *   to implementations, and this one never lets a document's own claim move
 *   its reads to another location. With neither, references resolve as they
 *   always did (relative ones against the working directory).
 *
 * A document is untrusted: it controls `$self` and every `$ref`. Nothing here
 * fetches anything or decides what may be fetched; a resolved URL passes the
 * same protocol, host and address gates as an absolute `$ref` written in the
 * document. No URI here carries user information, so no credential of the
 * spec URL travels with a reference resolved against it. Every URI used is
 * at most `MAX_BASE_URI_LENGTH` characters: each reference is resolved
 * against it, so a longer one would multiply into every resolution.
 *
 * @module
 */

import { LoadError } from './errors';
import { DIAGNOSTIC_CODES, isReferenceObject } from './types';
import {
  describeValue,
  featureNewerThanDeclared,
  getSpecProfile,
  isSpecObject,
  ownProperty,
  type SpecDiagnostic,
  type SpecVersionInfo,
} from 'openapi-spec';

/** URI schemes a document URI may have: the ones a document can be retrieved from. */
const BASE_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'file:']);

/**
 * The longest URI used as a document's URI (`$self`, a retrieval URI,
 * `documentUri`). Every reference is resolved against it, so the work grows
 * with its length; real document URIs are far shorter.
 */
export const MAX_BASE_URI_LENGTH = 2048;

/** JSON Pointer of the `$self` field. */
const SELF_POINTER = '/$self';

/** Base used only to check that a relative reference parses; never resolved against for real. */
const PARSE_CHECK_BASE = 'https://base.invalid/';

/**
 * Every character a URI reference may hold (RFC 3986 section 2: unreserved,
 * reserved, and `%` followed by two hex digits). Spaces, controls, non-ASCII
 * and `"<>\^`{|}` are not URI characters. Checked before parsing because the
 * WHATWG URL parser silently drops tabs and line breaks and trims spaces.
 */
const URI_REFERENCE_CHARACTERS = /^(?:[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;

/** A URI that starts with a scheme (RFC 3986 section 3.1), so it is not a relative reference. */
const HAS_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** The URIs a document is known by. */
export interface DocumentBase {
  /**
   * What relative references are resolved against to be read: the retrieval
   * URI, or `$self` when there is no retrieval URI and it is absolute.
   * `undefined` when neither is usable; then a relative reference cannot be
   * resolved (see `retrievalTooLong`).
   */
  readonly href?: string;
  /** Where the document was retrieved from (or `documentUri`), when known and usable. */
  readonly retrievalUri?: string;
  /** `$self` resolved against the retrieval URI, when it is used. */
  readonly selfUri?: string;
  /**
   * `uriComparisonKey` of each URI that names this document: the retrieval
   * URI and `$self`. OpenAPI says references should use `$self` when it is
   * present and allows the retrieval URI too, so both count.
   */
  readonly identities: ReadonlySet<string>;
  /**
   * The document has a retrieval URI longer than `MAX_BASE_URI_LENGTH`,
   * which is not used: its relative references to other documents are
   * refused rather than resolved against anything else.
   */
  readonly retrievalTooLong: boolean;
  /** Whether the document was retrieved over the network, also when that URI is too long to be used */
  readonly isRemote: boolean;
}

/** `%7e` becomes `~` (unreserved, RFC 3986 section 6.2.2.2) and `%2f` becomes `%2F` (section 6.2.2.1). */
export function normalizeEscapes(text: string): string {
  return text.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
    const character = String.fromCharCode(parseInt(escape.slice(1), 16));
    return /^[A-Za-z0-9\-._~]$/.test(character) ? character : escape.toUpperCase();
  });
}

/**
 * A key under which two URIs are equal exactly when they name the same
 * document, or `undefined` for a URI that cannot be a document's URI (any
 * scheme other than http, https and file).
 *
 * The WHATWG URL parser, which produced `url`, has already lowercased the
 * scheme and host, converted an internationalized host to its ASCII form,
 * removed a port that is the scheme's default, removed `.` and `..` segments
 * (also written `%2e`), and made an empty http(s) path `/`. On top of that,
 * this key upper-cases the hex digits of percent-encodings and decodes the
 * ones that encode an unreserved character, in the path and the query. The
 * fragment is dropped.
 *
 * Kept apart: a different path, a different query (an empty query `?` is not
 * the same as none, and the order of its parameters matters), and user
 * information (any URI that has some never equals one that has none).
 */
export function uriComparisonKey(url: URL): string | undefined {
  if (!BASE_PROTOCOLS.has(url.protocol)) return undefined;
  const href = url.href;
  const hash = href.indexOf('#');
  const withoutFragment = hash === -1 ? href : href.slice(0, hash);
  const question = withoutFragment.indexOf('?');
  const query = question === -1 ? '' : `?${normalizeEscapes(withoutFragment.slice(question + 1))}`;
  const userInfo = url.username !== '' || url.password !== '' ? `${url.username}:${url.password}@` : '';
  return `${url.protocol}//${userInfo}${url.host}${normalizeEscapes(url.pathname)}${query}`;
}

/** `new URL(reference, base)`, or `undefined` when it does not parse or names a host that cannot exist. */
function parseUri(reference: string, base?: string): URL | undefined {
  if (namesLongHost(reference)) return undefined;
  try {
    return new URL(reference, base);
  } catch {
    return undefined;
  }
}

/** Whether `url` names the document `base` describes (see `uriComparisonKey`). */
export function isSameDocument(url: URL, base: DocumentBase): boolean {
  const key = uriComparisonKey(url);
  return key !== undefined && base.identities.has(key);
}

/**
 * The schemes a URL parser (WHATWG) reads an authority for even without
 * `//`: `https:user:pw@host` is a URL with a user and a password.
 */
const SPECIAL_SCHEMES: ReadonlySet<string> = new Set(['http', 'https', 'ws', 'wss', 'ftp', 'file']);

/**
 * The start of a URI-like text: leading C0 controls and spaces (a URL parser
 * strips them), a scheme, and the slashes or backslashes after it.
 */
const URI_START = /^([\u0000-\u0020]*)(?:([A-Za-z][A-Za-z0-9+.-]*):)?([\\/]*)/;

/** The most characters of a host name (RFC 1035) */
export const MAX_HOST_NAME = 253;

/** Whether `text`, a URI-like text, names a host of more characters, as it is written, than a name can have. */
export function namesLongHost(text: string): boolean {
  if (text.length <= MAX_HOST_NAME) return false;
  const flat = text.replace(/[\t\n\r]/g, '');
  const [, , scheme, slashes] = URI_START.exec(flat) as RegExpExecArray;
  // `file:///srv/a.yaml` has no host
  if (scheme?.toLowerCase() === 'file' && slashes.length !== 2) return false;
  const authority = flat.slice(...authorityOf(flat));
  const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '');
  return host.length > MAX_HOST_NAME;
}

/**
 * Where a URL parser reads the authority in `flat`, a URI-like text without tabs and line breaks: after a special
 * scheme, after another scheme followed by `//`, or after two leading slashes. It is empty in any other text.
 */
function authorityOf(flat: string): [start: number, end: number] {
  const [{ length: start }, , scheme, slashes] = URI_START.exec(flat) as RegExpExecArray;
  const special = scheme !== undefined && SPECIAL_SCHEMES.has(scheme.toLowerCase());
  // Without a scheme, any two slashes or backslashes start an authority, as against a special base
  if (!special && (scheme === undefined ? slashes.length < 2 : !slashes.startsWith('//'))) return [start, start];
  // A special URL's authority also ends at a backslash; another's does not
  const length = flat.slice(start).search(special ? /[/\\?#]/ : /[/?#]/);
  return [start, length === -1 ? flat.length : start + length];
}

/**
 * A path segment that starts with a special scheme and holds an `@` before
 * the next `/`, `\`, `?` or `#`: a URL with user information that ended up
 * inside a path, such as the local path a reference written
 * `https:user:pw@host/x` (no `//`) resolves to.
 */
const SEGMENT_WITH_USER_INFO = /(^|[\\/])((?:https?|wss?|ftp|file):[\\/]*)[^\\/?#]*@/gi;

/**
 * `text` with any user information replaced by `***`, for a message: user
 * information may be a real credential. The rule is what a URL parser reads
 * as user information, conservatively:
 *
 * - tabs and line breaks are removed first, and leading C0 controls and
 *   spaces skipped, as a URL parser does (`https:/\t/u:p@h` is
 *   `https://u:p@h`);
 * - the authority starts after a special scheme (`http`, `https`, `ws`,
 *   `wss`, `ftp`, `file`, any case) and any slashes or backslashes, after
 *   another scheme followed by `//`, or after two leading slashes or
 *   backslashes in any mix (`//`, `\\`, `/\`); everything in
 *   it up to its last `@` goes;
 * - anywhere in the text, a path segment starting with a special scheme and
 *   holding an `@` before the next `/`, `\`, `?` or `#` is redacted the same
 *   way (`/srv/https:u:p@host/x`).
 *
 * Text a parser does not read as user information comes back exactly as
 * given: a relative path (`pet@v2.yaml`, `@scope/x.yaml`), a file name with a
 * scheme-like prefix that is not special (`a:b@c.yaml`), or an opaque URI
 * (`mailto:a@b`).
 */
export function redactUserInfo(text: string): string {
  const { redacted, flat } = scanUserInfo(text);
  return redacted === flat ? text : redacted;
}

/**
 * `url` with its query shown as `?...`: a spec URL can carry a token there,
 * and a relative reference never inherits it. The fragment is kept.
 */
export function withoutQuery(url: string): string {
  return url.replace(/\?[^#]*/s, '?...');
}

/** A URL that names a port behind its host, also an empty one. */
const NAMES_A_PORT = /^[\u0000-\u0020]*[a-z][a-z0-9+.-]*:[\\/]*[^\\/?#]*:\d*(?:[\\/?#]|$)/i;

/**
 * A URL the host gave (the one to load, a redirect of it, `documentUri`) as
 * an error shows it: `?...` for its query, and `***` for a user name and a
 * password. Those are what `redactUserInfo` finds, and all before the last
 * `@` where a parser does not find them:
 *
 * - in a text that is no URL (`https://user:pa/ss@host/x`), or one without
 *   a host (`user:password@host/x`, whose scheme is left out);
 * - in the path behind a port: `https://user:12/ss@host/x` is a URL of the
 *   host `user`. So `http://localhost:4873/pkg@2/x.json` is shown without
 *   its host. Without a port an `@` in a path stays: it is a part of many
 *   URLs (`https://cdn.example.com/npm/pkg@2/x.json`).
 */
export function shownUrl(url: string): string {
  const text = String(url);
  const parsed = parseUri(text);
  const isFile = parsed?.protocol === 'file:';
  const isRead = isFile || (parsed !== undefined && parsed.host !== '');
  const shown = isRead ? withoutQuery(redactUserInfo(text)) : redactUserInfo(text);
  if (isFile || (isRead && !NAMES_A_PORT.test(text.replace(/[\t\n\r]/g, '')))) return shown;
  const at = shown.lastIndexOf('@');
  if (at === -1) return withoutQuery(shown);
  const [start] = /^(?:(?:https?|wss?|ftp|file):)?[\\/]*/i.exec(shown) as RegExpExecArray;
  return withoutQuery(`${start}***${shown.slice(at)}`);
}

/**
 * The user information `redactUserInfo` removes from `text`, each stretch as
 * it appears once tabs and line breaks are removed, and as a URL path writes
 * it (`a b` is `a%20b`). A reference resolved into a path no longer has it
 * where `redactUserInfo` looks (`https:u:p@h/x` read as a local file becomes
 * `/srv/u:p@h/x`), so a message about the resolved path removes these
 * stretches from it too.
 */
export function userInfoOf(text: string): string[] {
  const parts = scanUserInfo(text).parts;
  return [...new Set([...parts, ...parts.map(asUrlPath)])].filter((part) => part !== '');
}

/** `text` as a URL path writes it: `a b` is `a%20b`, `/a b/` is `/a%20b/`. */
export function asUrlPath(text: string): string {
  return new URL(`http://h/${text}`).pathname.slice(1);
}

/** `text` without tabs and line breaks, the same with its user information redacted, and what was removed. */
function scanUserInfo(text: string): { flat: string; redacted: string; parts: string[] } {
  const flat = text.replace(/[\t\n\r]/g, '');
  const parts: string[] = [];
  const [start, end] = authorityOf(flat);
  const at = flat.slice(start, end).lastIndexOf('@');
  let redacted = flat;
  if (at !== -1) {
    parts.push(flat.slice(start, start + at));
    redacted = `${flat.slice(0, start)}***${flat.slice(start + at)}`;
  }
  redacted = redacted.replace(SEGMENT_WITH_USER_INFO, (match: string, before: string, prefix: string) => {
    parts.push(match.slice(before.length + prefix.length, -1));
    return `${before}${prefix}***@`;
  });
  return { flat, redacted, parts: parts.filter((part) => part !== '' && part !== '***') };
}

/**
 * Checks `LoadOptions.documentUri` and returns it as a parsed URL's `href`.
 * Throws a `LoadError` unless it is an absolute http, https or file URI of
 * at most `MAX_BASE_URI_LENGTH` characters, made of URI characters, without
 * user information (a credential would travel with every reference resolved
 * against it; it is never quoted back), without a fragment (a base URI has
 * none), and, for a file URI, without a host (a network share).
 */
export function parseDocumentUri(value: unknown): string {
  const problem = (what: string): LoadError => {
    const shown = typeof value === 'string' ? shownUrl(value) : value;
    return new LoadError(`LoadOptions.documentUri ${what}, found ${describeValue(shown, 256)}`, {
      documentUri: typeof shown === 'string' ? describeValue(shown, 256) : shown,
    });
  };
  if (typeof value !== 'string') throw problem('must be a string');
  if (value.length > MAX_BASE_URI_LENGTH) throw problem(`must be at most ${MAX_BASE_URI_LENGTH} characters`);
  if (!URI_REFERENCE_CHARACTERS.test(value)) throw problem('must be a URI (RFC 3986 characters only)');
  const url = HAS_SCHEME.test(value) ? parseUri(value) : undefined;
  if (url === undefined) throw problem('must be an absolute URI, such as https://example.com/openapi.yaml');
  if (!BASE_PROTOCOLS.has(url.protocol)) throw problem('must be an http, https or file URI');
  if (url.username !== '' || url.password !== '') throw problem('must not contain user information');
  if (value.includes('#')) throw problem('must not contain a fragment');
  if (url.protocol === 'file:' && url.host !== '') throw problem('must not name a host in a file URI');
  if (url.href.length > MAX_BASE_URI_LENGTH) throw problem(`must be at most ${MAX_BASE_URI_LENGTH} characters once normalized`);
  return url.href;
}

/**
 * The retrieval URI of a document fetched from `url` (the final URL, after
 * redirects): the URL without its user information and fragment.
 */
export function retrievalUriOf(url: string): string {
  const parsed = new URL(url);
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  return parsed.href;
}

/** What `readSelfField` found. */
export type SelfField =
  /** The document has no `$self`. */
  | { kind: 'absent' }
  /**
   * The declared version does not define `$self` (3.0, 3.1), so it is
   * ignored: `diagnostic` is `FEATURE_NEWER_THAN_DECLARED_VERSION`. Absent
   * for a version that cannot be processed, which is read with the rules of
   * no version.
   */
  | { kind: 'not-read'; diagnostic?: SpecDiagnostic }
  /** `$self` breaks the specification (`INVALID_SELF`): it is ignored, and the validator rejects it. */
  | { kind: 'invalid'; diagnostic: SpecDiagnostic }
  /** `$self` is a URI reference without a fragment, as the specification requires. */
  | { kind: 'reference'; value: string };

/**
 * A warning about `$self` at `/$self`, ending with what happens to it. A
 * message that quotes `$self` quotes it through `redactUserInfo`: a malformed
 * value can still hold a credential.
 */
function selfDiagnostic(code: string, problem: string): SpecDiagnostic {
  return {
    severity: 'warning',
    code,
    message: `\`$self\` ${problem}; it is ignored, and references resolve as if it were absent`,
    path: SELF_POINTER,
  };
}

/**
 * Reads the OpenAPI Object's `$self` with the specification's rules: a
 * string in the form of a URI reference (RFC 3986 section 4.1), without a
 * fragment (the official 3.2 schema: `pattern: ^[^#]*$`). Read only when the
 * declared version is OpenAPI 3.2 or later. Shared by the validator (which
 * rejects an `invalid` one) and the generator.
 */
export function readSelfField(document: unknown, version: SpecVersionInfo): SelfField {
  const value = ownProperty(document, '$self');
  if (value === undefined) return { kind: 'absent' };
  const processable = version.status === 'supported' || version.status === 'newer-minor';
  if (!(processable && getSpecProfile(version.family)?.self)) {
    const newer = featureNewerThanDeclared('self', version, SELF_POINTER);
    return newer === undefined
      ? { kind: 'not-read' }
      : {
          kind: 'not-read',
          diagnostic: {
            ...newer,
            message: `${newer.message}; it is ignored, and references resolve as if it were absent`,
          },
        };
  }
  if (typeof value !== 'string') {
    return {
      kind: 'invalid',
      diagnostic: selfDiagnostic(
        DIAGNOSTIC_CODES.INVALID_SELF,
        `must be a string holding a URI reference, found ${describeValue(value)}`,
      ),
    };
  }
  if (!URI_REFERENCE_CHARACTERS.test(value) || parseUri(value, PARSE_CHECK_BASE) === undefined) {
    return {
      kind: 'invalid',
      diagnostic: selfDiagnostic(
        DIAGNOSTIC_CODES.INVALID_SELF,
        `must be a URI reference (RFC 3986), found ${describeValue(redactUserInfo(value))}`,
      ),
    };
  }
  if (value.includes('#')) {
    return {
      kind: 'invalid',
      diagnostic: selfDiagnostic(
        DIAGNOSTIC_CODES.INVALID_SELF,
        `must not contain a fragment, found ${describeValue(redactUserInfo(value))}`,
      ),
    };
  }
  return { kind: 'reference', value };
}

/** What `resolveDocumentBase` found. */
export interface DocumentBaseResult {
  /** The document's URIs; `undefined` when it has none (no retrieval URI and no usable `$self`). */
  base?: DocumentBase;
  /** Why `$self` or the retrieval URI is not used, when one is present and not used. */
  diagnostics: SpecDiagnostic[];
}

/**
 * The URIs of a document whose retrieval URI is `retrievalUri` (absolute,
 * without fragment or user information; `undefined` when unknown).
 *
 * A retrieval URI longer than `MAX_BASE_URI_LENGTH` is not used
 * (`BASE_URI_TOO_LONG`): a reference to it is not recognised as local, and
 * the document's relative references are refused when read, never resolved
 * against the working directory instead.
 *
 * `$self` (OpenAPI 3.2 or later) is resolved against the retrieval URI and
 * names the document; it is the retrieval base only without a retrieval URI.
 * It is ignored with a diagnostic when:
 *
 * - `INVALID_SELF`: not a URI reference, or it has a fragment (see
 *   `readSelfField`);
 * - `UNRESOLVABLE_SELF`: a relative reference, and no usable retrieval URI to
 *   resolve it against;
 * - `REFUSED_SELF`: it, or the URI it resolves to, is longer than
 *   `MAX_BASE_URI_LENGTH`; it has user information (`https://user:pass@host/`:
 *   a credential must never ride on references); its scheme is not http,
 *   https or file; it is a file URI naming a host; or it is a file URI in a
 *   document retrieved over the network.
 *
 * `$self` never affects `servers` (OpenAPI resolves a relative server URL
 * against the retrieval URI), and it is not a trust origin: every URI
 * resolved against it is fetched, if at all, through the same gates as an
 * absolute reference.
 */
export function resolveDocumentBase(
  document: unknown,
  version: SpecVersionInfo,
  retrievalUri: string | undefined,
): DocumentBaseResult {
  const diagnostics: SpecDiagnostic[] = [];
  const retrievalTooLong = retrievalUri !== undefined && retrievalUri.length > MAX_BASE_URI_LENGTH;
  if (retrievalTooLong) {
    diagnostics.push({
      severity: 'warning',
      code: DIAGNOSTIC_CODES.BASE_URI_TOO_LONG,
      message:
        `The URI the document was retrieved from is longer than ${MAX_BASE_URI_LENGTH} characters, so it is not ` +
        'used: a reference to the document by that URI is not recognised as local, and a relative reference to ' +
        'another document cannot be resolved',
    });
  }
  const retrieval = retrievalUri === undefined || retrievalTooLong ? undefined : new URL(retrievalUri);
  const isRemote = retrievalUri !== undefined && !retrievalUri.startsWith('file:');
  let self: URL | undefined;
  const field = readSelfField(document, version);
  if (field.kind === 'not-read' || field.kind === 'invalid') {
    if (field.diagnostic !== undefined) diagnostics.push(field.diagnostic);
  } else if (field.kind === 'reference') {
    self = usableSelf(field.value, retrieval, { retrievalTooLong, isRemote }, diagnostics);
  }

  if (retrieval === undefined && self === undefined && !retrievalTooLong) return { diagnostics };
  const identities = new Set<string>();
  for (const uri of [retrieval, self]) {
    // A retrieval URI and a usable `$self` are always http, https or file
    if (uri !== undefined) identities.add(uriComparisonKey(uri) as string);
  }
  // With a retrieval URI (even an unusable one), `$self` names the document but never moves its reads
  const href = retrievalTooLong ? undefined : (retrieval ?? self)?.href;
  return {
    base: {
      ...(href === undefined ? {} : { href }),
      ...(retrieval === undefined ? {} : { retrievalUri: retrieval.href }),
      ...(self === undefined ? {} : { selfUri: self.href }),
      identities,
      retrievalTooLong,
      isRemote,
    },
    diagnostics,
  };
}

/** `$self` (a URI reference without fragment) resolved, or `undefined` with the reason in `diagnostics`. */
function usableSelf(
  value: string,
  retrieval: URL | undefined,
  { retrievalTooLong, isRemote }: Pick<DocumentBase, 'retrievalTooLong' | 'isRemote'>,
  diagnostics: SpecDiagnostic[],
): URL | undefined {
  const refuse = (problem: string): undefined => {
    diagnostics.push(selfDiagnostic(DIAGNOSTIC_CODES.REFUSED_SELF, problem));
    return undefined;
  };
  if (value.length > MAX_BASE_URI_LENGTH) return refuse(`is longer than ${MAX_BASE_URI_LENGTH} characters`);
  if (retrieval === undefined && !HAS_SCHEME.test(value)) {
    const why = retrievalTooLong
      ? 'the URI the document was retrieved from is too long to be used'
      : 'the document has no retrieval URI to resolve it against (load it with fromURL or fromFile, or pass ' +
        'LoadOptions.documentUri)';
    diagnostics.push(
      selfDiagnostic(
        DIAGNOSTIC_CODES.UNRESOLVABLE_SELF,
        `is a relative reference (${describeValue(redactUserInfo(value))}), but ${why}`,
      ),
    );
    return undefined;
  }
  const resolved = parseUri(value, retrieval?.href);
  // `readSelfField` parsed it against an https base; a file base is stricter (no port)
  if (resolved === undefined) return refuse(`cannot be resolved against the retrieval URI`);
  // The value is not quoted: user information may be a real credential
  if (resolved.username !== '' || resolved.password !== '') {
    return refuse('contains user information (a credential before the host)');
  }
  if (!BASE_PROTOCOLS.has(resolved.protocol)) {
    return refuse(
      `uses the ${describeValue(resolved.protocol.slice(0, -1))} scheme; only http, https and file URIs can name a document`,
    );
  }
  if (resolved.protocol === 'file:') {
    if (isRemote) {
      const over = retrieval?.protocol.slice(0, -1) ?? 'the network';
      return refuse(
        `is a file URI, but the document was retrieved over ${over}: a document read ` +
          'from the network cannot name itself with a local file',
      );
    }
    if (resolved.host !== '') return refuse('is a file URI that names a host');
  }
  if (resolved.href.length > MAX_BASE_URI_LENGTH) {
    return refuse(`resolves to a URI longer than ${MAX_BASE_URI_LENGTH} characters`);
  }
  return resolved;
}

/**
 * What a fragment holds as a JSON Pointer (RFC 6901 section 6: the fragment
 * is the pointer percent-encoded): the reference tokens, `[]` for the whole
 * document, or `undefined` when it is not a pointer (a plain name, such as an
 * `$anchor`).
 *
 * Percent-decoding is lenient: a `%` that does not start a valid escape stays
 * as it is.
 */
export function fragmentPointerTokens(fragment: string): string[] | undefined {
  let pointer: string;
  try {
    pointer = decodeURIComponent(fragment);
  } catch {
    try {
      pointer = decodeURIComponent(fragment.replace(/%(?![\dA-F]{2})/gi, '%25'));
    } catch {
      pointer = fragment;
    }
  }
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) return undefined;
  return pointer
    .split('/')
    .slice(1)
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** A `$ref` that names its own document, found by `findSelfReferences`. */
export interface SelfReference {
  /** The object holding the `$ref` */
  readonly node: Record<string, unknown>;
  /** The `$ref` as written */
  readonly ref: string;
  /** The URL it resolves to, fragment included */
  readonly resolved: string;
  /** Its fragment as the URL parser normalized it, without `#` */
  readonly fragment: string;
  /** The JSON Pointer the fragment holds, as reference tokens (`[]`: the whole document) */
  readonly tokens: readonly string[];
  /** The tokens of where the `$ref` itself is, from the document root */
  location(): string[];
  /**
   * The `$ref` is inside a Schema Object with its own `$id` (or is next to
   * one). Only an absolute reference is found there: it names the document
   * whatever that `$id` says. A dereferencer applying `$id` scopes reads a
   * `#` reference there against the `$id`, so such a reference can be made
   * local only for a dereferencer that does not (see `scopesIds`).
   */
  readonly scoped: boolean;
}

/** What `findSelfReferences` found, and how much URI work it did. */
export interface SelfReferenceScan {
  /** In document order. */
  references: SelfReference[];
  /** URI resolutions performed: one per distinct `$ref` string and base tried (it is memoised). */
  resolutions: number;
}

/** What one distinct `$ref` string amounts to, memoised by `findSelfReferences`. */
type Resolution = { resolved: string; fragment: string; tokens: string[] } | null;

/**
 * The URIs a reference is resolved against to decide whether it names the
 * document: the retrieval base, and `$self` when it differs (the
 * specification resolves against `$self`; this library reads from the
 * retrieval URI, and a reference written either way names the document).
 */
function identityBases(base: DocumentBase): string[] {
  const bases = base.href === undefined ? [] : [base.href];
  if (base.selfUri !== undefined && base.selfUri !== base.href) bases.push(base.selfUri);
  return bases;
}

/** A value reached by a walk, linked to its container so its location is built only when needed */
interface PathVisit {
  node: unknown;
  parent: PathVisit | null;
  key: string;
}

/** The reference tokens from the root to `visit` */
function locationOf(visit: PathVisit): string[] {
  const tokens: string[] = [];
  for (let at: PathVisit | null = visit; at !== null && at.parent !== null; at = at.parent) tokens.push(at.key);
  return tokens.reverse();
}

/**
 * Every `$ref` of `root` that names the document `base` describes, in
 * document order, without changing anything. A reference names the document
 * when, resolved against the retrieval base or against `$self`, it is one of
 * the document's URIs (`uriComparisonKey`), and its fragment is empty or a
 * JSON Pointer (a plain-name fragment, an `$anchor`, is left alone). `""`,
 * the same-document reference of RFC 3986, names the whole document.
 *
 * A Schema Object with its own non-empty `$id` sets the base of its
 * references and its subschemas' (JSON Schema 2020-12 section 8.2), so a
 * relative reference under it is not taken; an absolute one (with a scheme)
 * means the same whatever the base, so it is, marked `scoped`. Walks with its
 * own stack, visiting each object once; each distinct `$ref` string is
 * resolved once.
 */
export function findSelfReferences(root: unknown, base: DocumentBase): SelfReferenceScan {
  const bases = identityBases(base);
  const memo = new Map<string, Resolution>();
  let resolutions = 0;
  const resolve = (ref: string): Resolution => {
    if (memo.has(ref)) return memo.get(ref) as Resolution;
    let found: Resolution = null;
    for (const against of bases) {
      resolutions++;
      const url = parseUri(ref, against);
      if (url === undefined || !isSameDocument(url, base)) continue;
      const fragment = url.hash.slice(1);
      const tokens = fragmentPointerTokens(fragment);
      if (tokens !== undefined) found = { resolved: url.href, fragment, tokens };
      break;
    }
    memo.set(ref, found);
    return found;
  };

  interface Visit extends PathVisit {
    /** Under (or at) a Schema Object with its own `$id` */
    scoped: boolean;
  }
  const references: SelfReference[] = [];
  const seen = new Set<object>();
  const stack: Visit[] = [{ node: root, parent: null, key: '', scoped: false }];
  while (stack.length > 0) {
    const visit = stack.pop() as Visit;
    const { node } = visit;
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const record = node as Record<string, unknown>;
    let scoped = visit.scoped;
    if (!Array.isArray(node)) {
      const id = ownProperty(record, '$id');
      if (typeof id === 'string' && id !== '') scoped = true;
      const ref = ownProperty(record, '$ref');
      // Under an `$id`, only a reference that does not depend on the base
      if (typeof ref === 'string' && !ref.startsWith('#') && bases.length > 0 && (!scoped || HAS_SCHEME.test(ref))) {
        const found = resolve(ref);
        if (found !== null) {
          references.push({ node: record, ref, ...found, location: () => locationOf(visit), scoped });
        }
      }
    }
    // Pushed in reverse, so they are visited in document order
    const keys = Object.keys(record);
    for (let index = keys.length - 1; index >= 0; index--) {
      stack.push({ node: record[keys[index]], parent: visit, key: keys[index], scoped });
    }
  }
  return { references, resolutions };
}

/**
 * Whether `document`, in an API over several documents, is read with nested
 * `$id` scopes: a `#` reference inside a Schema Object with its own `$id` is
 * resolved against that `$id`, not against the document. So is one whose root
 * declares `openapi: 3.1.x`, a JSON Schema dialect in `$schema` (draft-04 to
 * 2020-12, or the OpenAPI 3.1 one), or an identifier of its own (`$id`; `id`
 * under draft-04), and no other.
 */
export function scopesIds(document: unknown): boolean {
  const schema = ownProperty(document, '$schema');
  const dialect = typeof schema === 'string' ? schema : '';
  const id = ownProperty(document, dialect.includes('draft-04/') ? 'id' : '$id');
  if (typeof id === 'string' && id !== '') return true;
  if (/draft-0[467]\/|draft\/2019-09\/|draft\/2020-12\/|oas\/3\.1\//.test(dialect)) return true;
  const openapi = ownProperty(document, 'openapi');
  return typeof openapi === 'string' && /^3\.1(?:\.|$)/.test(openapi);
}

/**
 * The first `$ref` of `root`, in document order, whose text `matches`, with
 * where it is; `undefined` when there is none. Walks with its own stack.
 */
export function findReference(
  root: unknown,
  matches: (ref: string) => boolean,
): { ref: string; location: string[] } | undefined {
  const seen = new Set<object>();
  const stack: PathVisit[] = [{ node: root, parent: null, key: '' }];
  while (stack.length > 0) {
    const visit = stack.pop() as PathVisit;
    const { node } = visit;
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const ref = Array.isArray(node) ? undefined : ownProperty(node, '$ref');
    if (typeof ref === 'string' && matches(ref)) return { ref, location: locationOf(visit) };
    const record = node as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let index = keys.length - 1; index >= 0; index--) {
      stack.push({ node: record[keys[index]], parent: visit, key: keys[index] });
    }
  }
  return undefined;
}

/**
 * The first `$ref` of `root`, in document order, that is a relative
 * reference to another document (not empty, not starting with `#`, without a
 * scheme), with where it is; `undefined` when there is none.
 */
export function findRelativeReference(root: unknown): { ref: string; location: string[] } | undefined {
  return findReference(root, (ref) => ref !== '' && !ref.startsWith('#') && !HAS_SCHEME.test(ref));
}

/**
 * Why the reference tokens `tokens` do not lead to a value of `root` as
 * written (RFC 6901, own properties only), or `undefined` when they do.
 *
 * A pointer that goes through another `$ref` on its way is refused too, with
 * a message that names that one. Only a `$ref` that starts with `#` goes on
 * there when the document is dereferenced (`PointerTargets`).
 */
export function pointerTargetProblem(root: unknown, tokens: readonly string[]): string | undefined {
  let current: unknown = root;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (index > 0 && typeof ownProperty(current, '$ref') === 'string') {
      return `its pointer goes through another $ref (at ${describeValue(pointerText(tokens.slice(0, index)), 256)}), which is not followed`;
    }
    const next = Array.isArray(current)
      ? /^(0|[1-9][0-9]*)$/.test(token) && Number(token) < current.length
        ? current[Number(token)]
        : undefined
      : ownProperty(current, token);
    if (next === undefined) {
      return `${describeValue(pointerText(tokens), 256)} points to nothing in it`;
    }
    current = next;
  }
  return undefined;
}

/** The object of the document a Reference Object names, or why it names none, for a message. */
export type LocalReferenceTarget = { value: object } | { problem: string };

const CIRCULAR_REFERENCE: LocalReferenceTarget = { problem: 'the references lead round in a circle' };

/** What `localReferenceReader` finds of a reference that leads out of the document, itself or through others */
export const OTHER_DOCUMENT_REFERENCE: LocalReferenceTarget = {
  problem: 'it names another document, and with dereference: false none is read',
};

/**
 * Reads Reference Objects of `root` that stay inside it (a fragment, or a
 * URI of the document) for `dereference: false`, without fetching or changing
 * anything: a reference to a reference is followed to its end. Every
 * reference passed on the way is remembered, so the work is one step for each
 * Reference Object read, however many lead to it.
 */
export function localReferenceReader(
  root: unknown,
  base: DocumentBase | undefined,
): (reference: object) => LocalReferenceTarget {
  const known = new WeakMap<object, LocalReferenceTarget>();
  return (reference) => {
    const passed: object[] = [];
    let at = reference;
    let found = known.get(at);
    while (found === undefined) {
      passed.push(at);
      // What a reference that comes back here finds
      known.set(at, CIRCULAR_REFERENCE);
      const step = localReferenceTarget(root, String(ownProperty(at, '$ref')), base);
      if ('problem' in step || !isReferenceObject(step.value)) found = step;
      else found = known.get((at = step.value));
    }
    for (const node of passed) known.set(node, found);
    return found;
  };
}

/** The fragment of a `ref` that does not start with `#` but names the document `base` describes; else `undefined` */
function ownFragment(ref: string, base: DocumentBase | undefined): string | undefined {
  if (base === undefined) return undefined;
  const own = identityBases(base)
    .map((against) => parseUri(ref, against))
    .find((url) => url !== undefined && isSameDocument(url, base));
  return own?.hash.slice(1);
}

/** One step of `localReferenceReader`: what `ref` names in `root`, which can be a Reference Object itself */
function localReferenceTarget(root: unknown, ref: string, base: DocumentBase | undefined): LocalReferenceTarget {
  const fragment = ref.startsWith('#') ? ref.slice(1) : ownFragment(ref, base);
  if (fragment === undefined) return OTHER_DOCUMENT_REFERENCE;
  const tokens = fragmentPointerTokens(fragment);
  if (tokens === undefined) return { problem: 'its fragment is not a JSON Pointer' };
  const problem = pointerTargetProblem(root, tokens);
  if (problem !== undefined) return { problem: `it names this document, but ${problem}` };
  const value = tokens.reduce<unknown>((container, token) => ownProperty(container, token), root);
  return isSpecObject(value) ? { value } : { problem: `it points to ${describeValue(value)}, not to an object` };
}

/**
 * The keys from `root` to what `ref`, which starts with `#`, leads to: its
 * fragment is a JSON Pointer, percent-encoded (RFC 6901 section 6). One that
 * leads to nothing that way is read as documents have it too: with a slash
 * too many (`#/a/`), without the first (`#a/b`), or with a key that only looks
 * encoded (`#/a%20b` for the key `a%20b`).
 */
export function localTokens(root: unknown, ref: string): readonly string[] {
  return localReadings(root, ref)[0];
}

/**
 * The ways to read `ref` that `localTokens` chooses from: the one that leads
 * to something in `root`, or all when none does, as a pointer can still go on
 * in what another reference leads to (`PointerTargets`).
 */
export function localReadings(root: unknown, ref: string): readonly (readonly string[])[] {
  const isNamed = (token: string): boolean => token !== '';
  const written = ref
    .slice(1)
    .split('/')
    .filter(isNamed)
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
  // Nearly every reference, for which all readings are the same
  if (!/%|\/(?:\/|$)/.test(ref)) return [written];
  const fragment = ref.slice(1);
  const pointer = fragmentPointerTokens(fragment) ?? (fragmentPointerTokens(`/${fragment}`) as string[]);
  const named = pointer.filter(isNamed);
  const found = [pointer, named, written].find((tokens) => tokens.reduce(ownProperty, root) !== undefined);
  return found === undefined ? [named, pointer, written] : [found];
}

/**
 * Where a reference leads inside its own document, as the keys from `root`
 * (there can be nothing there); `undefined` when it names another document, or
 * no place.
 */
export type ReferenceFollower = (ref: string, root: unknown) => readonly string[] | undefined;

/**
 * Follows references as tools are made with them: one that names the document
 * by a URI of `base` as a JSON Pointer and nothing else, and one that starts
 * with `#` as dereferencing reads it (`localTokens`) or, with
 * `dereference: false` (`strict`), as `localReferenceReader` does.
 */
export function referenceFollower(base?: DocumentBase, strict = false): ReferenceFollower {
  // Resolving a URI is slow, and a document can hold one reference many times
  const own = new Map<string, readonly string[] | undefined>();
  return (ref, root) => {
    if (ref.startsWith('#')) return strict ? fragmentPointerTokens(ref.slice(1)) : localTokens(root, ref);
    if (!own.has(ref)) {
      const fragment = ownFragment(ref, base);
      own.set(ref, fragment === undefined ? undefined : fragmentPointerTokens(fragment));
    }
    return own.get(ref);
  };
}

/** `#/a/b~1c`: reference tokens as a fragment, for a message. */
function pointerText(tokens: readonly string[]): string {
  return `#${tokens.map((token) => `/${token.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('')}`;
}

/** What a Security Requirement key that is not a component name refers to. */
export type SecuritySchemeTarget =
  /** The scheme `components.securitySchemes[name]` of this document (it may not exist). */
  | { name: string }
  /** Why the key does not name a scheme of this document, for a message. */
  | { problem: string };

/** `/components/securitySchemes/<name>`, the only pointer a scheme of this document has. */
const SECURITY_SCHEME_POINTER = /^\/components\/securitySchemes\/([^/]*)$/;

/**
 * Reads a Security Requirement key that is not a component name as a URI
 * reference to a Security Scheme Object (OpenAPI 3.2, Security Requirement
 * Object). It names a scheme of this document when it resolves, against the
 * retrieval base or `$self`, to this document with the fragment
 * `/components/securitySchemes/<name>` (percent-decoded, then JSON Pointer
 * unescaped). A fragment-only key (`#/components/securitySchemes/x`) is a
 * same-document reference with or without a base URI.
 *
 * Anything else is not resolved: a scheme in another document (nothing is
 * fetched for a scheme), a relative reference when the document has no URI,
 * or another part of this document. `./foo` is a reference to the document
 * `foo` next to this one, never the component `foo`: that is how the
 * specification lets a URI collide with a component name. The messages never
 * quote a resolved URI (it can be a local path).
 */
export function resolveSecuritySchemeUri(key: string, base: DocumentBase | undefined): SecuritySchemeTarget {
  const hash = key.indexOf('#');
  let fragment = hash === -1 ? '' : key.slice(hash + 1);
  if (hash !== 0) {
    const bases = base === undefined ? [] : identityBases(base);
    if (bases.length === 0) {
      return {
        problem:
          'cannot be resolved: the document has no base URI (load it with fromURL or fromFile, or pass ' +
          'LoadOptions.documentUri)',
      };
    }
    const targets = bases.map((against) => parseUri(key, against));
    if (targets[0] === undefined) return { problem: 'is neither a component name nor a URI reference' };
    const own = targets.find((target) => target !== undefined && isSameDocument(target, base as DocumentBase));
    if (own === undefined) return { problem: 'names a scheme in another document, which is not read' };
    fragment = own.hash.slice(1);
  }
  let pointer: string;
  try {
    pointer = decodeURIComponent(fragment);
  } catch {
    return { problem: 'has a fragment that is not valid percent-encoding' };
  }
  const match = SECURITY_SCHEME_POINTER.exec(pointer);
  if (match === null) {
    return {
      problem: `points to ${describeValue(`#${fragment}`, 256)} in this document, which is not under /components/securitySchemes`,
    };
  }
  return { name: match[1].replace(/~1/g, '/').replace(/~0/g, '~') };
}
