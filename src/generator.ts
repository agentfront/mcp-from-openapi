// NOTE: `node:path` / `node:fs` are imported LAZILY inside `fromFile` and the
// file `$ref` reader (the only consumers) so this module stays importable on V8-isolate runtimes (Cloudflare
// Workers / Deno), where those builtins (and the `node:process` they pull) are
// unavailable. `fromJSON` / `fromYAML` / generation / `SecurityResolver` never
// touch the filesystem and therefore never load them.
import type {
  OpenAPIDocument,
  LoadOptions,
  RefResolutionOptions,
  GenerateOptions,
  McpOpenAPITool,
  ValidationResult,
  ValidationErrorDetail,
  ValidationWarning,
  HTTPMethod,
  ParameterObject,
  SecurityRequirement,
  AuthType,
  OperationObject,
  OperationWithContext,
  ParameterMapper,
  ToolMetadata,
  ServerInfo,
  PathItemObject,
  JsonSchema,
  ToolIcon,
  SecuritySchemeObject,
  ReferenceObject,
  ResponseStatusRange,
} from './types';
import {
  DEFAULT_MAX_REFERENCED_BYTES,
  DEFAULT_MAX_REFERENCED_DOCUMENTS,
  DIAGNOSTIC_CODES,
  MAX_DIAGNOSTICS,
} from './types';
import {
  appendPointer,
  describeValue,
  detectSpecVersion,
  getOperation,
  getSpecProfile,
  isFeatureAvailable,
  LATEST_SPEC_FAMILY,
  isSpecObject,
  jsonPointer,
  listOperations,
  ownProperty,
  parameterNameNotStringDiagnostic,
  pathTemplateNames,
  readParameterName,
  resolveOperationLayout,
  securitySchemeProblem,
  setOwnProperty,
  toStandardMethod,
  MAX_CONVERSION_ENTRIES,
  upgradeSwagger2,
  wireMethod,
  diagnosticKey,
  type OperationEntry,
  type OperationLayout,
  type SpecDiagnostic,
  type SpecVersionInfo,
  type WithExtensions,
} from 'openapi-spec';
import type { ParserOptions } from '@apidevtools/json-schema-ref-parser';
import type { FileHandle } from 'node:fs/promises';
import {
  isNeverSchema,
  isPresentSchema,
  isReferenceObject,
  shareMemory,
  type ConversionMemory,
  type SchemaConversionOptions,
} from './types';
import {
  ParameterResolver,
  analyzeParameters,
  describeContentWithoutSchema,
  isJsonMediaType,
  readParameterContent,
  refusesBody,
  requestBodyMediaType,
  textOf,
  type ParameterAnalysis,
  type ParameterSlot,
  type QuerystringProblem,
  withoutBodyExamples,
} from './parameter-resolver';
import { hasLostExamples } from './marked-values';
import {
  ResponseBuilder,
  isSuccessStatus,
  readStatusKey,
  responseMediaType,
  type ResponseStatus,
} from './response-builder';
import {
  SchemaBuilder,
  fitSchemaDepth,
  positiveOr,
  resolveSchemaLimits,
  stepWithinBudget,
} from './schema-builder';
import {
  extractExtensionOverrides,
  extractExtensionSettings,
  inferAnnotationsFromMethod,
  isAllowedIconSrc,
  resolveExtensionEnabled,
} from './annotations';
import { applyOverlayActions } from './overlay';
import type { OverlayDocument, UnmatchedAction } from './overlay';
import { removeInvalidMcpHeaders } from './mcp-header';
import { lintDocument, paginationParameters, type LintResult } from './lint';
import { scoreOperations, type GeneratedOperation, type ScoreReport } from './score';
import {
  Validator,
  duplicateParameterDiagnostic,
  messageText,
  operationLabel,
  operationPointer,
  parameterContentDiagnostics,
  pathFragmentDiagnostics,
  requestBodyTypeDiagnostics,
  serverUrlDiagnostics,
  skippedOperationDiagnostics,
  validationInfos,
  versionError,
} from './validator';
import { GenerationError, LoadError, OverlayError, ParseError, SchemaError, SsrfError } from './errors';
import { BUILTIN_FORMAT_RESOLVERS, resolveSchemaFormats } from './format-resolver';
import { emitToolTypeScript } from './type-signature';
import {
  allowListIncludes,
  blockListIncludes,
  isBlockedHostname,
  normalizeSsrfOptions,
  safeFetch,
  safeFetchWithFinalUrl,
  DEFAULT_MAX_RESPONSE_BYTES,
} from './ssrf';
import {
  asUrlPath,
  findReference,
  findRelativeReference,
  findSelfReferences,
  fragmentPointerTokens,
  localReferenceReader,
  referenceFollower,
  localReadings,
  normalizeEscapes,
  parseDocumentUri,
  pointerTargetProblem,
  redactUserInfo,
  refParserScopesIds,
  userInfoOf,
  resolveDocumentBase,
  resolveSecuritySchemeUri,
  retrievalUriOf,
  shownUrl,
  withoutQuery,
  type DocumentBase,
} from './base-uri';
import { ExampleReferences } from './example-references';
import { assertBoundedExpansion, copyJsonValue, type CopyBudget } from './json-copy';
import { parseYamlText } from './yaml-document';
import { MAX_COPIED_VALUES, ReferenceLimitError, ReferenceLimits } from './reference-limits';
import { rootPlace, type Place } from './places';
import { MAX_PASSED_REFERENCES, PointerTargets, moveReferences, throughReferences } from './pointer-targets';
import { referencesOf, type Reference } from './reference-places';
import { RepeatedEntries, TOO_MANY_ENTRIES } from './repeated-entries';
import { readPathKey } from './request-url';
import { isRunFailure, runBudget, type RunBudget } from './run-budget';
import { assertBoundedOperations } from './shared-values';
import {
  copyReferenceSites,
  isExtensionKey,
  recordDescribed,
  recordReferenceSite,
  recordReferenceValue,
  recordWrittenDocument,
  textsBeside,
  type Texts,
} from './reference-sites';
import { schemaFindings } from './schema-findings';
import { dropSchemaNames, holdsSchemaNames } from './schema-names';
import { schemaTargets, setAside } from './schema-resources';
import { classifyMediaType } from './media-type';
import { once } from './once';
import {
  fieldTypeDiagnostic,
  readOperationFields,
  readScopes,
  scalarText,
  unreadableParameters,
} from './operation-fields';

/** MCP hard limit for tool name length (spec revision 2025-11-25, SEP-986) */
const MCP_MAX_TOOL_NAME_LENGTH = 128;

/** Default tool name cap — the strictest common client limit (Claude/Bedrock: 64) */
const DEFAULT_MAX_TOOL_NAME_LENGTH = 64;

/**
 * Bound on collision-dedup retries. Generous for real specs (the first retry
 * almost always succeeds), but finite so a tiny `maxToolNameLength` whose
 * entire name space is exhausted fails loudly instead of looping forever.
 */
export const MAX_NAME_DEDUP_ATTEMPTS = 256;

/**
 * Parameter locations the generator maps to a request (`querystring`, from
 * OpenAPI 3.2, as a whole-query `query` entry). A parameter in any other
 * location (a Swagger-style `body`, a missing `in`) would reach the mapper as
 * an entry no request builder understands, so its operation is skipped with a
 * `UNSUPPORTED_PARAMETER_LOCATION` diagnostic instead.
 */
const MAPPED_PARAMETER_LOCATIONS: readonly string[] = Object.freeze(['path', 'query', 'querystring', 'header', 'cookie']);

/** The schemas of one tool, as its diagnostics call them */
type ToolSchemaName = 'input schema' | 'output schema' | 'stream item schema';

/** A Security Scheme Object a requirement names, or why it names none (`code`: `UNRESOLVED_SECURITY_SCHEME` if absent) */
type FoundSecurityScheme =
  | { name: string; scheme: Record<string, unknown> }
  | {
      problem: string;
      code?:
        | typeof DIAGNOSTIC_CODES.UNSUPPORTED_SECURITY_SCHEME
        | typeof DIAGNOSTIC_CODES.INVALID_SECURITY_REQUIREMENT;
    };

/** `scheme` as found, or why it cannot be sent: generation sends every version's scheme types. */
function sendableScheme(name: string, scheme: Record<string, unknown>): FoundSecurityScheme {
  const found = securitySchemeProblem(scheme, getSpecProfile(LATEST_SPEC_FAMILY));
  if (found !== undefined) return { problem: found.problem, code: DIAGNOSTIC_CODES.UNSUPPORTED_SECURITY_SCHEME };
  // A falsy `scheme` is read as absent, which is `bearer`. Any other value would only be a guess at how to sign in
  const httpScheme = ownProperty(scheme, 'scheme');
  if (scheme['type'] !== 'http' || !httpScheme || typeof httpScheme === 'string') return { name, scheme };
  const pointer = jsonPointer('components', 'securitySchemes', name, 'scheme');
  return {
    problem: `is of the type http, but its scheme (${pointer}) must be a string, found ${describeValue(httpScheme)}`,
    code: DIAGNOSTIC_CODES.INVALID_SECURITY_REQUIREMENT,
  };
}

/**
 * Whether a method filter names `method` (an operation's method as
 * `listOperations` gives it): a standard method in any case (`'GET'` names
 * `get`), an `additionalOperations` method exactly as written, or in any case
 * with `additionalInAnyCase` (an exclusion: a document cannot pass one by
 * spelling `PURGE` as `Purge`).
 */
function matchesMethodFilter(filter: readonly string[], method: string, additionalInAnyCase: boolean): boolean {
  const standard = toStandardMethod(method);
  const additional = additionalInAnyCase ? method.toLowerCase() : method;
  return filter.some((candidate) =>
    standard === undefined
      ? (additionalInAnyCase ? candidate.toLowerCase() : candidate) === additional
      : toStandardMethod(candidate) === standard,
  );
}

/**
 * The request body a tool of this method takes as input. OpenAPI gives the
 * body of a GET or HEAD request no defined meaning (3.0.4: it SHALL be
 * ignored), and `fetch` refuses it. So theirs is an input only when its
 * preferred media type has a schema: one without is not replaced by another
 * media type or read as an open body, which would add a (required) input to a
 * tool that can be called without.
 */
function requestBodyInput(method: string, requestBody: OperationObject['requestBody']): OperationObject['requestBody'] {
  const content = ownProperty(requestBody, 'content');
  if (!refusesBody(method) || !isSpecObject(content)) return requestBody;
  const mediaType = requestBodyMediaType(method, content);
  if (mediaType === undefined) return undefined;
  const media = ownProperty(content, mediaType);
  if (!isPresentSchema(ownProperty(media, 'schema'))) return undefined;
  return { ...requestBody, content: { [mediaType]: media } } as OperationObject['requestBody'];
}

/** A validation warning as a diagnostic. */
function fromValidationWarning(warning: ValidationWarning): SpecDiagnostic {
  return {
    severity: 'warning',
    /* c8 ignore next -- the Validator gives every warning a code; the type leaves it optional */
    code: warning.code ?? 'VALIDATION_WARNING',
    message: warning.message,
    path: warning.path,
  };
}

/** Longest stretch of an overlay target quoted in a diagnostic: a target holds a path key and often a filter. */
const OVERLAY_TARGET_MAX_LENGTH = 256;

/**
 * The `OVERLAY_TARGET_UNMATCHED` warning for an action that changed nothing.
 * It has no `path`: there is nothing in the document to point at. The places
 * count from 0, as in the messages of `OverlayError`, and make the message of
 * each action its own, so two actions with one target are two findings.
 */
function unmatchedOverlayAction(
  overlay: OverlayDocument,
  overlayIndex: number,
  { index, target }: UnmatchedAction,
): SpecDiagnostic {
  const title = ownProperty(overlay.info, 'title');
  const name =
    typeof title === 'string' ? `Overlay #${overlayIndex} (${describeValue(title)})` : `Overlay #${overlayIndex}`;
  return {
    severity: 'warning',
    code: DIAGNOSTIC_CODES.OVERLAY_TARGET_UNMATCHED,
    message:
      `${name}, action #${index}: the target ${describeValue(target, OVERLAY_TARGET_MAX_LENGTH)} matches nothing, ` +
      'so the action changes nothing',
  };
}

/**
 * The most dropped findings remembered (by their bounded `diagnosticKey`) so
 * a finding found again is not counted twice in `DIAGNOSTICS_TRUNCATED`;
 * past it, a finding found again counts again.
 */
const MAX_DROPPED_KEYS = 10_000;

/** Longest stretch of the first validation error quoted in a `ParseError` message. */
const PARSE_ERROR_DETAIL_MAX_LENGTH = 512;

/**
 * `Invalid OpenAPI document: <first error>`, counting the rest. The first
 * error's message can quote the document, so it is cut and escaped; every
 * error stays in full in the `ParseError`'s `context.errors`.
 */
function invalidDocumentMessage(errors: ValidationErrorDetail[]): string {
  const more = errors.length > 1 ? ` (and ${errors.length - 1} more; see the error's context.errors)` : '';
  return `Invalid OpenAPI document: ${messageText(errors[0].message, PARSE_ERROR_DETAIL_MAX_LENGTH)}${more}`;
}

/**
 * A key of bounded length for a path string: a `Set` of long strings of one
 * length hashes them into one bucket (V8 hashes a string past 16,383
 * characters by its length).
 */
function pathKey(path: string): string {
  return diagnosticKey({ severity: 'info', code: '', message: path });
}

/**
 * Errors thrown for an operation that is skipped on purpose, with a
 * diagnostic already recorded: `generateTools` records no second one.
 */
const skippedOperations = new WeakSet<object>();

/** All conversions of one tool schema together may charge this many times `maxSchemaNodes`; truncation then cuts the result to it */
const SHARED_CONVERSION_BUDGET_FACTOR = 4;

/**
 * Apply the `secureDefaults` load preset: redirects off, external `$ref`
 * resolution disabled. Explicitly-set options always win over the preset.
 */
function applySecureDefaults(given: LoadOptions | null): LoadOptions {
  // `null`, from a caller without types, is no options
  const options = given ?? {};
  if (!options.secureDefaults) return options;
  return {
    ...options,
    followRedirects: options.followRedirects ?? false,
    // Merge PER KEY: a user tightening one refResolution knob (e.g.
    // blockedHosts) must not silently discard the preset's external-$ref
    // lockdown. A DEFINED allowedProtocols still wins — but an explicitly
    // undefined one (programmatic option building) must not defeat the
    // preset via object spread copying undefined-valued keys.
    refResolution: {
      ...options.refResolution,
      allowedProtocols: options.refResolution?.allowedProtocols ?? [],
    },
  };
}

/** What `$RefParser` tells a resolver about a document it needs (a subset of its `FileInfo`). */
interface RefTarget {
  /** The resolved URL, without fragment; a local path when it has no `<scheme>://` */
  url: string;
  /** The `$ref` as written, without fragment */
  reference?: string;
  /** What `reference` was resolved against; may end with the JSON Pointer of the `$ref` */
  baseUrl?: string;
}

/** The part of `$RefParser`'s `$Refs` a resolver reads: where the entry document is. */
interface RefParserRefs {
  _root$Ref?: { path?: string; value?: unknown };
}

/** Longest stretch of a reference, base or URL quoted in a dereference error. */
const REF_TEXT_MAX_LENGTH = 256;

/** Longest dereference failure quoted in a `ParseError` message. */
const DEREFERENCE_ERROR_MAX_LENGTH = 2048;

/** How every dereference failure's `ParseError` message starts. */
const DEREFERENCE_ERROR_PREFIX = 'Failed to dereference OpenAPI document: ';

/**
 * Whether `$RefParser` reads `url` as a local file: it has no
 * `<scheme>://` prefix (of two or more characters), or its scheme is
 * `file`. Mirrors the resolver's own test, so the decision of which
 * resolver reads a reference stays the one it always was.
 */
function isLocalFileRef(url: string): boolean {
  const scheme = /^(\w{2,}):\/\//.exec(url);
  return scheme === null || scheme[1].toLowerCase() === 'file';
}

/**
 * Why a reference could not be read: `ParseError.context.rule` of a failed
 * dereference, one of
 *
 * - refused before any request: `protocol` (not in
 *   `refResolution.allowedProtocols`; a local path counts as `file`),
 *   `host-not-allowed` (not in `allowedHosts`), `host-blocked` (in
 *   `blockedHosts`), `internal-address` (an internal name or literal address);
 * - while fetching: `resolved-address` (the name resolves to an internal
 *   address), `dns-failed`, `too-large` (the body exceeds the limit),
 *   `timeout`, `response` (an HTTP error status), `fetch-failed` (anything
 *   else, such as a refused connection);
 * - while reading a file: `file-error`;
 * - in a document: `missing-target` (a pointer that leads nowhere),
 *   `invalid-document` (a referenced document that is not JSON or YAML),
 *   `base-too-long` (a relative reference in a document whose retrieval URI
 *   is too long to be used);
 * - in the document and what it references: `too-complex` (following the
 *   references copies far more than the documents hold, see
 *   src/reference-limits.ts);
 * - `unreadable`: any other failure.
 */
type RefRule =
  | 'protocol'
  | 'host-not-allowed'
  | 'host-blocked'
  | 'internal-address'
  | 'resolved-address'
  | 'dns-failed'
  | 'too-large'
  | 'timeout'
  | 'response'
  | 'fetch-failed'
  | 'file-error'
  | 'missing-target'
  | 'invalid-document'
  | 'base-too-long'
  | 'too-many-documents'
  | 'too-complex'
  | 'unreadable';

/** Why a reference cannot be read, for `ExternalRefError`. */
interface RefRefusal {
  /** Which rule refused it */
  rule: RefRule;
  /** What is wrong, in a sentence fragment */
  reason: string;
  /** The option that would allow it, when one would */
  allow?: string;
}

/** The ref policy `explainUnreadableRef` reads. */
interface RefPolicy {
  allowedProtocols: ReadonlySet<string>;
  allowedHosts: string[];
  blockedHosts: string[];
  allowInternalIPs: boolean;
}

/**
 * Why no resolver may read `url`: its protocol is not in
 * `allowedProtocols` (a local path counts as `file`), its host is not in
 * `allowedHosts`, it is in `blockedHosts`, or it is an internal address.
 */
function explainUnreadableRef(url: string, policy: RefPolicy): RefRefusal {
  const allowed = [...policy.allowedProtocols].map((protocol) => describeValue(protocol, 32)).join(', ');
  const scheme = /^(\w{2,}):\/\//.exec(url);
  const protocol = scheme === null ? 'file' : scheme[1].toLowerCase();
  if (!policy.allowedProtocols.has(protocol)) {
    return {
      rule: 'protocol',
      reason:
        protocol === 'file'
          ? `it is read as a local file, and refResolution.allowedProtocols (${allowed}) does not include "file"`
          : `its protocol ${describeValue(protocol, 32)} is not in refResolution.allowedProtocols (${allowed})`,
      allow: `add ${describeValue(protocol, 32)} to refResolution.allowedProtocols to read it`,
    };
  }
  // An allowed `file` reference is the file resolver's, never refused
  const parsed = parseUrl(url);
  if (parsed === undefined) return { rule: 'unreadable', reason: 'it is not a valid URL' };
  const host = describeValue(parsed.hostname, REF_TEXT_MAX_LENGTH);
  if (policy.allowedHosts.length > 0 && !allowListIncludes(policy.allowedHosts, parsed.hostname)) {
    return {
      rule: 'host-not-allowed',
      reason: `its host ${host} is not in refResolution.allowedHosts`,
      allow: 'add the host to refResolution.allowedHosts to read it',
    };
  }
  if (blockListIncludes(policy.blockedHosts, parsed.hostname)) {
    return { rule: 'host-blocked', reason: `its host ${host} is in refResolution.blockedHosts` };
  }
  // The http resolver's canRead refuses an allowed protocol for no other reason
  /* c8 ignore next 3 -- defensive */
  if (!isBlockedHostname(parsed.hostname, policy)) {
    return { rule: 'unreadable', reason: 'no resolver can read it' };
  }
  return {
    rule: 'internal-address',
    reason: `its host ${host} is an internal address (loopback, private, link-local or cloud metadata)`,
    allow: 'refResolution.allowInternalIPs would allow it (unsafe for documents you do not trust)',
  };
}

/** The rule of each `SsrfError.context.reason` the guard can give while fetching a reference. */
const SSRF_REASON_RULES: ReadonlyMap<unknown, RefRule> = new Map<unknown, RefRule>([
  ['protocol', 'protocol'],
  ['host-not-allowed', 'host-not-allowed'],
  ['host-blocked', 'host-blocked'],
  ['internal-address', 'internal-address'],
  ['resolved-address', 'resolved-address'],
  ['dns-failed', 'dns-failed'],
  ['too-large', 'too-large'],
]);

/** Why fetching a reference failed, from the error the fetch threw. */
function fetchFailure(error: unknown, timeoutMs: number): RefRefusal {
  // By name and fields: Node's own errors can come from another realm, where `instanceof Error` is false
  const { name, message } = Object(error) as { name?: unknown; message?: unknown };
  if (error instanceof SsrfError) {
    // Every reason the guard gives for an allowed URL has a rule; the others cannot happen here
    const rule = SSRF_REASON_RULES.get(error.context?.['reason']);
    /* c8 ignore next */
    return { rule: rule ?? 'fetch-failed', reason: messageText(error.message, REF_TEXT_MAX_LENGTH) };
  }
  if (name === 'AbortError') {
    return { rule: 'timeout', reason: `no answer within ${timeoutMs} ms (LoadOptions.timeout)` };
  }
  return { rule: 'fetch-failed', reason: messageText(String(message), REF_TEXT_MAX_LENGTH) };
}

/** `new URL(url)`, or `undefined` when it does not parse. */
function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** The URL a document's own `$id` names, as `$RefParser` scopes it: absolute, or resolved against `base` */
function idScopeOf(document: unknown, base: string | undefined): string | undefined {
  const id = ownProperty(document, '$id');
  if (typeof id !== 'string') return undefined;
  if (URL.canParse(id)) return new URL(id).href;
  return URL.canParse(id, base) ? new URL(id, base).href : undefined;
}

/** Escapes `$RefParser` decodes in a file path before `decodeURI`, which keeps them */
const RESERVED_PATH_ESCAPES = /%(?:23|24|26|2C|3F|40)/gi;

const FILE_READ_CHUNK_BYTES = 64 * 1024;

/** The bytes of `handle` to its end, or `undefined` past `limit`: a size can be wrong (procfs says 0, a file grows) */
async function readUpTo(handle: FileHandle, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { bytesRead, buffer } = await handle.read({ buffer: Buffer.alloc(FILE_READ_CHUNK_BYTES) });
    if (bytesRead === 0) return Buffer.concat(chunks, total);
    total += bytesRead;
    if (total > limit) return undefined;
    chunks.push(buffer.subarray(0, bytesRead));
  }
}

/**
 * The local file a reference names, found as `$RefParser`'s file resolver finds it, read only when it is a
 * regular file of at most `DEFAULT_MAX_RESPONSE_BYTES`: a device never ends, and opening a pipe waits for a writer
 * (it is opened without waiting). A `file:` URL naming a host (a network share) is refused.
 */
async function readLocalFile(reference: string): Promise<Buffer | RefRefusal> {
  const [{ promises, constants }, { fileURLToPath }] = await Promise.all([import('node:fs'), import('node:url')]);
  try {
    let path: string;
    if (/^file:/i.test(reference)) {
      const url = new URL(reference);
      if (url.host !== '') return { rule: 'file-error', reason: 'it names a host (a network share)' };
      path = fileURLToPath(url);
    } else {
      const escaped = reference.replace(/%(?![0-9A-Fa-f]{2})/g, '%25');
      path = decodeURI(escaped.replace(RESERVED_PATH_ESCAPES, (escape) => String.fromCharCode(parseInt(escape.slice(1), 16))));
    }
    // `O_NONBLOCK` is undefined on Windows, which `|` reads as 0
    const handle = await promises.open(path.replace(/[\\/]$/, ''), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return { rule: 'file-error', reason: 'it is not a regular file' };
      const tooLarge: RefRefusal = {
        rule: 'too-large',
        reason: `the file exceeds ${DEFAULT_MAX_RESPONSE_BYTES} bytes`,
      };
      if (stats.size > DEFAULT_MAX_RESPONSE_BYTES) return tooLarge;
      return (await readUpTo(handle, DEFAULT_MAX_RESPONSE_BYTES)) ?? tooLarge;
    } finally {
      await handle.close();
    }
  } catch (error: unknown) {
    const { code, message } = Object(error) as { code?: unknown; message?: unknown };
    return {
      rule: 'file-error',
      reason:
        typeof code === 'string'
          ? `the file cannot be read (${messageText(code, 32)})`
          : messageText(String(message), REF_TEXT_MAX_LENGTH),
    };
  }
}

/**
 * The message of an error a load met, for a load error: a parser quotes the document, so the text is bounded and
 * escaped, and a YAML code frame (after the first blank line) is left out.
 */
function parserMessage(error: unknown): string {
  /* c8 ignore next -- every parser and reader throws an Error */
  const message = error instanceof Error ? error.message : String(error);
  return messageText(message.split('\n\n', 1)[0], DEREFERENCE_ERROR_MAX_LENGTH);
}

/** What a reference error shows for the working directory, which tells a document's author where the host runs */
const WORKING_DIRECTORY = '<working directory>/';

/** The most stretches of user information an error hides one by one: a reference that holds more is shown as `***` */
const MAX_HIDDEN_STRETCHES = 16;

/** The working directory as a reference resolved against it holds it, written out and as a URL path writes it */
function workingDirectoryForms(): string[] {
  const directory = `${process.cwd().replace(/\\/g, '/').replace(/\/$/, '')}/`;
  return directory === '/' ? [] : [...new Set([directory, asUrlPath(directory)])];
}

/**
 * `text` with a folder above the working directory, where a path in it starts, shown as `<working directory>/../`:
 * `../x.json` resolves to one, which tells as much. The root tells nothing.
 */
function hideFoldersAbove(text: string): string {
  const above = (folder: string): string => folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1);
  let hidden = text;
  let label = WORKING_DIRECTORY;
  for (
    let folders = workingDirectoryForms().map(above);
    folders.some((folder) => folder.length > 1);
    folders = folders.map(above)
  ) {
    label += '../';
    for (const folder of folders) {
      const pattern = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      hidden = hidden.replace(
        new RegExp(`(^|[\\s"]|file://)${pattern}`, 'g'),
        (_match, before: string) => before + label,
      );
    }
  }
  return hidden;
}

/**
 * A message of `$RefParser` as an error shows it: it names documents by their full URL or path, and like an
 * `ExternalRefError` it shows no query, no user information and no working directory.
 */
function scrubMessage(message: string): string {
  const relative = workingDirectoryForms().reduce((text, form) => text.split(form).join(WORKING_DIRECTORY), message);
  return hideFoldersAbove(relative).replace(/[^\s"]+/g, (word) =>
    word.includes('/') ? redactUserInfo(withoutQuery(word)) : word,
  );
}

/**
 * An external reference that cannot be read, thrown from a `$RefParser`
 * resolver (and carried out as the `cause` of its error) or before it runs:
 * its message names the reference, where it is, the base it was resolved
 * against, the URL it resolved to, the rule that refused it and the option
 * that would allow it. A document controls all of it, so each is quoted
 * bounded and escaped, in the message and in `details`; the query of a base
 * or resolved URL is not shown.
 */
class ExternalRefError extends Error {
  /** For `ParseError.context`: every string bounded and escaped */
  readonly details: { rule: RefRule; reference?: string; base?: string; resolved: string };
  /** JSON Pointer of the `$ref` when it is in the entry document, for `validate()` */
  readonly pointer?: string;

  constructor(
    target: RefTarget,
    refusal: RefRefusal,
    options: { documentHasBase: boolean; location?: readonly string[] },
  ) {
    const hash = target.baseUrl?.indexOf('#') ?? -1;
    const at =
      options.location !== undefined
        ? `#${jsonPointer(...options.location)}`
        : hash === -1
          ? ''
          : (target.baseUrl as string).slice(hash);
    // User information may be a real credential: never quoted, also where resolving moved it into a path
    // (`https:u:p@h/x` read as the local file `<cwd>/u:p@h/x`); nor are queries or the working directory
    const secrets = target.reference === undefined ? [] : userInfoOf(target.reference);
    const hidden = [
      ...secrets.map((secret): [string, string] => [secret, '***']),
      ...workingDirectoryForms().map((form): [string, string] => [form, WORKING_DIRECTORY]),
    ];
    const scrub = (text: string): string =>
      secrets.length > MAX_HIDDEN_STRETCHES
        ? '***'
        : hidden.reduce(
            (scrubbed, [secret, label]) => scrubbed.split(secret).join(label),
            redactUserInfo(withoutQuery(text)),
          );
    const base =
      target.baseUrl === undefined
        ? undefined
        : hideFoldersAbove(scrub(hash === -1 ? target.baseUrl : target.baseUrl.slice(0, hash)));
    // What an absolute reference resolves to is what the document says, and stays: another text would confirm a guess
    const isAbsolute = /^([A-Za-z][A-Za-z0-9+.-]*:|[\\/])/.test(target.reference ?? '');
    const resolved = isAbsolute ? scrub(target.url) : hideFoldersAbove(scrub(target.url));
    const reference = target.reference === undefined ? undefined : scrub(target.reference);
    const quote = (text: string): string => describeValue(text, REF_TEXT_MAX_LENGTH);
    const what =
      reference === undefined
        ? `external $ref ${quote(resolved)}`
        : `$ref ${quote(reference)}${at === '' || at === '#' ? '' : ` at ${quote(at)}`}` +
          `${base === undefined ? '' : ` resolved against ${quote(base)}`} to ${quote(resolved)}`;
    // A relative reference of a document that has no base URI resolves against the working directory
    const relative = reference !== undefined && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(reference);
    const hint =
      !options.documentHasBase && relative && (base?.startsWith(WORKING_DIRECTORY) ?? true)
        ? ' (the document has no base URI, so its relative references resolve against the working directory: ' +
          'load it with fromFile or fromURL, or pass LoadOptions.documentUri)'
        : '';
    super(`Cannot read ${what}: ${refusal.reason}${refusal.allow === undefined ? '' : `; ${refusal.allow}`}${hint}`);
    this.name = 'ExternalRefError';
    const bounded = (text: string): string => messageText(text, REF_TEXT_MAX_LENGTH);
    this.details = {
      rule: refusal.rule,
      ...(reference === undefined ? {} : { reference: bounded(reference) }),
      ...(base === undefined ? {} : { base: bounded(base) }),
      resolved: bounded(resolved),
    };
    // Bounded like the other context fields: a pointer of many levels is display-only then
    if (options.location !== undefined) this.pointer = bounded(jsonPointer(...options.location));
  }
}

/** The error classes of `$RefParser` that `dereferenceError` tells apart. */
interface RefParserErrorClasses {
  ParserError?: new (...args: never[]) => Error;
  MissingPointerError?: new (...args: never[]) => Error;
  InvalidPointerError?: new (...args: never[]) => Error;
}

/**
 * The `ParseError` for a failed dereference: `Failed to dereference OpenAPI
 * document: <why>`, cut and escaped (it can quote the document), with
 * `context.rule` (see `RefRule`). An `ExternalRefError` anywhere in the
 * `cause` chain gives the message and the rest of `context` (`reference`,
 * `base`, `resolved`, and `path`, the JSON Pointer of the `$ref` when it is
 * in the entry document), each bounded and escaped; no raw error is kept.
 */
function dereferenceError(error: unknown, classes: RefParserErrorClasses = {}): ParseError {
  let refError: ExternalRefError | undefined;
  for (let cause: unknown = error, depth = 0; cause instanceof Error && depth < 8; depth++) {
    if (cause instanceof ExternalRefError) {
      refError = cause;
      break;
    }
    if (cause instanceof ReferenceLimitError) {
      return new ParseError(`${DEREFERENCE_ERROR_PREFIX}${cause.message}`, { rule: 'too-complex' satisfies RefRule });
    }
    cause = cause.cause;
  }
  if (refError !== undefined) {
    return new ParseError(`${DEREFERENCE_ERROR_PREFIX}${messageText(refError.message, DEREFERENCE_ERROR_MAX_LENGTH)}`, {
      ...refError.details,
      ...(refError.pointer === undefined ? {} : { path: refError.pointer }),
    });
  }
  const is = (kind: RefParserErrorClasses[keyof RefParserErrorClasses]): boolean =>
    kind !== undefined && error instanceof kind;
  const rule: RefRule = is(classes.ParserError)
    ? 'invalid-document'
    : is(classes.MissingPointerError) || is(classes.InvalidPointerError)
      ? 'missing-target'
      : 'unreadable';
  const detail = scrubMessage(error instanceof Error ? error.message : String(error));
  return new ParseError(`${DEREFERENCE_ERROR_PREFIX}${messageText(detail, DEREFERENCE_ERROR_MAX_LENGTH)}`, { rule });
}

/** The copy of a document that is dereferenced (see `OpenAPIToolGenerator.prepare`). */
interface PreparedDocument {
  copy: OpenAPIDocument;
  /** Whether a `$ref` to another document remains */
  external: boolean;
  /** Each reference to the document's own URI, by its `$ref` object: the reference tokens of its target */
  exact: ReadonlyMap<object, readonly string[]>;
  /** Where each `#` reference leads that is read by an `$anchor` or `$id`, by its `$ref` object */
  targets: ReadonlyMap<object, Place>;
  /** The `$ref` objects that were moved into the `allOf` of their schemas, by that schema (`moveReferences`) */
  moved: ReadonlyMap<unknown, object>;
  /** Whether it is of OpenAPI 3.1 or later: its schemas have names, and what stands beside a `$ref` counts */
  named: boolean;
  /** The references that are taken out of it until all others are replaced */
  examples: ExampleReferences;
}

/** The media type of a `content` map a schema is read from */
type MediaTypeSelection = (content: Record<string, unknown>) => string | undefined;

/** Waits for the next turn of the event loop, after every pending promise reaction has run. */
const nextTurn = (): Promise<void> =>
  /* c8 ignore next -- `$RefParser` runs on Node, which has setImmediate */
  new Promise((resolve) => (typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0)));

/** The reads of one dereference (see {@link orderedReads}). */
interface OrderedReads {
  /** Starts `read` (unless reading has stopped) and delivers its result in the order asked. */
  read: <T>(read: () => Promise<T>) => Promise<T>;
  /**
   * Stops reading: no read asked from now on is started. Resolves once every
   * read already started has ended, so a failed dereference leaves no
   * request or file read running after it settles.
   */
  settle(): Promise<void>;
  /** Counts one more referenced document; why it may not be read when a limit is reached, which stops reading */
  admit(): RefRefusal | undefined;
  /** Counts the bytes of a document read; why reading stops when they pass the limit */
  account(size: number): RefRefusal | undefined;
}

/** How many referenced documents are read at the same time */
const MAX_CONCURRENT_READS = 8;

/** A dereference may run this many times `LoadOptions.timeout` */
const DEREFERENCE_TIMEOUT_FACTOR = 10;

/** The limits of the referenced documents one dereference reads */
interface ReadLimits {
  /** `refResolution.maxDocuments` */
  maxDocuments: number;
  /** `refResolution.maxTotalBytes` */
  maxTotalBytes: number;
  /** `LoadOptions.timeout`; the dereference may take `DEREFERENCE_TIMEOUT_FACTOR` times it */
  timeoutMs: number;
}

const ignore = (): void => undefined;

const notRead = (): Error => new Error('Not read: an earlier reference could not be read');

/**
 * Wraps the reads of one dereference so their results are delivered in the
 * order they were asked for, one per turn of the event loop, while at most
 * `MAX_CONCURRENT_READS` run at a time. `$RefParser` asks in document order,
 * so the first reference that cannot be read is always the one reported,
 * whatever order the network or the disk answers in. Once one fails, or
 * `settle` is called, reads asked for later are not started.
 */
function orderedReads(limits: ReadLimits): OrderedReads {
  let tail: Promise<unknown> = Promise.resolve();
  let failed = false;
  let running = 0;
  let documents = 0;
  let bytes = 0;
  const deadline = Date.now() + limits.timeoutMs * DEREFERENCE_TIMEOUT_FACTOR;
  const pastDeadline = (): RefRefusal | undefined => {
    if (Date.now() <= deadline) return undefined;
    failed = true;
    return {
      rule: 'timeout',
      reason: `reading the referenced documents takes longer than ${limits.timeoutMs * DEREFERENCE_TIMEOUT_FACTOR} ms (ten times LoadOptions.timeout)`,
    };
  };
  const waiting: Array<() => void> = [];
  const started: Array<Promise<void>> = [];
  const startWaiting = (): void => {
    while (waiting.length > 0 && (failed || running < MAX_CONCURRENT_READS)) (waiting.shift() as () => void)();
  };
  const startWhenFree = <T>(read: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        if (failed) {
          reject(notRead());
          return;
        }
        running++;
        read()
          .then(resolve, reject)
          .finally(() => {
            running--;
            startWaiting();
          });
      });
      startWaiting();
    });
  return {
    read: <T>(read: () => Promise<T>): Promise<T> => {
      const reading = failed ? Promise.reject(notRead()) : startWhenFree(read);
      if (!failed) started.push(reading.then(ignore, ignore));
      reading.catch(ignore);
      const delivered = tail.then(() => reading);
      delivered.catch(() => {
        failed = true;
      });
      tail = delivered.then(nextTurn, nextTurn);
      return delivered;
    },
    settle: async () => {
      failed = true;
      startWaiting();
      await Promise.all(started);
    },
    admit: () => {
      if (++documents > limits.maxDocuments) {
        failed = true;
        return {
          rule: 'too-many-documents',
          reason: `the document needs more than ${limits.maxDocuments} referenced documents (refResolution.maxDocuments)`,
          allow: 'raise refResolution.maxDocuments to read them',
        };
      }
      return pastDeadline();
    },
    // Checked when a read completes too: one that ends past the deadline fails the dereference
    account: (size) => {
      if ((bytes += size) > limits.maxTotalBytes) {
        failed = true;
        return {
          rule: 'too-large',
          reason: `the referenced documents read hold more than ${limits.maxTotalBytes} bytes (refResolution.maxTotalBytes)`,
          allow: 'raise refResolution.maxTotalBytes to read them',
        };
      }
      return pastDeadline();
    },
  };
}

/** Does the schema tree contain an array without maxItems? Cycle-safe. */
function hasUnboundedArray(node: unknown, seen = new Set<unknown>()): boolean {
  /* c8 ignore next -- seen-guard is defensive: ResponseBuilder output cannot be circular */
  if (node === null || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  const record = node as Record<string, unknown>;

  const type = record['type'];
  const isArray = type === 'array' || (Array.isArray(type) && type.includes('array'));
  if (isArray && record['maxItems'] === undefined) return true;

  const children: unknown[] = [];
  const properties = record['properties'];
  if (properties && typeof properties === 'object') children.push(...Object.values(properties));
  for (const key of ['items', 'additionalProperties', 'contentSchema']) {
    const value = record[key];
    if (value && typeof value === 'object') children.push(value);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    if (Array.isArray(record[key])) children.push(...(record[key] as unknown[]));
  }
  return children.some((child) => hasUnboundedArray(child, seen));
}

/**
 * The schemas of the success responses in an output schema as `ResponseBuilder`
 * makes it: that of one response, or the `anyOf` of several. `statuses`: the
 * status of each, in its order. `default` (0) counts: it is there only when no
 * other response is described.
 */
function successSchemas(outputSchema: JsonSchema, statuses: ResponseStatus[]): JsonSchema[] {
  const responses = statuses.length === 1 ? [outputSchema] : outputSchema.anyOf!;
  return responses.filter((_, index) => isSuccessStatus(statuses[index]) || statuses[index] === 0);
}

/**
 * Compute response-shaping hints; undefined when there is nothing to say.
 * `outputSchema`: before the client target transforms, which move or drop its
 * responses, with the status of each. Only the successes count: a list in an
 * error is not what a call returns.
 * `streaming`: the operation has a streamed response (`responseStream`).
 */
function detectResponseHints(
  outputSchema: JsonSchema | undefined,
  statuses: ResponseStatus[],
  mapper: McpOpenAPITool['mapper'],
  inputSchema: JsonSchema,
  streaming: boolean,
): ToolMetadata['responseHints'] {
  // A whole-query parameter's key is not sent, so it never names a pagination control
  const paginationParams = paginationParameters(
    mapper
      .filter((m) => m.type === 'query' && !m.security && !m.wholeQuery)
      .map((m) => ({ name: m.key, schema: ownProperty(inputSchema.properties, m.inputKey) })),
  );
  const unboundedArray =
    outputSchema !== undefined &&
    successSchemas(outputSchema, statuses).some((response) => hasUnboundedArray(response));

  if (!unboundedArray && paginationParams.length === 0 && !streaming) return undefined;

  return {
    ...(unboundedArray && { unboundedArray: true }),
    ...(paginationParams.length > 0 && { paginationParams }),
    ...(unboundedArray && paginationParams.length === 0 && { largeResponseRisk: true }),
    ...(streaming && { streaming: true }),
  };
}

/**
 * Whether a schema allows only JSON numbers, booleans and `null`: its
 * `type` is one of `number`, `integer`, `boolean`, `null`, or a list of
 * them. Without a `type` (or for `true`) anything is allowed; `false`
 * allows nothing, so nothing a cookie cannot carry.
 */
function onlyScalarJson(schema: unknown): boolean {
  if (schema === false) return true;
  const type = ownProperty(schema, 'type');
  const types: unknown[] | undefined = typeof type === 'string' ? [type] : Array.isArray(type) ? type : undefined;
  return (
    types !== undefined &&
    types.length > 0 &&
    types.every((t) => t === 'number' || t === 'integer' || t === 'boolean' || t === 'null')
  );
}

/** An object with each of its values replaced by what `read` gives; any other value as it is */
function withValuesRead<T>(map: T, read: (value: unknown) => unknown): T {
  if (!isSpecObject(map)) return map;
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map)) setOwnProperty(values, key, read(value));
  return values as T;
}

/**
 * The description of a request body whose properties are the inputs, which no
 * input can carry; `undefined` for a body that is one input (it is on that
 * input) and for one the tool does not take.
 */
function splitBodyDescription(operation: OperationObject, mapper: ParameterMapper[]): string | undefined {
  if (!mapper.some((entry) => entry.type === 'body' && !entry.wholeBody)) return undefined;
  const description = ownProperty(operation.requestBody, 'description');
  return typeof description === 'string' ? description.trim() : undefined;
}

/**
 * Assemble the tool description per the configured strategy.
 * `bodyDescription` is what `splitBodyDescription` gives: only `full` has it.
 */
function composeDescription(
  operation: OperationObject,
  method: string,
  pathStr: string,
  strategy: 'summaryOnly' | 'descriptionOnly' | 'combined' | 'full',
  bodyDescription?: string,
): string {
  // The method as sent: a standard one upper-cased, an additional one as written
  const fallback = `${wireMethod(method)} ${pathStr}`;
  const summary = textOf(operation.summary)?.trim();
  const description = textOf(operation.description)?.trim();

  switch (strategy) {
    case 'descriptionOnly':
      return description || summary || fallback;
    case 'combined':
      if (summary && description && summary !== description) {
        return `${summary}\n\n${description}`;
      }
      return summary || description || fallback;
    case 'full': {
      const parts: string[] = [];
      if (summary) parts.push(summary);
      if (description && description !== summary) parts.push(description);
      if (bodyDescription && bodyDescription !== summary && bodyDescription !== description) {
        parts.push(`Request body: ${bodyDescription}`);
      }
      if (operation.operationId) parts.push(`Operation: ${operation.operationId}`);
      parts.push(fallback);
      return parts.join('\n\n');
    }
    default:
      return summary || description || fallback;
  }
}

/** Names of an object schema's properties, capped for prose use. */
function propertyNames(schema: Record<string, unknown>, cap = 8): string {
  const properties = schema['properties'];
  /* c8 ignore next -- callers verify properties exist before delegating here */
  if (!properties || typeof properties !== 'object') return '';
  const names = Object.keys(properties);
  const listed = names.slice(0, cap).join(', ');
  return names.length > cap ? `${listed}, …` : listed;
}

/**
 * One-line summary of an output schema for description appending: top-level
 * shape plus field names, never the full schema.
 */
function summarizeOutputSchema(schema: JsonSchema): string | undefined {
  const record = schema as Record<string, unknown>;

  // The union ResponseBuilder makes of several responses
  const variants = record['anyOf'];
  if (Array.isArray(variants) && variants.length > 0) {
    const first = variants[0];
    /* c8 ignore next 2 -- ResponseBuilder variants are always objects; guard for hand-built schemas */
    const firstSummary =
      first && typeof first === 'object' ? summarizeOutputSchema(first as JsonSchema) : undefined;
    return firstSummary ? `${firstSummary} (${variants.length} response variants)` : undefined;
  }

  const type = record['type'];
  if (type === 'object' || (type === undefined && record['properties'])) {
    const names = propertyNames(record);
    return names ? `object with fields: ${names}` : 'object';
  }
  if (type === 'array') {
    const items = record['items'];
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      const itemRecord = items as Record<string, unknown>;
      if (itemRecord['type'] === 'object' || itemRecord['properties']) {
        const names = propertyNames(itemRecord);
        return names ? `array of objects with fields: ${names}` : 'array of objects';
      }
      if (typeof itemRecord['type'] === 'string') {
        return `array of ${itemRecord['type']}`;
      }
    }
    return 'array';
  }
  if (typeof type === 'string' && type !== 'null') {
    return type;
  }
  // type 'null' (a no-content response) or no recognizable shape: say nothing
  return undefined;
}

/**
 * Whether `path` matches `glob`: `*` matches within one path segment, `**` across segments, `?` one character
 * other than `/`. Every glob position is followed at once, so the time is at most glob x path (no backtracking).
 */
function matchesGlob(glob: string, path: string): boolean {
  const tokens = Array.from(glob.matchAll(/\*\*|[\s\S]/g), ([token]) => token);
  // A star also matches nothing; a Set visits what is added while it is iterated
  const withEmptyStars = (positions: Set<number>): Set<number> => {
    for (const position of positions) if (tokens[position]?.startsWith('*')) positions.add(position + 1);
    return positions;
  };
  let positions = withEmptyStars(new Set([0]));
  for (let index = 0; index < path.length && positions.size > 0; index++) {
    const character = path[index];
    const next = new Set<number>();
    for (const position of positions) {
      const token = tokens[position];
      if (token === '**' || (token === '*' && character !== '/')) next.add(position);
      else if (token === character || (token === '?' && character !== '/')) next.add(position + 1);
    }
    positions = withEmptyStars(next);
  }
  return positions.has(tokens.length);
}

/** One UTF-8 character as its escapes, or an ASCII character a URL parser escapes in a path, but for `{` and `}` */
const ESCAPED_CHARACTER =
  /%[CD][0-9A-F]%[89AB][0-9A-F]|%E[0-9A-F](?:%[89AB][0-9A-F]){2}|%F[0-4](?:%[89AB][0-9A-F]){3}|%(?:20|22|3C|3E|5E|60)/g;

/**
 * A path key or a glob as the two are compared: what a client sends alike is alike. `%61` is `a`, `%C3%A4` is `ä`,
 * `%20` a space, and any other escape is upper-cased.
 */
function comparablePath(text: string): string {
  return normalizeEscapes(text).replace(ESCAPED_CHARACTER, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

/** Whether a glob matches one of the forms of a path key */
function matchesAnyGlob(forms: string[], globs: string[]): boolean {
  const paths = [...new Set(forms.map(comparablePath))];
  return globs.some((glob) => {
    const comparable = comparablePath(glob);
    return paths.some((path) => matchesGlob(comparable, path));
  });
}

/**
 * Whether the path globs of the options select a path. A key can hold what is no part of the path (a query, a
 * fragment, a tab): `includePaths` takes it as written, while `excludePaths` also takes the path a request is sent to, so
 * that `/admin` leaves out `/admin?all=1` and `/admin#x` too.
 */
function matchesPathFilters(path: string, { includePaths, excludePaths }: GenerateOptions): boolean {
  return (
    (!includePaths || matchesAnyGlob([path], includePaths)) &&
    !(excludePaths && matchesAnyGlob([path, readPathKey(path).path], excludePaths))
  );
}

/**
 * Trim leading/trailing underscores without regex — `/_+$/`-style trailing
 * repetition is polynomial on adversarial inputs (CodeQL js/polynomial-redos),
 * and tool names derive from uncontrolled spec data.
 */
/**
 * Map the document's `info['x-logo']` (Redoc convention: a URL string or an
 * object with `url`) to a single tool icon.
 */
function iconsFromInfoLogo(info: unknown): ToolIcon[] | undefined {
  if (!info || typeof info !== 'object') {
    return undefined;
  }
  const logo = (info as WithExtensions)['x-logo'];
  let src: string | undefined;
  if (typeof logo === 'string') {
    src = logo;
  } else if (logo && typeof logo === 'object' && !Array.isArray(logo)) {
    const url = (logo as Record<string, unknown>)['url'];
    if (typeof url === 'string') {
      src = url;
    }
  }
  // Same scheme contract as extension icons (https:/data: only)
  if (src !== undefined && isAllowedIconSrc(src)) {
    return [{ src }];
  }
  return undefined;
}

function trimUnderscores(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '_') start++;
  while (end > start && value[end - 1] === '_') end--;
  return value.slice(start, end);
}

/**
 * 32-bit FNV-1a hash rendered as 8 hex chars. Used for stable, content-derived
 * name suffixes (no Node `crypto` dependency, so V8-isolate runtimes work).
 */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** `GenerateOptions.maxToolNameLength`: the default unless it is a number of at least 1 */
export function maxToolNameLength(value: unknown): number {
  return typeof value === 'number' && value >= 1 ? value : DEFAULT_MAX_TOOL_NAME_LENGTH;
}

/**
 * `name` with a hash of `seed` appended, reseeded (`seed#`) while the result is in `usedNames`; `undefined`
 * after `MAX_NAME_DEDUP_ATTEMPTS`, since a tiny `maxLength` (1 leaves 16 hex names) can exhaust the name space.
 */
export function dedupedToolName(
  name: string,
  seed: string,
  maxLength: number,
  usedNames: ReadonlySet<string>,
): string | undefined {
  for (let attempt = 0, attemptSeed = seed; attempt < MAX_NAME_DEDUP_ATTEMPTS; attempt++, attemptSeed += '#') {
    const deduped = normalizeToolName(`${name}_${fnv1aHex(attemptSeed)}`, maxLength, attemptSeed);
    if (!usedNames.has(deduped)) return deduped;
  }
  return undefined;
}

/**
 * Sanitize and cap a tool name per MCP rules: only `[A-Za-z0-9_.-]`, 1-128
 * chars. Invalid characters become underscores (collapsed); names longer than
 * `maxLength` are truncated with a hash suffix derived from the FULL original
 * name, keeping truncated names unique and stable across regenerations.
 * `fallbackSeed` names the operation (method + path) when sanitization leaves
 * nothing usable.
 */
export function normalizeToolName(raw: string, maxLength: number, fallbackSeed: string): string {
  // Hash the RAW name, not the sanitized one: two raws differing only in
  // invalid characters must not collapse to the same truncation suffix.
  let hashSeed = raw;
  let name = trimUnderscores(raw.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/_+/g, '_'));

  if (name.length === 0) {
    hashSeed = fallbackSeed;
    name = `tool_${fnv1aHex(fallbackSeed)}`;
  }

  const cap = Math.min(Math.max(1, maxLength), MCP_MAX_TOOL_NAME_LENGTH);
  if (name.length > cap) {
    // 9 = '_' + 8-char hash. Below that there is no room for a readable base.
    if (cap >= 13) {
      name = `${name.slice(0, cap - 9)}_${fnv1aHex(hashSeed)}`;
    } else {
      name = fnv1aHex(hashSeed).slice(0, cap);
    }
  }

  return name;
}

/**
 * Main class for generating MCP tools from OpenAPI specifications
 */
export class OpenAPIToolGenerator {
  /** The document as loaded, after overlays */
  private document: OpenAPIDocument;
  /** `document` dereferenced, still in its declared version (Swagger 2.0 included) */
  private dereferencedDocument?: OpenAPIDocument;
  /**
   * Swagger 2.0 only: `dereferencedDocument` converted to OpenAPI 3.0
   * (`upgradeSwagger2`), the document generation and lint read
   */
  private upgradedDocument?: OpenAPIDocument;
  /** The document declares Swagger 2.0: it is converted to OpenAPI 3.0 once dereferenced */
  private readonly swagger: boolean;
  /** The dereference in progress, so concurrent callers share one (and its fetches) */
  private dereferencing?: Promise<void>;
  private options: Required<Omit<LoadOptions, 'overlays' | 'documentUri'>> & Pick<LoadOptions, 'overlays'>;
  /** The version the document declares, read once after overlays apply */
  private readonly specVersion: SpecVersionInfo;
  /**
   * The document's URIs (retrieval URI, `$self`), read once after overlays
   * apply; `undefined` when it has none, and then references resolve as in
   * earlier releases (relative ones against the working directory)
   */
  private readonly documentBase?: DocumentBase;
  /** The operation fields read: those the declared version defines (`resolveOperationLayout`) */
  private readonly operationLayout: OperationLayout;
  /** Validation of the (dereferenced) document: the document never changes after load, so it runs once */
  private validation?: Promise<ValidationResult>;
  /** Whether a schema of the document can bring a name into a tool, once that is known (`holdsSchemaNames`) */
  private schemaNames?: boolean;
  /** What converting the document's schemas found out about them, kept for all tools */
  private readonly conversionMemory: ConversionMemory = { readings: new WeakMap(), tooLarge: new WeakMap() };
  /** Whether the findings on the document's schemas are recorded, with `validate: false` (validation finds them itself) */
  private schemasRead = false;
  /** Diagnostics in the order first noticed, keyed by `diagnosticKey`; at most `MAX_DIAGNOSTICS` */
  private readonly diagnostics = new Map<string, SpecDiagnostic>();
  /** The keys of the `info` entries of `diagnostics`, in the order recorded: a warning can take the last one's place */
  private readonly infoKeys: string[] = [];
  /** Findings not recorded because the list was full, by severity */
  private readonly dropped = { warning: 0, info: 0 };
  /** Keys of the findings counted in `dropped`, so one found again is not counted twice (bounded) */
  private readonly droppedKeys = new Set<string>();
  /** Swagger 2.0: the source index of each entry of a converted `parameters` list (`upgradeSwagger2`) */
  private parameterIndexes?: WeakMap<object, readonly number[]>;
  /** Swagger 2.0: why the document could not be converted, once that is known */
  private upgradeError?: ParseError;
  /** What `apiKeyHeaders` found: the document never changes after load */
  private apiKeyHeaderNames?: ReadonlySet<string>;
  /** With `dereference: false`: what a Reference Object of the document names (`readReference`) */
  private readonly localReference: ReturnType<typeof localReferenceReader>;
  /** With `dereference: false`: each path item with the references of its parameters read */
  private readonly readPathItems = new WeakMap<object, PathItemObject>();
  /** Paths (`pathKey`) whose Path Item diagnostics are recorded */
  private readonly walkedPaths = new Set<string>();

  /**
   * Private constructor - use static factory methods to create instances.
   * `retrievalUri` is where the factory read the document (absolute, without
   * user information or fragment); `LoadOptions.documentUri` replaces it.
   */
  private constructor(document: OpenAPIDocument, rawOptions: LoadOptions = {}, retrievalUri?: string) {
    if (!isSpecObject(document)) {
      throw new ParseError(`An OpenAPI document must be an object, found ${describeValue(document)}`);
    }
    this.document = document;
    const options = applySecureDefaults(rawOptions);
    // Checked before anything else: a bad option fails the load, whatever the document
    const documentUri = options.documentUri === undefined ? retrievalUri : parseDocumentUri(options.documentUri);
    this.options = {
      dereference: options.dereference ?? true,
      baseUrl: options.baseUrl ?? '',
      headers: options.headers ?? {},
      timeout: options.timeout ?? 30000,
      validate: options.validate ?? true,
      followRedirects: options.followRedirects ?? true,
      refResolution: options.refResolution ?? {},
      secureDefaults: options.secureDefaults ?? false,
      overlays: options.overlays,
    };

    // Overlays apply EAGERLY (they are synchronous): validate(), lint(),
    // getDocument(), and generation must all agree on one curated document —
    // a lazily-applied overlay would make a getter's result depend on which
    // other method ran first.
    if (this.options.overlays) {
      const overlays = Array.isArray(this.options.overlays) ? this.options.overlays : [this.options.overlays];
      for (const [index, overlay] of overlays.entries()) {
        const { document: patched, unmatched } = applyOverlayActions(this.document, overlay);
        this.document = patched;
        for (const action of unmatched) this.addDiagnostic(unmatchedOverlayAction(overlay, index, action));
      }
    }

    // The declared version: its warnings (a newer 3.x minor, conflicting
    // version fields), and why it cannot be processed if it cannot — an error
    // when validation runs, a warning to read when `validate: false` skips it
    this.specVersion = detectSpecVersion(this.document);
    this.swagger = this.specVersion.family === '2.0';
    this.operationLayout = resolveOperationLayout(this.specVersion);
    for (const diagnostic of this.specVersion.diagnostics) this.addDiagnostic(diagnostic);
    const problem = versionError(this.specVersion);
    if (problem !== undefined) this.addDiagnostic(fromValidationWarning(problem));

    // The base URI: `$self` (3.2+) resolved against the retrieval URI, or the
    // retrieval URI; why `$self` is not used, when it is not
    const base = resolveDocumentBase(this.document, this.specVersion, documentUri);
    this.documentBase = base.base;
    this.localReference = localReferenceReader(this.document, base.base);
    for (const diagnostic of base.diagnostics) this.addDiagnostic(diagnostic);
  }

  /**
   * Records a diagnostic once: a finding reported twice (by the validator and
   * again while generating, or once per tool for a document-level value) is
   * kept at its first position. Past `MAX_DIAGNOSTICS`, new findings are
   * dropped and `getDiagnostics()` ends with `DIAGNOSTICS_TRUNCATED`.
   */
  private addDiagnostic(diagnostic: SpecDiagnostic): void {
    const key = diagnosticKey(diagnostic);
    if (this.diagnostics.has(key)) return;
    if (this.diagnostics.size >= MAX_DIAGNOSTICS) {
      // Full: a warning takes the place of the latest info, if there is one; an info is not recorded
      const evicted = diagnostic.severity === 'info' ? undefined : this.infoKeys.pop();
      if (evicted === undefined) {
        this.countDropped(key, diagnostic.severity);
        return;
      }
      this.countDropped(evicted, 'info');
      this.diagnostics.delete(evicted);
    }
    // For Swagger 2.0, which of its two documents `path` points into (the 2.0 one unless the caller says otherwise)
    const entry = { ...diagnostic };
    if (this.swagger && entry.path !== undefined) entry.document ??= 'source';
    this.diagnostics.set(key, entry);
    if (entry.severity === 'info') this.infoKeys.push(key);
  }

  /** Counts a finding left out of the full list, once per finding as far as `MAX_DROPPED_KEYS` allows. */
  private countDropped(key: string, severity: SpecDiagnostic['severity']): void {
    if (this.droppedKeys.has(key)) return;
    if (this.droppedKeys.size < MAX_DROPPED_KEYS) this.droppedKeys.add(key);
    this.dropped[severity]++;
  }

  /**
   * What the generator noticed about the document without failing, in the
   * order first noticed, each finding once (`DIAGNOSTIC_CODES` lists every
   * code). It grows as the generator works:
   *
   * 1. at load: each action of `LoadOptions.overlays` whose target matched
   *    nothing (`OVERLAY_TARGET_UNMATCHED`, without a `path`), the declared
   *    version (`NEWER_OPENAPI_VERSION` for a 3.x minor newer than 3.2,
   *    `CONFLICTING_VERSION_FIELDS`, and
   *    `INVALID_OPENAPI_VERSION` / `MISSING_OPENAPI_VERSION` for a version that
   *    validation rejects — useful with `validate: false`), and why `$self`
   *    is not used when it is present and ignored (`INVALID_SELF`,
   *    `REFUSED_SELF`, `UNRESOLVABLE_SELF`, or
   *    `FEATURE_NEWER_THAN_DECLARED_VERSION` in a 3.0 or 3.1 document), and
   *    `BASE_URI_TOO_LONG` when the URI the document was retrieved from is
   *    too long to be used;
   * 2. at the first generation with validation on: the validator's warnings
   *    (`NO_OPERATION_ID`, `NO_SERVERS`, `FEATURE_NEWER_THAN_DECLARED_VERSION`,
   *    `INVALID_SCHEMA`, ...; with validation off, at the first generation or
   *    `lint()`, only those that say what a tool leaves out or a request
   *    cannot be built from: `INVALID_SCHEMA`, and `INVALID_SERVER_URL` for
   *    the servers of the document), and a `RECURSIVE_SCHEMA` for each schema
   *    that contains itself, an info that `validate()` does not list.
   *    Validation errors never reach it: they throw `ParseError`.
   *    Validation runs once per generator and is not re-run if the document
   *    returned by `getDocument()` is changed;
   * 2b. for a Swagger 2.0 document, at the first generation or `lint()`
   *    (after validation): what its conversion to OpenAPI 3.0 could not
   *    carry over exactly, with the `SWAGGER_*` codes (`upgradeSwagger2`), and
   *    a `FEATURE_NEWER_THAN_DECLARED_VERSION` for a `trace`, `query` or
   *    `additionalOperations` field, which Swagger 2.0 does not have. Their
   *    `path` points into the 2.0 document as written;
   * 3. while generating — `generateTools()` for every path, `generateTool()`
   *    (and Arazzo steps, which use it) for the path item and operation it
   *    builds:
   *    - the operation walker's findings, each a value generation ignores
   *      (`PATH_ITEM_NOT_OBJECT`, `OPERATION_NOT_OBJECT`,
   *      `ADDITIONAL_OPERATIONS_NOT_OBJECT`, `INVALID_METHOD_TOKEN`,
   *      `DUPLICATE_FIXED_METHOD`, `METHOD_CASE_VARIANT`, `REFUSED_METHOD`);
   *    - `FEATURE_NEWER_THAN_DECLARED_VERSION` for a `query` operation or
   *      `additionalOperations` in a document declaring 3.0 or 3.1: they are
   *      read only from 3.2 on, so they make no tool;
   *    - `UNRESOLVED_SECURITY_SCHEME` / `INVALID_SECURITY_REQUIREMENT`: a
   *      Security Requirement that cannot be satisfied (it names a scheme
   *      `components.securitySchemes` does not define, or by URI a scheme
   *      that is not one of this document's, or it is not an object) is
   *      dropped; when every requirement of an operation is dropped,
   *      `UNSATISFIABLE_SECURITY` and the operation makes no tool. One whose
   *      scopes, or whose `http` scheme's `scheme`, cannot be read
   *      (`INVALID_SECURITY_REQUIREMENT`) makes no tool, whatever other
   *      requirements the operation has;
   *    - `UNSUPPORTED_PARAMETER_LOCATION`: an operation has a parameter in a
   *      location the generator does not map (a Swagger-style `body`, a
   *      missing `in`); the operation makes no tool;
   *    - `MULTIPLE_QUERYSTRING_PARAMETERS`, `QUERYSTRING_WITH_QUERY_PARAMETERS`,
   *      `QUERYSTRING_PARAMETER_WITHOUT_CONTENT`: an operation's parameters
   *      break an OpenAPI 3.2 querystring rule the validator rejects (seen
   *      with `validate: false`); the operation makes no tool;
   *    - `DUPLICATE_PARAMETER`: a parameter list repeats a `name` and `in`; the
   *      last one is used. `INVALID_PARAMETER_CONTENT`: a parameter's
   *      `content` cannot be read as defined (not exactly one media type,
   *      next to `schema`, a media type that is not an object or is an
   *      unresolved reference, `itemSchema`). Both are also validator
   *      warnings (but for the unresolved reference);
   *    - `COOKIE_CONTENT_NOT_SENDABLE`, `QUERYSTRING_WITH_QUERY_CREDENTIAL`:
   *      the tool is made, but some calls cannot be built (a JSON cookie
   *      value other than a number, boolean or null; a credential in the
   *      query next to a whole query string that is not form-encoded);
   *    - `INVALID_SERVER_URL`: a server URL has a query or a fragment, where
   *      the path of an operation has no place: `buildHttpRequest` refuses
   *      it, and needs a `baseUrl` without one (none is recorded with
   *      `LoadOptions.baseUrl`). `PATH_FRAGMENT_IGNORED`: a
   *      path has a fragment, which a request never sends. Both are also
   *      validator warnings;
   *    - `UNSUPPORTED_STREAMING_REQUEST_BODY`: a request body declares only
   *      `itemSchema` (a streamed upload); the tool takes no body input;
   *    - `INVALID_FIELD_TYPE`: a field has another type than the
   *      specification gives it. The tool is made without it (an operation's
   *      `operationId`, `summary`, `description` or a response, a `scheme`
   *      of an `http` security scheme that is `0` or `false`) or with what
   *      can be read of it (the operation's `tags`, the scopes of a Security
   *      Requirement), and without a body input for a `requestBody` or its
   *      `content`; for the `parameters` of an operation or a path item
   *      it makes no tool, unless they hold nothing (`null`, `0`, `false`,
   *      `''`, `{}`: read as absent), and for `paths` there are none.
   *
   * At most `MAX_DIAGNOSTICS` entries are kept, warnings in preference to
   * infos: once the list is full, a new warning takes the place of the most
   * recently recorded info (while there is one) and a new info is not
   * recorded. So the list holds every warning found while there was room,
   * and the infos that still fit, each in the order found. One final
   * `DIAGNOSTICS_TRUNCATED` entry then says how many warnings and infos were
   * not recorded. Every severity is `warning`, except Swagger 2.0 conversion
   * notes that change nothing a tool does (`SWAGGER_UNKNOWN_FIELD`,
   * `SWAGGER_ASSUMED_MEDIA_TYPE`, ...) and `RECURSIVE_SCHEMA`, which a
   * correct document can have: these are `info`.
   *
   * For a Swagger 2.0 document every entry with a `path` has `document`:
   * `'source'` when `path` points into the 2.0 document as written, which
   * every finding about a construct that exists there does (generation
   * findings about a parameter name its index in the 2.0 list, not in the
   * converted one), and `'converted'` for a construct only the conversion
   * has (its request body); no finding of this release points there for a
   * converted document. Other documents never set `document`.
   *
   * `path` comes in two forms, like `ValidationErrorDetail.path`: a
   * forwarded validator warning whose code predates OpenAPI 3.2 support
   * (`NO_OPERATION_ID`, `NO_OPERATIONS`) keeps its historical form, the path
   * key unescaped (`/paths//pets/get/operationId`); every other diagnostic
   * carries an RFC 6901 JSON Pointer (`/paths/~1pets/get`), whose segments
   * are escaped for display and capped, so a capped one does not resolve.
   *
   * Returns a copy.
   */
  getDiagnostics(): SpecDiagnostic[] {
    const diagnostics = [...this.diagnostics.values()].map((diagnostic) => ({ ...diagnostic }));
    const { warning, info } = this.dropped;
    if (warning + info > 0) {
      diagnostics.push({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.DIAGNOSTICS_TRUNCATED,
        message:
          `Only ${MAX_DIAGNOSTICS} diagnostics are kept, warnings in preference to infos; ${warning} ` +
          `${warning === 1 ? 'warning' : 'warnings'} and ${info} ${info === 1 ? 'info' : 'infos'} were not recorded`,
      });
    }
    return diagnostics;
  }

  /**
   * The OpenAPI version the document declares (read after overlays), as
   * `detectSpecVersion` reports it: its `status` (`supported`,
   * `newer-minor`, `unsupported`, `malformed`, `missing`), the declared
   * value, and the `family` (`2.0`, `3.0`, `3.1`, `3.2`) whose rules the
   * validator applies, `undefined` when the version cannot be processed. A
   * Swagger 2.0 document reports `{ status: 'supported', field: 'swagger',
   * family: '2.0' }` before and after its conversion to OpenAPI 3.0.
   * Returns a copy.
   */
  getSpecVersion(): SpecVersionInfo {
    return { ...this.specVersion, diagnostics: this.specVersion.diagnostics.map((diagnostic) => ({ ...diagnostic })) };
  }

  /**
   * Create generator from a URL. The document's base URI (what relative
   * `$ref`s resolve against) is the URL it was finally read from, after
   * redirects, without user information or fragment: `LoadOptions.headers`
   * and credentials in `url` are used for the spec itself only, never for a
   * `$ref`.
   */
  static async fromURL(url: string, rawOptions: LoadOptions = {}): Promise<OpenAPIToolGenerator> {
    const options = applySecureDefaults(rawOptions);
    try {
      // A bad option fails before anything is fetched
      if (options.documentUri !== undefined) parseDocumentUri(options.documentUri);
      // SECURITY: validate the spec URL — and every redirect hop — against the
      // SSRF guard before fetching (resolves DNS and rejects internal targets),
      // instead of letting the HTTP client follow 3xx blindly. See ssrf.ts.
      const { response, url: finalUrl } = await safeFetchWithFinalUrl(url, {
        headers: options.headers,
        timeoutMs: options.timeout ?? 30000,
        followRedirects: options.followRedirects ?? true,
        ssrf: normalizeSsrfOptions(options.refResolution),
      });

      if (!response.ok) {
        // The server chooses the text, and a terminal can obey what is in it
        const answer = `${response.status} ${messageText(response.statusText, REF_TEXT_MAX_LENGTH)}`;
        throw new LoadError(`Failed to fetch OpenAPI spec from URL: ${answer}`, {
          url: shownUrl(url),
          status: response.status,
        });
      }

      const contentType = response.headers.get('content-type') || '';
      const text = await response.text();

      let document: OpenAPIDocument;
      if (contentType.includes('yaml') || contentType.includes('yml') || url.match(/\.ya?ml$/i)) {
        document = parseYamlText(text) as OpenAPIDocument;
      } else {
        document = JSON.parse(text);
      }

      return new OpenAPIToolGenerator(document, options, retrievalUriOf(finalUrl));
    } catch (error: unknown) {
      if (error instanceof LoadError || error instanceof OverlayError) {
        throw error;
      }
      throw new LoadError(`Failed to load OpenAPI spec from URL: ${parserMessage(error)}`, {
        url: shownUrl(url),
        originalError: error,
      });
    }
  }

  /**
   * Create generator from a file path. The document's base URI (what
   * relative `$ref`s resolve against) is the file's `file:` URL, so they
   * resolve next to the file, whatever the working directory and whatever
   * `$self` says. Reading them still needs `file` in
   * `refResolution.allowedProtocols`, which allows any local file the
   * process can read: references are not confined to the file's folder.
   */
  static async fromFile(filePath: string, options: LoadOptions = {}): Promise<OpenAPIToolGenerator> {
    try {
      // A bad option fails before anything is read
      if (options?.documentUri !== undefined) parseDocumentUri(options.documentUri);
      // Lazy-load Node builtins so the module is importable off-Node (Workers).
      const [path, fs, url] = await Promise.all([import('path'), import('fs/promises'), import('url')]);
      /* c8 ignore next -- both branches tested but V8 source-map misaligns ternary */
      const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
      const content = await fs.readFile(absolutePath, 'utf-8');
      const ext = path.extname(filePath).toLowerCase();

      let document: OpenAPIDocument;
      if (ext === '.yaml' || ext === '.yml') {
        document = parseYamlText(content) as OpenAPIDocument;
      } else if (ext === '.json') {
        document = JSON.parse(content);
      } else {
        // Try to parse as JSON first, then YAML
        try {
          document = JSON.parse(content);
        } catch {
          document = parseYamlText(content) as OpenAPIDocument;
        }
      }

      return new OpenAPIToolGenerator(document, options, url.pathToFileURL(absolutePath).href);
    } catch (error: unknown) {
      if (error instanceof OverlayError || error instanceof LoadError) {
        throw error;
      }
      throw new LoadError(`Failed to load OpenAPI spec from file: ${parserMessage(error)}`, {
        filePath,
        originalError: error,
      });
    }
  }

  /**
   * Create generator from a YAML string
   */
  static async fromYAML(yamlString: string, options: LoadOptions = {}): Promise<OpenAPIToolGenerator> {
    try {
      const document = parseYamlText(yamlString) as OpenAPIDocument;
      return new OpenAPIToolGenerator(document, options);
    } catch (error: unknown) {
      // An overlay or `documentUri` problem is not a YAML one
      if (error instanceof OverlayError || error instanceof LoadError) {
        throw error;
      }
      throw new ParseError(`Failed to parse YAML: ${parserMessage(error)}`, {
        originalError: error,
      });
    }
  }

  /**
   * Create generator from a JSON object. The object is copied as JSON (so
   * later changes to it do not reach the generator); one that cannot be
   * copied throws a `ParseError`: nested too deeply for `JSON.stringify`
   * (maximum call stack size exceeded), containing itself, or holding a
   * value JSON has no form for (a `BigInt`).
   */
  static async fromJSON(json: object, options: LoadOptions = {}): Promise<OpenAPIToolGenerator> {
    let document: OpenAPIDocument;
    try {
      assertBoundedExpansion(json);
      document = JSON.parse(JSON.stringify(json));
    } catch (error: unknown) {
      // JSON throws an Error for each: a RangeError for the call stack (or a text too long), a TypeError, ...
      const message = String((error as Error).message);
      const detail =
        error instanceof RangeError && /call stack/i.test(message)
          ? 'it is nested too deeply to copy (maximum call stack size exceeded)'
          : messageText(message, DEREFERENCE_ERROR_MAX_LENGTH);
      throw new ParseError(`Failed to read the JSON document: ${detail}`, { originalError: error });
    }
    return new OpenAPIToolGenerator(document, options);
  }

  /**
   * Get the OpenAPI document: dereferenced once generation or linting has
   * run (or `validate()`, for a document that references other documents),
   * as loaded (after overlays) before that. It is the generator's own
   * object, not a copy. Validation runs once per generator, so changing this
   * document afterwards is not re-validated, and neither the declared
   * version (`getSpecVersion()`) nor `getDiagnostics()` is recomputed.
   *
   * A Swagger 2.0 document has a third state: once generation or linting
   * has run, this is the OpenAPI 3.0 document it was converted to
   * (`openapi: "3.0.3"`, see `upgradeSwagger2`), which is what tools are
   * generated from; before that it is the 2.0 document as loaded or (after
   * `validate()` read the documents it references) dereferenced.
   * `getSpecVersion()` keeps reporting the declared Swagger 2.0.
   */
  getDocument(): OpenAPIDocument {
    return this.upgradedDocument ?? this.dereferencedDocument ?? this.document;
  }

  /** The document in its declared version, as generation reads it: dereferenced, or with `dereference: false` as loaded */
  private declaredDocument(): OpenAPIDocument {
    return this.dereferencedDocument ?? this.loadedDocument();
  }

  /** With `dereference: false`: the document as loaded, for validation, knowing how its references are read */
  private loadedDocument(): OpenAPIDocument {
    const document = { ...this.document };
    const follow = referenceFollower(this.documentBase, true);
    recordWrittenDocument(document, { document: this.document, follow, keepsReferences: true });
    return document;
  }

  /** `document`, or a `ParseError` when its operations share so much that reading it for each one could take minutes */
  private bounded(document: OpenAPIDocument, generating: boolean, maxSchemaNodes?: number): OpenAPIDocument {
    assertBoundedOperations(document, this.operationLayout, this.readReference, generating, maxSchemaNodes);
    return document;
  }

  /** Validates `document`. With `LoadOptions.baseUrl` no request goes to its servers, so their URLs give no warning */
  private validated(document: OpenAPIDocument): Promise<ValidationResult> {
    return new Validator()['validateFor'](this.bounded(document, false), !this.options.baseUrl);
  }

  /**
   * `DEREFERENCE_REQUIRED`: a Swagger 2.0 document loaded with
   * `dereference: false`, which the converter cannot read. The one error of
   * `validate()`, and `context.errors` of the `ParseError` of generation and
   * lint.
   */
  private dereferenceRequired(): ValidationErrorDetail {
    return {
      message:
        'A Swagger 2.0 document needs LoadOptions.dereference: true (the default): it is converted to OpenAPI 3.0 ' +
        'once its $refs are resolved. To read no other document, keep dereferencing on and set secureDefaults: ' +
        'true (or refResolution.allowedProtocols: [])',
      path: '/swagger',
      code: DIAGNOSTIC_CODES.DEREFERENCE_REQUIRED,
    };
  }

  /**
   * Validate the document with the rules of the version it declares.
   *
   * The document is validated as generation reads it: with `dereference` on
   * (the default), it is dereferenced first and the result is validated, so
   * the two agree on whether it is valid, and list the same errors. A mistake
   * in a component is an error of each operation that refers to it, at the
   * place of the reference; one in a component nothing refers to is none.
   *
   * A document whose references all start with `#` is dereferenced for this
   * call alone: nothing is read, and `getDocument()` stays as loaded. (One
   * JSON cannot copy, which generation refuses, is validated as loaded.) A
   * reference to the document's own URI is made local and needs nothing
   * read; a reference to another document is read, so `validate()` can read
   * files and make network requests, with exactly the `refResolution` gates,
   * SSRF protections and redirect rules of generation, at most once per
   * generator (generation reuses the result, and the reverse).
   *
   * A reference that cannot be read (refused by a rule, missing, not JSON or
   * YAML, a pointer that leads nowhere, ...) does not throw: the result is
   * `{ valid: false, errors: [{ code: 'UNREADABLE_REFERENCE', message, path }] }`,
   * `message` being the `ParseError` message generation throws (without its
   * `Failed to dereference OpenAPI document:` prefix), bounded and escaped,
   * and `path` the JSON Pointer of the `$ref` when it is in this document.
   * Only a document JSON cannot copy (a YAML alias that makes it contain
   * itself, or nesting deeper than JSON supports) with such a reference, and
   * a document whose operations share more than 500,000 values, still throw
   * the `ParseError`, as generation does.
   *
   * With `dereference: false` the document is validated as loaded, after
   * overlays, without reading anything, as generation validates it then.
   *
   * A Swagger 2.0 document is validated as written (dereferenced like any
   * other), with the 2.0 rules: `validate()` never converts it. Loaded with
   * `dereference: false`, which generation cannot convert, the result is
   * `{ valid: false, errors: [{ code: 'DEREFERENCE_REQUIRED', message, path: '/swagger' }] }`
   * and nothing else, as for a reference that cannot be read.
   *
   * Does not add to `getDiagnostics()`.
   */
  async validate(): Promise<ValidationResult> {
    if (this.swagger && !this.options.dereference) {
      return { valid: false, errors: [this.dereferenceRequired()] };
    }
    if (!this.options.dereference) return this.validated(this.loadedDocument());
    const references =
      this.dereferencedDocument === undefined ? OpenAPIToolGenerator.referencesIn(this.document) : 'none';
    if (references === 'external') {
      try {
        await this.dereferenceOnce();
      } catch (error: unknown) {
        if (!(error instanceof ParseError) || error.context?.['rule'] === undefined) throw error;
        const path: unknown = error.context['path'];
        return {
          valid: false,
          errors: [
            {
              message: error.message.slice(DEREFERENCE_ERROR_PREFIX.length),
              ...(typeof path === 'string' ? { path } : {}),
              code: DIAGNOSTIC_CODES.UNREADABLE_REFERENCE,
            },
          ],
        };
      }
    }
    const loaded = references === 'local' ? this.withLocalReferencesRead() : this.document;
    return this.validated(this.dereferencedDocument ?? loaded);
  }

  /**
   * For `validate()`: the document as generation reads it, when no `$ref`
   * leads out of it. A copy that is not kept, since generation has to see
   * what a caller changes in `getDocument()` until then. The document itself
   * when JSON cannot copy it.
   */
  private withLocalReferencesRead(): OpenAPIDocument {
    try {
      return this.dereferenceLocally(this.prepare());
    } catch {
      return this.document;
    }
  }

  /**
   * Lint the loaded document for agent-readiness (missing operationIds,
   * vague descriptions, unpaginated lists, oversized schemas, ...). Runs
   * after overlays and dereferencing so findings reflect what tools would
   * actually be generated from: a Swagger 2.0 document is converted first
   * and its OpenAPI 3.0 form is linted (the operations and their labels are
   * the same). Throws the `ParseError` generation throws for a 2.0 document
   * loaded with `dereference: false`.
   */
  async lint(): Promise<LintResult> {
    // Diagnostics must run on the imperfect specs they exist to diagnose:
    // overlays + dereferencing apply, but validation never gates linting.
    await this.initialize(false);
    return lintDocument(this.getDocument());
  }

  /**
   * Score how well an agent can use the tools this document makes, 0 to 100:
   * can it find each tool, fill in its inputs, understand its answer and
   * afford its size? The tools scored are the ones `generateTools(options)`
   * makes, so pass the options you generate with. Each issue says what it
   * costs and how to fix it, and `fixes` ranks them by what they gain.
   *
   * An invalid document is scored too, with at most 50, as is one with a
   * tool whose schema has a `$ref` to something outside it, which no client
   * can follow. An operation that makes no tool scores 0, with the reason.
   * Throws only the `ParseError` of a document that cannot be read, or whose
   * operations share too many values, and the `SchemaError` of
   * `maxTotalSchemaNodes`. Records the diagnostics `generateTools` records.
   */
  async score(options: GenerateOptions = {}): Promise<ScoreReport> {
    await this.initialize(false);
    // With `validate: false` the warnings stay out of `getDiagnostics()`, as in generation
    const validation = this.options.validate
      ? await this.validateOnce()
      : await this.validated(this.declaredDocument());
    return scoreOperations([...this.generateOperations(options)], validation.errors ?? [], options, this.swagger);
  }

  // NOTE: internal/private-address blocking + IPv4-mapped-IPv6 decoding now live
  // in `ssrf.ts` (`isBlockedHostname` / `isBlockedAddress` / `decodeIpv4MappedIpv6`),
  // shared by the spec-URL fetch (`fromURL`) and the `$ref` resolver below, and
  // augmented there with DNS resolution (closing the DNS-name-to-internal bypass)
  // and per-hop redirect re-validation (`safeFetch`).

  /**
   * Build $RefParser options based on refResolution configuration.
   * Defaults: allow http/https, block file://, block internal IPs.
   *
   * Which resolver reads a reference is decided as it always was: the file
   * resolver (when `file` is allowed) takes what `$RefParser` reads as a local
   * path, the http resolver takes what passes its `canRead` gate. A third
   * one, `refused`, reads nothing: it takes exactly the references neither
   * may read, to fail with an `ExternalRefError` saying which reference,
   * resolved against which base, was refused by which rule, and what would
   * allow it (instead of `$RefParser`'s "Unable to resolve $ref pointer").
   * A file or a fetch that fails becomes an `ExternalRefError` too, and every
   * read goes through `orderedReads`, so the failure reported is the first in
   * document order whatever order the reads finish in.
   *
   * A local file is read by `readLocalFile` (`$RefParser`'s file resolver
   * keeps its `canRead`); `reads` is the dereference's read queue.
   */
  private buildRefParserOptions(reads: OrderedReads): ParserOptions {
    const ordered = reads.read;
    const raw = this.options.refResolution;
    const refOpts: Omit<Required<RefResolutionOptions>, 'maxDocuments' | 'maxTotalBytes'> = {
      allowedProtocols: raw.allowedProtocols ?? ['http', 'https'],
      allowedHosts: raw.allowedHosts ?? [],
      blockedHosts: raw.blockedHosts ?? [],
      allowInternalIPs: raw.allowInternalIPs ?? false,
    };

    const allowedProtocols = new Set(refOpts.allowedProtocols);
    const hasNetworkProtocol = allowedProtocols.size > 0 &&
      !([...allowedProtocols].length === 1 && allowedProtocols.has('file'));

    // If no protocols allowed at all, disable external resolution entirely
    if (allowedProtocols.size === 0) {
      return { resolve: { external: false } } as ParserOptions;
    }

    const hasHostAllowlist = refOpts.allowedHosts.length > 0;
    // Synchronous gate: protocol, host allow-list, and literal/known
    // internal hosts. DNS names that *resolve* to internal addresses pass
    // here (canRead cannot be async) and are caught in `read` via DNS
    // resolution — closing the `127.0.0.1.nip.io` bypass for `$ref`s too.
    const canReadHttp = (file: { url: string }): boolean => {
      try {
        const parsed = new URL(file.url);
        const protocol = parsed.protocol.replace(':', '');

        // Check protocol allowlist
        if (!allowedProtocols.has(protocol)) {
          return false;
        }

        // Check host allowlist (if configured), case- and trailing-dot-insensitively
        if (hasHostAllowlist && !allowListIncludes(refOpts.allowedHosts, parsed.hostname)) {
          return false;
        }

        // Check blocked hosts (internal IPs, known internal names, etc.)
        if (isBlockedHostname(parsed.hostname, refOpts)) {
          return false;
        }

        return true;
      } catch {
        return false;
      }
    };
    const fileAllowed = allowedProtocols.has('file');
    const documentHasBase = this.documentBase?.href !== undefined;
    // Where the `$ref` is, when it is in the entry document (`$RefParser` passes its `$Refs` third). The base
    // names it by pointer; with `$id` scopes (3.1, a root `$id` or `$schema`) it names the scope, so it is the
    // entry document's first `$ref` to that document (one read serves every `$ref` to it)
    const locate = (file: RefTarget, refs: RefParserRefs | undefined): string[] | undefined => {
      const root = refs?._root$Ref;
      const hash = file.baseUrl?.indexOf('#') ?? -1;
      if (hash !== -1) {
        const inRoot = (file.baseUrl as string).slice(0, hash) === root?.path;
        return inRoot ? fragmentPointerTokens((file.baseUrl as string).slice(hash + 1)) : undefined;
      }
      const inRoot = file.baseUrl === root?.path || file.baseUrl === idScopeOf(root?.value, root?.path);
      const reference = file.reference;
      if (!inRoot || typeof reference !== 'string') return undefined;
      return findReference(root?.value, (ref) => ref.split('#', 1)[0] === reference)?.location;
    };
    const refuse = (file: RefTarget, refs: RefParserRefs | undefined, refusal: RefRefusal): never => {
      throw new ExternalRefError(file, refusal, { documentHasBase, location: locate(file, refs) });
    };
    const withinLimits = async <T>(
      file: RefTarget,
      refs: RefParserRefs | undefined,
      read: () => Promise<T>,
    ): Promise<T> => {
      const refusal = reads.admit();
      if (refusal) refuse(file, refs, refusal);
      const content = await read();
      // A file is read as bytes; a fetched document as text, counted in the UTF-8 bytes it was sent as
      const size =
        typeof content === 'string'
          ? new TextEncoder().encode(content).byteLength
          : (content as { length: number }).length;
      const overLimit = reads.account(size);
      return overLimit ? refuse(file, refs, overLimit) : content;
    };

    const resolveConfig: Record<string, unknown> = {
      external: true,
      file: fileAllowed
        ? {
            read: (file: RefTarget, _callback: unknown, refs?: RefParserRefs): Promise<unknown> =>
              ordered(() =>
                withinLimits(file, refs, async () => {
                  const content = await readLocalFile(file.url);
                  return Buffer.isBuffer(content) ? content : refuse(file, refs, content);
                }),
              ),
          }
        : false,
      refused: {
        order: 1,
        canRead: (file: RefTarget): boolean =>
          !(fileAllowed && isLocalFileRef(file.url)) && !(hasNetworkProtocol && canReadHttp(file)),
        read: (file: RefTarget, _callback: unknown, refs?: RefParserRefs): Promise<never> =>
          ordered(async () => refuse(file, refs, explainUnreadableRef(file.url, { ...refOpts, allowedProtocols }))),
      },
    };

    // Configure HTTP/HTTPS resolver with security filtering
    if (hasNetworkProtocol) {
      resolveConfig['http'] = {
        // SECURITY: never auto-follow HTTP redirects when resolving external
        // `$ref`s. `canRead` validates only the INITIAL URL; the resolver's
        // default redirect-following (up to 5 hops) re-fetches the `Location`
        // target WITHOUT re-invoking `canRead`, so an allowlisted host could
        // 302 → `http://169.254.169.254/...` and smuggle a blocked target past
        // the allow/deny lists. `redirects: 0` refuses the first redirect, and
        // our custom `read` (below) additionally refuses redirects itself.
        redirects: 0,
        canRead: canReadHttp,
        // SSRF-safe fetch: resolves DNS and rejects names that map to internal
        // addresses, and refuses redirects. NOTE: deliberately does NOT forward
        // `this.options.headers` (the spec-load credentials) to third-party
        // `$ref` hosts — that would leak the spec's auth token cross-origin.
        read: (file: RefTarget, _callback: unknown, refs?: RefParserRefs): Promise<string> =>
          ordered(() =>
            withinLimits(file, refs, async () => {
              let response: Response;
              try {
                response = await safeFetch(file.url, {
                  timeoutMs: this.options.timeout,
                  followRedirects: false,
                  ssrf: refOpts,
                });
              } catch (error: unknown) {
                // The guard's refusal (an address the name resolves to, a body too large, ...), a
                // timeout or a network failure, with the reference it concerns
                return refuse(file, refs, fetchFailure(error, this.options.timeout));
              }
              if (!response.ok) {
                refuse(file, refs, {
                  rule: 'response',
                  reason: `the server answered ${response.status} ${describeValue(response.statusText, REF_TEXT_MAX_LENGTH)}`,
                });
              }
              return response.text();
            }),
          ),
      };
    } else {
      resolveConfig['http'] = false;
    }

    return { resolve: resolveConfig } as ParserOptions;
  }

  /**
   * Does the document contain any EXTERNAL `$ref` (a ref that is not a local
   * JSON-pointer beginning with `#`)? Only external refs require the full
   * `$RefParser` (file/http resolvers, which pull Node builtins). A document
   * with only internal refs can be dereferenced with the runtime-agnostic
   * resolver below — so it works on V8 isolates (Cloudflare Workers) too.
   */
  private static hasExternalRefs(root: unknown): boolean {
    return OpenAPIToolGenerator.referencesIn(root) === 'external';
  }

  /**
   * Whether the document holds a `$ref` that leads out of it (`external`, see
   * `hasExternalRefs`), or only such that start with `#` (`local`).
   *
   * Walks with its own stack (issue #50): `validate()` runs it on every
   * document, however deeply nested.
   */
  private static referencesIn(root: unknown): 'external' | 'local' | 'none' {
    let found: 'local' | 'none' = 'none';
    const seen = new Set<unknown>();
    const stack: unknown[] = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === null || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }
      const ref = (node as { $ref?: unknown }).$ref;
      if (typeof ref === 'string') {
        if (!ref.startsWith('#')) return 'external';
        found = 'local';
      }
      for (const value of Object.values(node as Record<string, unknown>)) stack.push(value);
    }
    return found;
  }

  /**
   * Replace the local (`#/...`) `$ref`s of `root`, the copy `prepare` made,
   * without `$RefParser` — dependency-free, runtime-agnostic. Each becomes the
   * very object it leads to, so a schema that contains itself becomes an
   * object that does (same contract as `$RefParser`). Nothing is copied.
   *
   * All references are followed before any is replaced, so a pointer reads the
   * document as it was written, in whatever order they come. Both walks keep
   * their own list instead of recursing: a call per level would overflow the
   * call stack after a few hundred levels (issue #50).
   *
   * `exact` maps the `$ref` objects that were references to the document's
   * own URI to the reference tokens of their (checked) target: they are
   * resolved by those tokens, exactly as `$RefParser` reads their fragment.
   * `targets` does the same for those read by a name of a schema (`$anchor`,
   * `$id`: `schemaTargets`). Every other `$ref` is a pointer into the document
   * (`localReadings`), and `{}` when that leads nowhere. A pointer that finds
   * nothing in a `$ref` object goes on in what that leads to
   * (`PointerTargets`), also in one that is in `moved` now.
   *
   * A `$ref` to a list, a boolean schema or any other value becomes that
   * value, as `$RefParser` makes it.
   *
   * What stands beside a `$ref` is dropped, but with `keepsTexts` (OpenAPI 3.1
   * and later) a title, summary or description there takes the place of the
   * one of what it leads to: such a `$ref` becomes a copy of that object with
   * these texts, which holds the same objects. A map by names, data and an
   * extension have no such texts: there `description` would be one more entry.
   *
   * All extensions that are a `$ref` to one object get one copy of it, so that
   * object is not taken for a reference where it is written
   * (`src/reference-sites.ts`).
   */
  private static dereferenceInternal(
    root: OpenAPIDocument,
    exact: ReadonlyMap<object, readonly string[]> = new Map(),
    targets: ReadonlyMap<object, Place> = new Map(),
    keepsTexts = false,
    moved: ReadonlyMap<unknown, object> = new Map(),
  ): OpenAPIDocument {
    const refuse = (reason: string): never => {
      throw new ParseError(`${DEREFERENCE_ERROR_PREFIX}Its references are too complex: ${reason}`, {
        rule: 'too-complex' satisfies RefRule,
      });
    };
    // Every string `$ref` here is local: `prepare` made a self-reference so, and any other one
    // would have sent the document to `$RefParser`
    const from = rootPlace(root);
    const pointers = new PointerTargets(
      (node) => {
        const named = targets.get(node);
        if (named !== undefined) return [{ from: named, tokens: [] }];
        const tokens = exact.get(node);
        const readings = tokens === undefined ? localReadings(root, (node as ReferenceObject).$ref) : [tokens];
        return readings.map((reading) => ({ from, tokens: reading }));
      },
      throughReferences(moved),
    );
    // The document is the one value of a container of its own, as it can be a `$ref` itself
    const top: Record<string, unknown> = { document: root };
    const { references, places, usedAs } = referencesOf(top, (node) => pointers.of(node).value);
    if (pointers.isTooMany) refuse(`their pointers go through more than ${MAX_PASSED_REFERENCES} others`);

    // Copies to fill once every reference is replaced, each after the one it is made of
    const copies: Array<{ copy: Record<string, unknown>; of: Record<string, unknown>; texts?: Texts }> = [];
    const copyOf = (of: object, texts?: Texts): object => {
      const copy = (Array.isArray(of) ? [] : {}) as Record<string, unknown>;
      copies.push({ copy, of: of as Record<string, unknown>, texts });
      return copy;
    };
    const describe = (node: object, { keys }: Reference, end: unknown): unknown => {
      if (!keepsTexts || keys !== 'fields' || !isSpecObject(end)) return end;
      const texts = textsBeside(node);
      return Object.keys(texts).length > 0 ? copyOf(end, texts) : end;
    };

    // What each `$ref` becomes: a target that is a `$ref` too is followed to its end, once
    const ends = new Map<unknown, unknown>();
    const endOf = (node: object): unknown => {
      const passed: Array<[object, Reference]> = [];
      let target: unknown = node;
      let reference = references.get(node);
      while (reference !== undefined && !ends.has(target)) {
        // What a circle of references, which leads nowhere, finds when it comes back here
        ends.set(target, {});
        passed.push([target as object, reference]);
        target = reference.target;
        reference = references.get(target);
      }
      // A component with nothing below its name is `null` in YAML: it reads as one that says nothing
      let end = reference === undefined ? (target ?? {}) : ends.get(target);
      for (const [one, its] of passed.reverse()) {
        // The text that is nearest counts
        end = describe(one, its, end);
        ends.set(one, end);
      }
      return end;
    };

    // What each place gets
    const extensions = new Map<object, object>();
    const values = places.map(({ key, keys, node, ref }) => {
      const end = endOf(node);
      if (keys !== 'extension' || !isExtensionKey(key) || end === null || typeof end !== 'object') return end;
      const copy = extensions.get(end) ?? copyOf(end);
      extensions.set(end, copy);
      recordReferenceValue(copy, ref);
      return copy;
    });
    for (const [index, { container, key, ref }] of places.entries()) {
      setOwnProperty(container as Record<string, unknown>, key, values[index]);
      // A tool has an extension as written, also one whose value is a schema elsewhere
      recordReferenceSite(container, key, ref, values[index]);
    }

    const repeated = new RepeatedEntries();
    for (const { keys, node } of [...places, ...usedAs]) {
      const value = endOf(node);
      // A component is read once, wherever it is named, and an extension not at all
      if (keys === 'extension' || (isSpecObject(value) && keys !== 'names' && keys !== 'maps')) continue;
      if (!repeated.add(value)) refuse(TOO_MANY_ENTRIES);
    }
    let copied = 0;
    for (const { copy, of, texts } of copies) {
      const keys = Object.keys(of);
      if (texts !== undefined) {
        copied += keys.length;
        if (copied > MAX_COPIED_VALUES) {
          refuse(`the titles and descriptions beside them copy more than ${MAX_COPIED_VALUES} values`);
        }
        Object.assign(copy, texts);
        copyReferenceSites(of, copy);
        recordDescribed(copy, of, texts);
      }
      for (const key of keys) if (!Object.hasOwn(copy, key)) setOwnProperty(copy, key, of[key]);
    }
    // One whose root is a `$ref` to something that is no object has nothing in it
    return (isSpecObject(top['document']) ? top['document'] : {}) as OpenAPIDocument;
  }

  /**
   * The copy of the document to dereference, made afresh for each attempt
   * (`$RefParser` replaces references inside it as it goes, so a failed
   * attempt can leave some resolved):
   *
   * - a `$ref` in an example that names an object of that example is taken out
   *   until all others are replaced (see `src/example-references.ts`);
   * - every `$ref` that names the document itself (its retrieval URI or
   *   `$self`, see `src/base-uri.ts`) is made local: its fragment is
   *   percent-decoded into a JSON Pointer (RFC 6901 section 6) that must lead
   *   to a value of the document as written, else the load fails with a
   *   `ParseError` (rule `missing-target`) naming the reference, whichever
   *   dereferencer runs. Without a base URI nothing is rewritten. Inside a
   *   Schema Object with its own `$id`, only an
   *   absolute reference names the document, and it is rewritten unless
   *   `$RefParser` will read this document with `$id` scopes (another
   *   document is needed and `refParserScopesIds`): it would resolve the
   *   `#` form against the `$id`, so the reference is left as written;
   * - with a retrieval URI too long to be used, a relative reference to
   *   another document fails the load (rule `base-too-long`): it is never
   *   resolved against the working directory instead;
   * - whether a `$ref` to another document remains.
   */
  private prepare(): PreparedDocument {
    let copy: OpenAPIDocument;
    try {
      copy = JSON.parse(JSON.stringify(this.document)) as OpenAPIDocument;
    } catch (error: unknown) {
      // A YAML alias can make a document refer to itself, and nesting can go deeper than JSON
      // supports: either way JSON throws an Error
      const detail = (error as Error).message;
      throw new ParseError(`${DEREFERENCE_ERROR_PREFIX}${messageText(detail, DEREFERENCE_ERROR_MAX_LENGTH)}`, {
        originalError: error,
      });
    }
    const examples = new ExampleReferences();
    examples.takeOut(copy);
    // Before any `$ref` is read: dereferencing would drop the keywords beside a schema's `$ref`
    // The versions in which that is so are those whose schemas are JSON Schema 2020-12, with its names
    const named = getSpecProfile(this.specVersion.family)?.schemaReferenceSiblings === true;
    const moved = named ? moveReferences(copy) : new Map<unknown, object>();
    const targets = named ? schemaTargets(copy, referenceFollower(), throughReferences(moved)) : new Map<object, Place>();
    const exact = new Map<object, readonly string[]>();
    const base = this.documentBase;
    if (base !== undefined) {
      const references = findSelfReferences(copy, base).references;
      // A reference inside a schema with its own `$id` can be made local only if the dereferencer
      // that runs reads `#` from the document root: the internal one always does, `$RefParser`
      // unless it applies `$id` scopes to this document. It runs when another document is needed
      let localScoped = true;
      if (references.some((reference) => reference.scoped) && refParserScopesIds(copy)) {
        for (const reference of references) reference.node['$ref'] = `#${reference.fragment}`;
        localScoped = !OpenAPIToolGenerator.hasExternalRefs(copy);
        for (const reference of references) reference.node['$ref'] = reference.ref;
      }
      for (const reference of references) {
        // Left as written: read like any other absolute reference
        if (reference.scoped && !localScoped) continue;
        const problem = pointerTargetProblem(copy, reference.tokens);
        if (problem !== undefined) {
          throw dereferenceError(
            new ExternalRefError(
              { url: reference.resolved, reference: reference.ref, ...(base.href === undefined ? {} : { baseUrl: base.href }) },
              { rule: 'missing-target', reason: `it names this document, but ${problem}` },
              { documentHasBase: true, location: reference.location() },
            ),
          );
        }
        // What `$RefParser` reads from the fragment; the internal dereferencer uses the tokens
        reference.node['$ref'] = `#${reference.fragment}`;
        exact.set(reference.node, reference.tokens);
      }
      const relative = base.retrievalTooLong ? findRelativeReference(copy) : undefined;
      if (relative !== undefined) {
        throw dereferenceError(
          new ExternalRefError(
            { url: relative.ref, reference: relative.ref },
            {
              rule: 'base-too-long',
              reason:
                'it is relative, and the URI the document was retrieved from is too long to be used as its base ' +
                '(BASE_URI_TOO_LONG)',
            },
            { documentHasBase: true, location: relative.location },
          ),
        );
      }
    }
    return { copy, external: OpenAPIToolGenerator.hasExternalRefs(copy), exact, targets, moved, named, examples };
  }

  /** The document dereferenced, when nothing outside it is needed (`prepare` found no `external` reference) */
  private dereferenceLocally({ copy, exact, targets, moved, named, examples }: PreparedDocument): OpenAPIDocument {
    const document = OpenAPIToolGenerator.dereferenceInternal(copy, exact, targets, named, moved);
    examples.putBack(document);
    recordWrittenDocument(document, { document: this.document, follow: referenceFollower(this.documentBase) });
    return document;
  }

  /** Dereferences the document into `dereferencedDocument`, throwing a `ParseError` on failure. */
  private async dereference(): Promise<void> {
    const prepared = this.prepare();
    // Internal-only refs (self-references included, once rewritten) →
    // dereference without `$RefParser` (no Node builtins, so this path runs on
    // V8 isolates / Cloudflare Workers, and under `secureDefaults`). External
    // refs → `$RefParser` (Node-only file/http resolvers).
    if (!prepared.external) {
      this.dereferencedDocument = this.dereferenceLocally(prepared);
      return;
    }
    const { copy, targets, examples } = prepared;
    let refParser: typeof import('@apidevtools/json-schema-ref-parser') | undefined;
    const limits = this.options.refResolution;
    // Without a protocol nothing else is read (`buildRefParserOptions`)
    const work = new ReferenceLimits(limits.allowedProtocols?.length !== 0);
    const reads = orderedReads({
      maxDocuments: positiveOr(limits.maxDocuments, DEFAULT_MAX_REFERENCED_DOCUMENTS),
      maxTotalBytes: positiveOr(limits.maxTotalBytes, DEFAULT_MAX_REFERENCED_BYTES),
      timeoutMs: this.options.timeout,
    });
    try {
      refParser = await import('@apidevtools/json-schema-ref-parser');
      const refParserOptions: ParserOptions = {
        ...this.buildRefParserOptions(reads),
        parse: work.parsers(refParser.getJsonSchemaRefParserDefaultOptions().parse, (document) =>
          examples.takeOut(document, true),
        ),
        dereference: {
          // Called for every value it walks, only to be counted
          excludedPathMatcher: (path: string, value?: unknown) => work.walked(path, value),
          // Where each `$ref` is replaced, for a value that must be given back as written (see
          // src/reference-sites.ts). Called for every replacement, a circular one included
          onDereference: (ref, value, parent, key) => {
            work.placed(value);
            // Both are passed for every replacement; the type leaves them optional
            /* c8 ignore next */
            if (parent && key !== undefined) recordReferenceSite(parent, key, ref, value);
            recordReferenceValue(value, ref);
          },
        },
      };
      const root = await this.refParserRoot();
      const putBack = setAside(targets, refParserScopesIds(copy));
      work.read(copy);
      const parser = work.watch(new refParser.default());
      // Without a base URI, as in earlier releases: relative refs resolve against the working directory
      const document = (await (root === undefined
        ? parser.dereference(copy, refParserOptions)
        : parser.dereference(root, copy, refParserOptions))) as OpenAPIDocument;
      work.release();
      putBack(document);
      examples.putBack(document);
      work.replaced(document);
      // It has no place of its own for what was read from elsewhere, and a `$ref` it still holds stays in the tools
      recordWrittenDocument(document, { document, follow: referenceFollower(), keepsReferences: true });
      // Last: a document that failed a check is not taken as done by the next call
      this.dereferencedDocument = document;
    } catch (error: unknown) {
      // `$RefParser` rejects at the first failure while other reads may still run, and goes on
      // parsing what they deliver: start no more, and wait for those, so none outlives the rejection
      await reads.settle();
      // A retry prepares a new copy: this one may hold references resolved before the failure
      throw dereferenceError(error, refParser);
    }
  }

  /**
   * Where `$RefParser` resolves the document's relative references from: the
   * retrieval base (see `src/base-uri.ts`), a `file:` one as the local path
   * the file resolver reads; `undefined` without one.
   */
  private async refParserRoot(): Promise<string | undefined> {
    const base = this.documentBase?.href;
    if (base === undefined || !base.startsWith('file:')) return base;
    const { fileURLToPath } = await import('url');
    return fileURLToPath(base);
  }

  /** Dereferences the document once (when `dereference` is on): concurrent callers share one run. */
  private async dereferenceOnce(): Promise<void> {
    if (this.options.dereference && !this.dereferencedDocument) {
      // One dereference at a time: concurrent callers share it (and its
      // fetches); after a failure the next call tries again
      this.dereferencing ??= this.dereference().finally(() => {
        this.dereferencing = undefined;
      });
      await this.dereferencing;
    }
  }

  /**
   * Initialize the generator: dereference if needed, then validate (the
   * document as declared), then, for Swagger 2.0, convert it to OpenAPI 3.0.
   * A 2.0 document with `dereference: false` fails first, whatever it holds.
   */
  private async initialize(runValidation: boolean = this.options.validate): Promise<void> {
    if (this.swagger && !this.options.dereference) {
      const detail = this.dereferenceRequired();
      throw new ParseError(detail.message, { errors: [detail] });
    }
    await this.dereferenceOnce();

    if (runValidation) {
      const result = await this.validateOnce();
      if (!result.valid) {
        // `valid: false` always comes with at least one error
        throw new ParseError(invalidDocumentMessage(result.errors!), { errors: result.errors });
      }
    } else if (!this.options.validate && !this.schemasRead) {
      // Without validation too, a schema that is not read as written is never read so without a trace
      this.schemasRead = true;
      const document = this.declaredDocument();
      for (const diagnostic of schemaFindings(document)) this.addDiagnostic(diagnostic);
      if (!this.swagger) this.checkServers(document, '');
    }

    if (this.swagger) this.upgradeOnce();
  }

  /**
   * Converts the dereferenced Swagger 2.0 document to OpenAPI 3.0, once,
   * recording the converter's diagnostics. A document without `host` gets
   * its server from the URI it was retrieved from (`fromURL`'s final URL, or
   * `LoadOptions.documentUri`), as the 2.0 specification says; without one
   * (or with a `file:` one) its server URL stays relative
   * (`SWAGGER_RELATIVE_SERVER_URL`).
   */
  private upgradeOnce(): void {
    if (this.upgradedDocument !== undefined) return;
    if (this.upgradeError !== undefined) throw this.upgradeError;
    const retrievalUri = this.documentBase?.retrievalUri;
    // Each path gets a path item of its own, also where many name one
    const document = this.bounded(this.declaredDocument(), false);
    const result = upgradeSwagger2(document, { documentUri: retrievalUri });
    for (const diagnostic of result.diagnostics) this.addDiagnostic(diagnostic);
    if (result.tooLarge) {
      // Abandoned at MAX_CONVERSION_ENTRIES: the document cannot be read, now or on a later call
      this.upgradeError = new ParseError(
        `Cannot convert the Swagger 2.0 document to OpenAPI 3.0: it needs more than ${MAX_CONVERSION_ENTRIES} media ` +
          'type, encoding, header and form property entries (MAX_CONVERSION_ENTRIES), as its `consumes`, `produces` ' +
          'and path-level parameters apply to every operation, and an object counts in every place that shares it',
        { code: DIAGNOSTIC_CODES.SWAGGER_CONVERSION_TOO_LARGE, maxEntries: MAX_CONVERSION_ENTRIES },
      );
      throw this.upgradeError;
    }
    this.parameterIndexes = result.parameterIndexes;
    this.upgradedDocument = result.document as unknown as OpenAPIDocument;
  }

  /**
   * Validates the document generation reads (dereferenced when dereferencing
   * is on) once per generator, recording its warnings, and what is worth
   * knowing of a correct document, as diagnostics. Every
   * `generateTool` call goes through `initialize()`; without this the
   * validator re-ran for each operation. A Swagger 2.0 document is validated
   * in its declared version, never its OpenAPI 3.0 conversion.
   */
  private validateOnce(): Promise<ValidationResult> {
    this.validation ??= this.validated(this.declaredDocument()).then((result) => {
      for (const warning of result.warnings ?? []) this.addDiagnostic(fromValidationWarning(warning));
      for (const info of validationInfos(result)) this.addDiagnostic(info);
      return result;
    });
    return this.validation;
  }

  /**
   * Generate all tools from the OpenAPI specification
   */
  async generateTools(options: GenerateOptions = {}): Promise<McpOpenAPITool[]> {
    await this.initialize();
    const tools: McpOpenAPITool[] = [];
    // One at a time: with `dereference: false` an operation holds copies that only `score()` reads
    for (const { tool } of this.generateOperations(options)) if (tool !== undefined) tools.push(tool);
    return tools;
  }

  /** Every operation the options select, in order, with the tool it makes or the reason it makes none */
  private *generateOperations(options: GenerateOptions): Generator<GeneratedOperation, void> {
    const document = this.bounded(this.getDocument(), true, resolveSchemaLimits(options).maxNodes);
    const usedNames = new Set<string>();
    const run = runBudget(options, this.options.secureDefaults);
    // A naming callback receives the operation once its schemas are made, and may take a response out of it
    const copyOf = once((responses: OperationObject['responses']) => withValuesRead(responses, (response) => response));

    const paths: unknown = document.paths;
    if (!isSpecObject(paths)) {
      if (paths !== undefined) this.addDiagnostic(fieldTypeDiagnostic('paths must be an object', paths, '/paths'));
      return;
    }

    // Deterministic ordering (MCP 2026-07-28 SHOULD): paths sorted by code
    // unit (locale-independent), then the operations in `listOperations`
    // order: the eight historical methods in their fixed order, then, from
    // OpenAPI 3.2, `query` and `additionalOperations` sorted by method. Stable
    // output across spec re-serializations keeps clients' prompt caches
    // effective. (object keys are unique, so the comparator never sees equal paths)
    const sortedPaths = Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : 1));

    for (const [pathStr, pathItem] of sortedPaths) {
      // A path item that is still a reference (not read, or dereferencing off) holds no operation to read
      if (isReferenceObject(pathItem)) {
        const message = `Path ${describeValue(pathStr)} is a reference that was not resolved; its operations make no tools`;
        this.addDiagnostic({
          severity: 'warning',
          code: DIAGNOSTIC_CODES.UNRESOLVED_REFERENCE,
          message,
          path: jsonPointer('paths', pathStr),
        });
        if (matchesPathFilters(pathStr, options)) yield { path: pathStr, reason: message };
        continue;
      }

      for (const entry of this.walkPathItem(pathStr, pathItem, true)) {
        // Fixed methods are lowercase field names (names and dedup hashes are
        // seeded with them); an additional method is its key as written
        const { method } = entry;
        const { operation } = readOperationFields(entry.operation, operationPointer(pathStr, entry));

        // Apply filters
        const writtenId = ownProperty(entry.operation, 'operationId');
        const item = pathItem as PathItemObject;
        if (!this.shouldIncludeOperation(operation, writtenId, pathStr, method, options, document, item)) {
          continue;
        }

        let generated: GeneratedOperation;
        try {
          // The entry found by the walk is built directly: looking it up again
          // per operation would make a large path item quadratic
          const responses = options.namingStrategy?.toolNameGenerator && copyOf(entry.operation.responses);
          let tool = this.buildToolGuarded(pathStr, pathItem, entry, options, run);
          const { name } = tool;
          // Resolve tool-name collisions (e.g. duplicate operationIds) with a
          // stable, content-derived suffix — the (method, path) pair is unique
          // per operation, so the suffixed name is deterministic across runs.
          if (usedNames.has(tool.name)) {
            const maxLength = maxToolNameLength(options.maxToolNameLength);
            // The suffixed name can itself be taken (an operationId mimicking one, hash-only names under a tiny cap)
            const deduped = dedupedToolName(tool.name, `${method} ${pathStr}`, maxLength, usedNames);
            if (deduped === undefined) {
              throw new GenerationError(
                `Unable to find a unique tool name for "${tool.name}" (${operationLabel(method, pathStr)}) ` +
                  `within ${MAX_NAME_DEDUP_ATTEMPTS} attempts — the name space under maxToolNameLength=${maxLength} ` +
                  `is exhausted. Increase maxToolNameLength or rename the operation.`,
                { name: tool.name, method, path: pathStr, maxToolNameLength: maxLength },
              );
            }
            tool = { ...tool, name: deduped };
            // The TypeScript declaration derives its type names from the tool
            // name — recompute it so a dedup rename can't leave them stale.
            if (tool.metadata.typescript) {
              tool.metadata = {
                ...tool.metadata,
                typescript: emitToolTypeScript(deduped, tool.description, tool.inputSchema, tool.outputSchema, {
                  maxDepth: Math.max(1, options.maxSchemaDepth ?? 10),
                }),
              };
            }
          }
          run.keep(tool);
          usedNames.add(tool.name);
          const declared = responses ? { ...entry, operation: { ...entry.operation, responses } } : entry;
          generated = {
            path: pathStr,
            ...this.withReferencesRead(item, declared),
            tool,
            ...(tool.name !== name && { takenName: name }),
          };
        } catch (error: unknown) {
          if (isRunFailure(error)) throw error;
          // It can quote the document: nothing a terminal or a log obeys is printed, and no more than this
          /* c8 ignore next */
          const reason = messageText(error instanceof Error ? error.message : String(error), DEREFERENCE_ERROR_MAX_LENGTH);
          const label = operationLabel(method, pathStr);
          // The reason of one skipped on purpose starts with the operation too
          const said = reason.startsWith(`${label}: `) ? reason.slice(label.length + 2) : reason;
          console.warn(`Failed to generate tool for ${label}:`, said);
          // One skipped on purpose has its reason in a diagnostic already
          if (!skippedOperations.has(error as object)) {
            this.addDiagnostic({
              severity: 'warning',
              code: DIAGNOSTIC_CODES.TOOL_GENERATION_FAILED,
              message: `${label} makes no tool: ${reason}`,
              path: operationPointer(pathStr, entry),
            });
          }
          generated = { path: pathStr, pathItem, entry, reason };
        }
        yield generated;
      }
    }
  }

  /**
   * The operations of one Path Item that the declared version defines, in
   * `listOperations` order. The first walk of a path records its diagnostics
   * (values the walk ignores, operation fields the declared version does not
   * define). With `list` false, a path already walked is not walked again and
   * nothing is returned: `generateTool` records the diagnostics of the path
   * item it builds from without walking it once per call.
   */
  private walkPathItem(pathStr: string, pathItem: unknown, list: boolean): OperationEntry[] {
    const key = pathKey(pathStr);
    const walked = this.walkedPaths.has(key);
    if (walked && !list) return [];
    const pointer = jsonPointer('paths', pathStr);
    const listed = listOperations(pathItem, { layout: this.operationLayout, pointer });
    if (!walked) {
      this.walkedPaths.add(key);
      for (const diagnostic of listed.diagnostics) this.addDiagnostic(diagnostic);
      for (const diagnostic of skippedOperationDiagnostics(pathItem, this.operationLayout, this.specVersion, pointer)) {
        this.addDiagnostic(diagnostic);
      }
      for (const diagnostic of pathFragmentDiagnostics(pathStr, pointer)) this.addDiagnostic(diagnostic);
      this.checkServers(pathItem, pointer);
    }
    return listed.operations;
  }

  /** Records what is wrong with the server URLs of the document, a path item or an operation (`owner`, at `pointer`) */
  private checkServers(owner: unknown, pointer: string): void {
    if (this.options.baseUrl) return;
    for (const diagnostic of serverUrlDiagnostics(ownProperty(owner, 'servers'), appendPointer(pointer, 'servers'))) {
      this.addDiagnostic(diagnostic);
    }
  }

  /**
   * Generate a specific tool for a path and method.
   *
   * `method` names a standard method in any case (`'get'`, `'GET'`) or an
   * OpenAPI 3.2 `additionalOperations` method exactly as written (`'LINK'`
   * does not find `link`). Only the operations the declared version defines
   * are found: `query` and `additionalOperations` from 3.2 on. The tool's
   * `metadata.method` is the canonical form: the lowercase field name of a
   * standard method, the key as written otherwise.
   *
   * Records the diagnostics of the path item and operation it builds (see
   * `getDiagnostics()`). Throws a `GenerationError` for an operation
   * `generateTools` skips with a diagnostic: a parameter in a location the
   * generator does not map (`UNSUPPORTED_PARAMETER_LOCATION`), parameters
   * breaking a querystring rule (`MULTIPLE_QUERYSTRING_PARAMETERS`,
   * `QUERYSTRING_WITH_QUERY_PARAMETERS`,
   * `QUERYSTRING_PARAMETER_WITHOUT_CONTENT`), a Security Requirement that
   * cannot be read (`INVALID_SECURITY_REQUIREMENT`), or none that can be
   * satisfied (`UNSATISFIABLE_SECURITY`).
   */
  async generateTool(pathStr: string, method: string, options: GenerateOptions = {}): Promise<McpOpenAPITool> {
    await this.initialize();
    const document = this.getDocument();

    if (!document.paths) {
      throw new GenerationError('No paths defined in OpenAPI document', { path: pathStr, method });
    }

    // Own-property lookups: a path or method named `constructor` must not
    // resolve through the prototype chain. One lookup, constant time.
    const pathItem = ownProperty(document.paths, pathStr);
    if (pathItem !== undefined) this.walkPathItem(pathStr, pathItem, false);
    const entry = getOperation(pathItem, method, { layout: this.operationLayout });

    if (!entry) {
      throw new GenerationError(`Operation not found: ${operationLabel(String(method), pathStr)}`, { path: pathStr, method });
    }
    const run = runBudget(options, this.options.secureDefaults);
    const tool = this.buildToolGuarded(pathStr, pathItem, entry, options, run);
    run.keep(tool);
    return tool;
  }

  /**
   * `value`, or what it names when it is a Reference Object that `dereference: false` left and that stays inside the
   * document: only schemas keep theirs. One that names nothing, or another document, comes back as it is, and is
   * reported like one dereferencing could not read.
   */
  private readonly readReference = <T>(value: T): T => {
    if (this.options.dereference || !isReferenceObject(value)) return value;
    const found = this.localReference(value);
    return 'value' in found ? (found.value as T) : value;
  };

  /** The operation and its path-level parameters with their references read (`readReference`) */
  private withReferencesRead(
    pathItem: PathItemObject,
    entry: OperationEntry,
  ): { pathItem: PathItemObject; entry: OperationEntry } {
    if (this.options.dereference) return { pathItem, entry };
    // Once for all operations of the path item
    let readPathItem = this.readPathItems.get(pathItem);
    if (readPathItem === undefined) {
      readPathItem = this.withParametersRead(pathItem);
      this.readPathItems.set(pathItem, readPathItem);
    }
    const operation = this.withParametersRead(entry.operation);
    const { requestBody, responses } = operation;
    const read = <T>(value: T): T => this.withContentRead(this.readReference(value));
    return {
      pathItem: readPathItem,
      entry: {
        ...entry,
        operation: {
          ...operation,
          ...(requestBody !== undefined && { requestBody: read(requestBody) }),
          ...(responses !== undefined && { responses: withValuesRead(responses, read) }),
        },
      },
    };
  }

  /** `holder` (a path item or an operation) with the references of its `parameters` list read */
  private withParametersRead<T extends PathItemObject | OperationObject>(holder: T): T {
    const { parameters } = holder;
    if (!Array.isArray(parameters)) return holder;
    return {
      ...holder,
      parameters: parameters.map((parameter) => this.withContentRead(this.readReference(parameter))),
    };
  }

  /** `holder` (a parameter, a request body or a response) with the media types of its `content` read, which OpenAPI 3.2 lets be references */
  private withContentRead<T>(holder: T): T {
    const content = ownProperty(holder, 'content');
    if (!isSpecObject(content) || !Object.values(content).some(isReferenceObject)) return holder;
    return { ...holder, content: withValuesRead(content, this.readReference) };
  }

  /** The `UNRESOLVED_REFERENCE` warning for `reference`, at `pointer`, which generation needs resolved */
  private unresolvedReference(
    { method }: OperationEntry,
    path: string,
    reference: ReferenceObject,
    pointer: string,
    consequence: string,
  ): SpecDiagnostic {
    return {
      severity: 'warning',
      code: DIAGNOSTIC_CODES.UNRESOLVED_REFERENCE,
      message:
        `${operationLabel(method, path)}: a reference at ${describeValue(pointer)} was not resolved ` +
        `(${this.referenceProblem(reference)}); ${consequence}`,
      path: pointer,
    };
  }

  /** Why a Reference Object is still one when a tool is made */
  private referenceProblem(reference: ReferenceObject): string {
    const found = this.options.dereference ? undefined : this.localReference(reference);
    if (found !== undefined && 'problem' in found) return found.problem;
    return 'secureDefaults does not read external references';
  }

  /**
   * Skips an operation whose request body is an unresolved reference, and reports each unresolved response and media
   * type (OpenAPI 3.2 lets one be a reference) its schemas would be read from
   */
  private checkUnresolvedReferences(pathStr: string, entry: OperationEntry): void {
    const pointer = operationPointer(pathStr, entry);
    const { method, operation } = entry;
    if (isReferenceObject(operation.requestBody)) {
      const at = appendPointer(pointer, 'requestBody');
      throw this.skipOperation(
        this.unresolvedReference(entry, pathStr, operation.requestBody, at, 'the operation makes no tool'),
        { path: pathStr, method },
      );
    }
    const checkMediaType = (holder: unknown, at: string, select: MediaTypeSelection, consequence: string): void => {
      const content = ownProperty(holder, 'content');
      const mediaType = isSpecObject(content) ? select(content) : undefined;
      const media = mediaType === undefined ? undefined : ownProperty(content, mediaType);
      if (!isReferenceObject(media)) return;
      const mediaPointer = appendPointer(at, 'content', mediaType as string);
      this.addDiagnostic(this.unresolvedReference(entry, pathStr, media, mediaPointer, consequence));
    };
    const ofRequest = (content: Record<string, unknown>) => requestBodyMediaType(method, content);
    checkMediaType(
      operation.requestBody,
      appendPointer(pointer, 'requestBody'),
      ofRequest,
      'the tool takes no body input',
    );
    for (const [status, response] of isSpecObject(operation.responses) ? Object.entries(operation.responses) : []) {
      const at = appendPointer(pointer, 'responses', status);
      if (isReferenceObject(response)) {
        this.addDiagnostic(this.unresolvedReference(entry, pathStr, response, at, 'the response is ignored'));
      }
      checkMediaType(response, at, responseMediaType, 'its schema is not read');
    }
  }

  /**
   * `buildTool`, with a call-stack overflow turned into a `SchemaError`.
   * Every walk before depth truncation keeps its own stack, so schemas of any
   * nesting convert. Truncation and the steps after it (trims, client
   * targets, type signatures) recurse once per level they keep, so only a
   * maxSchemaDepth in the hundreds or more can overflow the call stack.
   * A text too long for one string is a `SchemaError` too: a type declaration
   * writes an indent before each line of each description.
   */
  private buildToolGuarded(
    pathStr: string,
    pathItem: unknown,
    entry: OperationEntry,
    options: GenerateOptions,
    run: RunBudget,
  ): McpOpenAPITool {
    try {
      return this.buildTool(pathStr, pathItem as PathItemObject, entry, options, run);
    } catch (error: unknown) {
      if (error instanceof RangeError && /call stack/i.test(error.message)) {
        const { maxDepth } = resolveSchemaLimits(options);
        throw new SchemaError(
          `Schemas of ${operationLabel(entry.method, pathStr)} are nested too deeply to process at maxSchemaDepth ` +
            `${maxDepth} (maximum call stack size exceeded); lower maxSchemaDepth.`,
          { path: pathStr, method: entry.method, maxSchemaDepth: maxDepth },
        );
      }
      if (error instanceof RangeError && /string length/i.test(error.message)) {
        throw new SchemaError(
          `The texts of ${operationLabel(entry.method, pathStr)} are too long for one string; set maxDescriptionLength.`,
          { path: pathStr, method: entry.method },
        );
      }
      throw error;
    }
  }

  /**
   * Records `diagnostic` and returns the `GenerationError` for an operation
   * skipped on purpose.
   */
  private skipOperation(diagnostic: SpecDiagnostic, context: Record<string, unknown>): GenerationError {
    this.addDiagnostic(diagnostic);
    const error = new GenerationError(diagnostic.message, { ...context, pointer: diagnostic.path });
    skippedOperations.add(error);
    return error;
  }

  /**
   * The index a parameter of a `parameters` list has in the document as the
   * user wrote it: for a Swagger 2.0 document, the index in the 2.0 list (its
   * `in: body` and `in: formData` parameters became the request body, so the
   * converted list can be shorter); otherwise `index` itself.
   */
  private sourceIndex(list: unknown, index: number): number {
    // A WeakMap finds nothing for a value that is not an object
    return this.parameterIndexes?.get(list as object)?.[index] ?? index;
  }

  /**
   * The first parameter of an operation (path-level ones first, as merged)
   * that cannot be mapped to a request, as a diagnostic; `undefined` when
   * every one can.
   *
   * - `UNRESOLVED_REFERENCE`: it is a Reference Object that was not resolved.
   * - `UNSUPPORTED_PARAMETER_LOCATION`: its location is not mapped.
   *   Feature-driven: a `querystring` parameter is mapped whatever version
   *   the document declares.
   * - `INVALID_PARAMETER_NAME`: its `name` cannot be a name (absent, `null`,
   *   `''`, an object, an array). A number or a boolean is a name (its text).
   */
  private unmappableParameter(pathStr: string, entry: OperationEntry, pathItem: unknown): SpecDiagnostic | undefined {
    const lists: Array<[unknown, string]> = [
      [ownProperty(pathItem, 'parameters'), jsonPointer('paths', pathStr, 'parameters')],
      [ownProperty(entry.operation, 'parameters'), appendPointer(operationPointer(pathStr, entry), 'parameters')],
    ];
    let unnamed: SpecDiagnostic | undefined;
    for (const [parameters, pointer] of lists) {
      if (!Array.isArray(parameters)) continue;
      for (let index = 0; index < parameters.length; index++) {
        const parameter: unknown = parameters[index];
        const at = appendPointer(pointer, this.sourceIndex(parameters, index));
        if (isReferenceObject(parameter)) {
          return this.unresolvedReference(entry, pathStr, parameter, at, 'the operation makes no tool');
        }
        const name = ownProperty(parameter, 'name');
        if (unnamed === undefined && readParameterName(name).kind === 'invalid') {
          unnamed = {
            severity: 'warning',
            code: DIAGNOSTIC_CODES.INVALID_PARAMETER_NAME,
            message:
              `${operationLabel(entry.method, pathStr)}: a parameter's name must be a non-empty string, found ` +
              `${describeValue(name)}, so it cannot be sent; the operation makes no tool`,
            path: appendPointer(at, 'name'),
          };
        }
        const location = ownProperty(parameter, 'in');
        if (typeof location === 'string' && MAPPED_PARAMETER_LOCATIONS.includes(location)) continue;
        return {
          severity: 'warning',
          code: DIAGNOSTIC_CODES.UNSUPPORTED_PARAMETER_LOCATION,
          message:
            `${operationLabel(entry.method, pathStr)}: parameter ${describeValue(name)} has ` +
            `location (in) ${describeValue(location)}, which is not mapped to a request ` +
            `(supported: ${MAPPED_PARAMETER_LOCATIONS.join(', ')}); the operation makes no tool`,
          path: at,
        };
      }
    }
    return unnamed;
  }

  /**
   * A parameter list with each number or boolean `name` read as its text,
   * recording `PARAMETER_NAME_NOT_STRING` for each (`pointer` locates the
   * list). The list itself when nothing changes.
   */
  private withTextNames(list: unknown[], pointer: string): unknown[] {
    let changed = false;
    const named = list.map((parameter, index) => {
      /* c8 ignore next -- `unmappableParameter` skipped an operation with any other parameter */
      if (!isSpecObject(parameter)) return parameter;
      const name = readParameterName(parameter['name']);
      if (name.kind !== 'coerced') return parameter;
      changed = true;
      this.addDiagnostic(
        parameterNameNotStringDiagnostic(
          parameter['name'] as number | boolean,
          appendPointer(pointer, this.sourceIndex(list, index)),
        ),
      );
      return { ...parameter, name: name.name };
    });
    return changed ? named : list;
  }

  /**
   * Checks an operation's parameters, merged with its path item's as the
   * resolver merges them (`analyzeParameters`), before its tool is built.
   * Returns the diagnostic of a reason to skip the operation, `undefined`
   * when it can be built:
   *
   * - `UNRESOLVED_REFERENCE`, `UNSUPPORTED_PARAMETER_LOCATION`,
   *   `INVALID_PARAMETER_NAME` (see `unmappableParameter`);
   * - the OpenAPI 3.2 querystring rules the validator enforces, for
   *   `validate: false` (a mapper breaking one could not be serialized): more
   *   than one `in: querystring` parameter (`MULTIPLE_QUERYSTRING_PARAMETERS`),
   *   one together with `in: query` parameters, path-level ones included
   *   (`QUERYSTRING_WITH_QUERY_PARAMETERS`), or one without `content` holding
   *   a media type (`QUERYSTRING_PARAMETER_WITHOUT_CONTENT`).
   *
   * Records as warnings each number or boolean `name`, read as its text
   * (`PARAMETER_NAME_NOT_STRING`), each parameter dropped for repeating a
   * `name` and `in` in its own list (`DUPLICATE_PARAMETER`) and, for each
   * parameter that applies, the problems of its `content`
   * (`INVALID_PARAMETER_CONTENT`: the validator's findings, and a media type
   * left as an unresolved Reference Object) and a JSON cookie value no cookie
   * can carry (`COOKIE_CONTENT_NOT_SENDABLE`). For a Swagger 2.0 document,
   * each points at the parameter's place in the 2.0 document
   * (`sourceIndex`).
   *
   * Returns the merge as well, with a pointer for each parameter, for the
   * checks that need the operation's security (`wholeQueryCredentialDiagnostics`),
   * and the two lists with their names read as text, which the tool is built
   * from.
   */
  private checkParameters(
    pathStr: string,
    entry: OperationEntry,
    pathItem: unknown,
  ):
    | { skip: SpecDiagnostic }
    | {
        skip?: undefined;
        analysis: ParameterAnalysis;
        pointerOf: (slot: ParameterSlot) => string;
        pathLevel: unknown[];
        operationLevel: unknown[];
      } {
    const unmappable = this.unmappableParameter(pathStr, entry, pathItem);
    if (unmappable !== undefined) return { skip: unmappable };

    const pathList = ownProperty(pathItem, 'parameters');
    const operationList = ownProperty(entry.operation, 'parameters');
    const listOf = (level: ParameterSlot['level']): unknown => (level === 'path' ? pathList : operationList);
    const listPointer = (level: ParameterSlot['level']): string =>
      level === 'path'
        ? jsonPointer('paths', pathStr, 'parameters')
        : appendPointer(operationPointer(pathStr, entry), 'parameters');
    // A slot as the user wrote it: its index in the source list
    const source = (slot: ParameterSlot): ParameterSlot => ({ ...slot, index: this.sourceIndex(listOf(slot.level), slot.index) });
    const pointerOf = (slot: ParameterSlot): string => appendPointer(listPointer(slot.level), source(slot).index);
    const pathLevel = this.withTextNames(Array.isArray(pathList) ? pathList : [], listPointer('path'));
    const operationLevel = this.withTextNames(Array.isArray(operationList) ? operationList : [], listPointer('operation'));
    const analysis = analyzeParameters(pathLevel, operationLevel);
    for (const { dropped, kept } of analysis.duplicates) {
      this.addDiagnostic(duplicateParameterDiagnostic(source(dropped), source(kept), listPointer(dropped.level)));
    }
    if (analysis.querystring) {
      return { skip: this.querystringDiagnostic(pathStr, entry, analysis.querystring, pointerOf(analysis.querystring.slot)) };
    }
    // A path parameter the path has no template expression for would never be sent: it is no input
    const templateNames = new Set(pathTemplateNames(pathStr));
    const unsent = new Set<string>();
    for (const slot of analysis.effective) {
      const pointer = pointerOf(slot);
      for (const problem of parameterContentDiagnostics(slot.parameter, pointer)) this.addDiagnostic(problem);
      const generationOnly = this.parameterUseDiagnostic(slot.parameter, pointer);
      if (generationOnly !== undefined) this.addDiagnostic(generationOnly);
      const name = ownProperty(slot.parameter, 'name');
      if (ownProperty(slot.parameter, 'in') !== 'path' || typeof name !== 'string' || templateNames.has(name)) continue;
      unsent.add(name);
      this.addDiagnostic({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.PARAMETER_IGNORED,
        message:
          `${operationLabel(entry.method, pathStr)}: the path parameter ${describeValue(name)} is not an input of ` +
          `the tool: the path has no template expression for it, so its value would never be sent`,
        path: pointer,
      });
    }
    const sent = (list: unknown[]): unknown[] =>
      unsent.size === 0
        ? list
        : list.filter((parameter) => ownProperty(parameter, 'in') !== 'path' || !unsent.has(ownProperty(parameter, 'name') as string));
    return { analysis, pointerOf, pathLevel: sent(pathLevel), operationLevel: sent(operationLevel) };
  }

  /**
   * Problems of a parameter read from `content` that only generation sees
   * (the validator reads the document before it is dereferenced):
   *
   * - `INVALID_PARAMETER_CONTENT`: the media type is a Reference Object
   *   left unresolved (`dereference: false`, or a `$ref` the dereferencer
   *   could not follow), so its schema is not read;
   * - `COOKIE_CONTENT_NOT_SENDABLE`: a cookie parameter sent as JSON whose
   *   schema allows a string, an object or an array. Their JSON text holds a
   *   `"` (and an object or array a `,`), which a cookie value cannot carry
   *   (RFC 6265), so `buildHttpRequest` refuses such a value: only numbers,
   *   booleans and `null` can be sent. The tool is still made.
   */
  private parameterUseDiagnostic(parameter: unknown, pointer: string): SpecDiagnostic | undefined {
    /* c8 ignore next -- `unmappableParameter` skipped an operation with any other parameter */
    if (!isSpecObject(parameter)) return undefined;
    // Read from `content` only without `schema`, or in the query string
    const schema = parameter['schema'];
    if (parameter['in'] !== 'querystring' && schema !== undefined && schema !== null) return undefined;
    const content = readParameterContent(parameter);
    if (content.kind !== 'media') return undefined;
    const label = `Parameter ${describeValue(parameter['name'])} (in: ${describeValue(parameter['in'])})`;
    const mediaType = describeValue(content.mediaType);
    if (content.media !== undefined && isReferenceObject(content.media)) {
      return {
        severity: 'warning',
        code: DIAGNOSTIC_CODES.INVALID_PARAMETER_CONTENT,
        message:
          `${label}: the media type ${mediaType} is a reference that is not resolved, so its schema is not read; ` +
          describeContentWithoutSchema(content.mediaType),
        path: pointer,
      };
    }
    if (parameter['in'] !== 'cookie' || !isJsonMediaType(content.mediaType)) return undefined;
    if (onlyScalarJson(ownProperty(content.media, 'schema'))) return undefined;
    return {
      severity: 'warning',
      code: DIAGNOSTIC_CODES.COOKIE_CONTENT_NOT_SENDABLE,
      message:
        `${label} is sent as ${mediaType}, but its schema allows a string, an object or an array, whose JSON text ` +
        `holds characters a cookie value cannot carry ('"', ','); a call with such a value fails, only a number, ` +
        `boolean or null can be sent`,
      path: pointer,
    };
  }

  /**
   * `QUERYSTRING_WITH_QUERY_CREDENTIAL`, one per scheme: the operation's
   * whole-query parameter is serialized in a media type other than
   * `application/x-www-form-urlencoded`, so the query string has no
   * name=value pairs, yet a security scheme can send an API key in the query
   * string. `buildHttpRequest` refuses to combine them, so a call
   * authenticating with that scheme fails. The tool is still made.
   */
  private wholeQueryCredentialDiagnostics(
    pathStr: string,
    entry: OperationEntry,
    analysis: ParameterAnalysis,
    pointerOf: (slot: ParameterSlot) => string,
    securityRequirements: SecurityRequirement[] | undefined,
  ): SpecDiagnostic[] {
    const querystring = analysis.effective.find((slot) => ownProperty(slot.parameter, 'in') === 'querystring');
    if (querystring === undefined) return [];
    // A checked querystring parameter has a media type
    const { mediaType } = readParameterContent(querystring.parameter) as { mediaType: string };
    if (classifyMediaType(mediaType) === 'form') return [];
    const schemes = new Set(
      (securityRequirements ?? []).filter((r) => r.type === 'apiKey' && r.in === 'query').map((r) => r.scheme),
    );
    return [...schemes].map((scheme) => ({
      severity: 'warning' as const,
      code: DIAGNOSTIC_CODES.QUERYSTRING_WITH_QUERY_CREDENTIAL,
      message:
        `${operationLabel(entry.method, pathStr)}: parameter ${describeValue(ownProperty(querystring.parameter, 'name'))} ` +
        `holds the whole query string as ${describeValue(mediaType)}, which has no name=value pairs, but security ` +
        `scheme ${describeValue(scheme)} sends its API key in the query string; a call using that scheme cannot be ` +
        `built (send the key in a header or a cookie, or use application/x-www-form-urlencoded)`,
      path: pointerOf(querystring),
    }));
  }

  /** The diagnostic skipping an operation whose parameters break a querystring rule; `pointer` locates `problem.slot`. */
  private querystringDiagnostic(
    pathStr: string,
    entry: OperationEntry,
    problem: QuerystringProblem,
    pointer: string,
  ): SpecDiagnostic {
    const label = operationLabel(entry.method, pathStr);
    const name = describeValue(ownProperty(problem.slot.parameter, 'name'));
    let message: string;
    if (problem.code === 'MULTIPLE_QUERYSTRING_PARAMETERS') {
      message =
        `${label}: ${problem.querystrings} parameters are in: querystring (path-level ones included), but at most ` +
        `one is allowed, as each holds the whole query string; the operation makes no tool`;
    } else if (problem.code === 'QUERYSTRING_WITH_QUERY_PARAMETERS') {
      message =
        `${label}: parameter ${name} is in: querystring, which holds the whole query string, but the operation also ` +
        `has parameters in: query (path-level ones included); the operation makes no tool`;
    } else {
      const content = readParameterContent(problem.slot.parameter);
      const found =
        content.kind === 'absent'
          ? 'no content'
          : content.kind === 'empty'
            ? 'a content with no media type'
            : `a content that is not a map of media types (${describeValue((content as { value: unknown }).value)})`;
      message =
        `${label}: parameter ${name} is in: querystring but has ${found}; it must define content with one media ` +
        `type, which serializes the whole query string; the operation makes no tool`;
    }
    return { severity: 'warning', code: DIAGNOSTIC_CODES[problem.code], message, path: pointer };
  }

  /**
   * `REQUIRED_INPUT_ACCEPTS_NOTHING`, one per required input (a parameter, a
   * body property or a whole body) whose schema accepts no value: `false`, or
   * `{ not: {} }` (`isNeverSchema`). No call of the tool can be valid; it is
   * still made, as the document describes it.
   */
  private requiredInputDiagnostics(pathStr: string, entry: OperationEntry, inputSchema: JsonSchema): SpecDiagnostic[] {
    const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
    return required
      .filter((key) => isNeverSchema(ownProperty(inputSchema.properties, key)))
      .map((key) => ({
        severity: 'warning' as const,
        code: DIAGNOSTIC_CODES.REQUIRED_INPUT_ACCEPTS_NOTHING,
        message:
          `${operationLabel(entry.method, pathStr)}: the required input ${describeValue(key)} accepts no value (its ` +
          `schema is false, or { not: {} }), so no call of the tool can succeed; the tool is still made`,
        path: operationPointer(pathStr, entry),
      }));
  }

  /**
   * Why a request body is left out of the tool's input: its `content` lists no
   * media type (`REQUEST_BODY_WITHOUT_MEDIA_TYPE`), or the media type it is
   * read in declares `itemSchema` (OpenAPI 3.2, a streamed upload) and no
   * `schema` (`UNSUPPORTED_STREAMING_REQUEST_BODY`).
   */
  private ignoredRequestBodyDiagnostic(pathStr: string, entry: OperationEntry): SpecDiagnostic | undefined {
    const content = ownProperty(ownProperty(entry.operation, 'requestBody'), 'content');
    if (!isSpecObject(content)) return undefined;
    const mediaType = requestBodyMediaType(entry.method, content);
    // A Swagger 2.0 body always converts with a media type, so this is a 3.x document's
    if (mediaType === undefined) {
      return {
        severity: 'warning',
        code: DIAGNOSTIC_CODES.REQUEST_BODY_WITHOUT_MEDIA_TYPE,
        message:
          `${operationLabel(entry.method, pathStr)}: the request body lists no media type; ` +
          'the tool takes no body input',
        path: appendPointer(operationPointer(pathStr, entry), 'requestBody', 'content'),
      };
    }
    // The resolver reads the body when its media type has a schema (`false` included), or neither it nor `itemSchema`
    const media = ownProperty(content, mediaType);
    if (!isSpecObject(media) || isPresentSchema(media['schema'])) return undefined;
    const itemSchema = ownProperty(media, 'itemSchema');
    if (itemSchema === undefined || itemSchema === null) return undefined;
    return {
      severity: 'warning',
      code: DIAGNOSTIC_CODES.UNSUPPORTED_STREAMING_REQUEST_BODY,
      message:
        `${operationLabel(entry.method, pathStr)}: the request body's media type ${describeValue(mediaType)} ` +
        `declares only itemSchema (a streamed body), which is not supported; the tool takes no body input`,
      path: appendPointer(operationPointer(pathStr, entry), 'requestBody', 'content', mediaType, 'itemSchema'),
      // A Swagger 2.0 document has no request body: it is one of the conversion's, which never
      // declares itemSchema, so this is defensive
      /* c8 ignore next */
      ...(this.swagger ? { document: 'converted' as const } : {}),
    };
  }

  /**
   * Build the tool for one operation (an entry of `walkPathItem` or
   * `getOperation`) of the initialized document
   */
  private buildTool(
    pathStr: string,
    loadedPathItem: PathItemObject,
    loadedEntry: OperationEntry,
    options: GenerateOptions,
    run: RunBudget,
  ): McpOpenAPITool {
    run.next();
    const document = this.getDocument();
    const { pathItem, entry: readEntry } = this.withReferencesRead(loadedPathItem, loadedEntry);
    // The conversion of a Swagger 2.0 document leaves out `parameters` that are no list, so the 2.0 document is asked
    const writtenPathItem = this.swagger ? ownProperty(this.declaredDocument().paths, pathStr) : pathItem;
    const written = this.swagger ? ownProperty(writtenPathItem, readEntry.method) : readEntry.operation;
    const unreadable =
      unreadableParameters(writtenPathItem, jsonPointer('paths', pathStr)) ??
      unreadableParameters(written, operationPointer(pathStr, readEntry));
    if (unreadable !== undefined) {
      throw this.skipOperation(unreadable, { path: pathStr, method: readEntry.method });
    }
    const fields = readOperationFields(readEntry.operation, operationPointer(pathStr, readEntry));
    const entry = { ...readEntry, operation: fields.operation };
    // The canonical method from here on: lowercase for a fixed field, the
    // additionalOperations key as written
    const { method, operation } = entry;

    const parameterCheck = this.checkParameters(pathStr, entry, pathItem);
    if (parameterCheck.skip !== undefined) {
      throw this.skipOperation(parameterCheck.skip, { path: pathStr, method });
    }
    this.checkServers(operation, operationPointer(pathStr, entry));
    for (const diagnostic of requestBodyTypeDiagnostics(operation, operationPointer(pathStr, entry))) {
      this.addDiagnostic(diagnostic);
    }
    this.checkUnresolvedReferences(pathStr, entry);
    const ignoredBody = this.ignoredRequestBodyDiagnostic(pathStr, entry);
    if (ignoredBody !== undefined) this.addDiagnostic(ignoredBody);
    const pathParameterList = ownProperty(pathItem, 'parameters') ?? [];
    if (!Array.isArray(pathParameterList)) {
      fields.diagnostics.push(
        fieldTypeDiagnostic('parameters must be an array', pathParameterList, jsonPointer('paths', pathStr, 'parameters')),
      );
    }
    for (const diagnostic of fields.diagnostics) this.addDiagnostic(diagnostic);

    // Extract security requirements, once: both the mapper and the metadata
    // read them (an operation's own `security` list replaces the document's)
    let securityRequirements: SecurityRequirement[] | undefined = undefined;
    let securityAlternatives: SecurityRequirement[][] | undefined = undefined;
    const ownSecurity: unknown = operation.security;
    if (ownSecurity !== undefined && ownSecurity !== null && !Array.isArray(ownSecurity)) {
      this.addDiagnostic({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.INVALID_SECURITY_REQUIREMENT,
        message:
          `${operationLabel(method, pathStr)}: security must be a list of Security Requirements, found ` +
          `${describeValue(ownSecurity)}; the document's requirements apply`,
        path: appendPointer(operationPointer(pathStr, entry), 'security'),
      });
    }
    const operationSecurity = Array.isArray(ownSecurity);
    const securitySpec = operationSecurity ? ownSecurity : document.security;
    if (securitySpec) {
      const securityPointer = operationSecurity ? appendPointer(operationPointer(pathStr, entry), 'security') : '/security';
      const extracted = this.extractSecurityRequirements(securitySpec, document, securityPointer);
      // Whatever stands beside it, `{}` too: a tool without it would take the credentials that are left for all there are
      const unreadable = extracted.unreadable.map(
        ({ problem, path }): SpecDiagnostic => ({
          severity: 'warning',
          code: DIAGNOSTIC_CODES.INVALID_SECURITY_REQUIREMENT,
          message: `${operationLabel(method, pathStr)}: ${problem}; the operation makes no tool`,
          path,
        }),
      );
      for (const diagnostic of unreadable) this.addDiagnostic(diagnostic);
      if (unreadable.length > 0) throw this.skipOperation(unreadable[0], { path: pathStr, method });
      if (extracted.unsatisfiable) {
        throw this.skipOperation(
          {
            severity: 'warning',
            code: DIAGNOSTIC_CODES.UNSATISFIABLE_SECURITY,
            message:
              `${operationLabel(method, pathStr)}: none of its Security Requirements can be satisfied (each names a ` +
              `scheme components.securitySchemes does not define, or is not an object), so no way to authenticate ` +
              `is known; the operation makes no tool`,
            path: operationPointer(pathStr, entry),
          },
          { path: pathStr, method },
        );
      }
      securityRequirements = extracted.requirements;
      // Kept only for a choice: one requirement object is what `security` already says
      if (extracted.alternatives.length > 1) securityAlternatives = extracted.alternatives;
    }
    for (const diagnostic of this.wholeQueryCredentialDiagnostics(
      pathStr,
      entry,
      parameterCheck.analysis,
      parameterCheck.pointerOf,
      securityRequirements,
    )) {
      this.addDiagnostic(diagnostic);
    }

    // Schema limits: conversion stops descending at the same depth the final
    // truncation cuts at (so work stays bounded by what the output keeps), and
    // both phases share the node budget
    const { maxDepth: maxSchemaDepth, maxNodes: maxSchemaNodes } = resolveSchemaLimits(options);
    const schemaConversion = (depth: number) => {
      const sharedBudget = { nodes: 0, maxNodes: maxSchemaNodes * SHARED_CONVERSION_BUDGET_FACTOR };
      shareMemory(sharedBudget, this.conversionMemory);
      return { maxDepth: depth, maxNodes: maxSchemaNodes, sharedBudget };
    };

    // Format resolution, then depth truncation (applied last, so the final
    // schemas are bounded). Floor of 1: depth 0 would strip the ROOT
    // inputSchema's properties while the mapper still lists every parameter.
    // Truncation also materializes the conversion's shared subschemas into
    // independent copies.
    const formatResolvers = {
      ...(options.resolveFormats ? BUILTIN_FORMAT_RESOLVERS : {}),
      ...options.formatResolvers,
    };
    const hasFormatResolvers = Object.keys(formatResolvers).length > 0;
    // Each schema (input, output, stream item) is converted, its formats
    // resolved, and cut at maxSchemaDepth or, when that exceeds the node
    // budget, at the deepest depth that fits. A conversion at maxSchemaDepth
    // serves any smaller depth as well (truncation removes all that the two
    // conversions differ in), so it is redone only when it was itself over the
    // budget; otherwise only the truncation is. At each depth, a schema over
    // the budget is tried as what `lighter` leaves of it first.
    const fit = <T>(
      what: string,
      convert: (conversion: SchemaConversionOptions) => T,
      schemaOf: (converted: T) => JsonSchema | undefined,
      lighter: (converted: T, schema: JsonSchema) => JsonSchema | undefined = () => undefined,
    ): { converted: T; finished: JsonSchema | undefined; depth: number } => {
      let atMaxDepth: { converted: T; formatted: JsonSchema | undefined } | undefined;
      const { value, depth } = fitSchemaDepth(
        maxSchemaDepth,
        (depth) => {
          let prepared = atMaxDepth;
          if (!prepared) {
            const conversion = schemaConversion(depth);
            const converted = run.counting(conversion.sharedBudget, () => convert(conversion));
            const schema = schemaOf(converted);
            const formatted = schema && hasFormatResolvers ? resolveSchemaFormats(schema, formatResolvers) : schema;
            prepared = { converted, formatted };
            if (depth === maxSchemaDepth) atMaxDepth = prepared;
          }
          const { converted, formatted } = prepared;
          const finished =
            formatted &&
            stepWithinBudget(
              formatted,
              (schema) => run.truncate(schema, depth, maxSchemaNodes),
              () => lighter(converted, formatted),
            );
          return { converted, finished };
        },
        (error) => {
          throw new SchemaError(
            `The ${what} of ${operationLabel(method, pathStr)} exceeds the node budget of ${maxSchemaNodes} ` +
              `(maxSchemaNodes) even cut at depth 1 (maxSchemaDepth ${maxSchemaDepth} was tried first): shared or ` +
              `recursive $refs expand into more schema nodes than allowed. Raise maxSchemaNodes.`,
            { ...error.context, maxNodes: maxSchemaNodes, maxSchemaDepth, schema: what },
          );
        },
      );
      return { ...value, depth };
    };

    // Filter out ReferenceObjects from parameters (an operation was found, so
    // the path item is an object)
    // The lists as checked: a number or boolean `name` read as its text
    const pathParameters = (parameterCheck.pathLevel as Array<ParameterObject | ReferenceObject>).filter(
      (p): p is ParameterObject => !isReferenceObject(p),
    );
    const checkedOperation =
      Array.isArray(operation.parameters) && parameterCheck.operationLevel !== operation.parameters
        ? { ...operation, parameters: parameterCheck.operationLevel as typeof operation.parameters }
        : operation;
    const requestBody = requestBodyInput(method, operation.requestBody);
    const resolvedOperation = requestBody === operation.requestBody ? checkedOperation : { ...checkedOperation, requestBody };

    // Resolve parameters
    const input = fit(
      'input schema',
      (conversion) =>
        new ParameterResolver(options.namingStrategy, {
          includeExamples: options.includeExamples,
          schemaConversion: conversion,
        }).resolve(
          resolvedOperation,
          pathParameters,
          securityRequirements,
          options.includeSecurityInInput,
          securityAlternatives,
        ),
      (resolved) => resolved.inputSchema,
      (resolved, schema) => withoutBodyExamples(resolved.inputSchema, schema),
    );
    const { inputSchema, mapper, ignored } = input.converted;
    for (const diagnostic of this.requiredInputDiagnostics(pathStr, entry, inputSchema)) this.addDiagnostic(diagnostic);
    for (const parameter of ignored) {
      this.addDiagnostic({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.PARAMETER_IGNORED,
        message:
          `${operationLabel(entry.method, pathStr)}: the ${parameter.in} parameter ${describeValue(parameter.name)} ` +
          `is not an input of the tool: ${parameter.reason}`,
        path: operationPointer(pathStr, entry),
      });
    }

    // Build response schema, and the streamed response's item schema (OpenAPI
    // 3.2 `itemSchema`), which is reported in metadata, never as outputSchema
    for (const key of Object.keys(isSpecObject(operation.responses) ? operation.responses : {})) {
      if (key === 'default' || key.startsWith('x-') || readStatusKey(key) !== undefined) continue;
      this.addDiagnostic({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.INVALID_RESPONSE_KEY,
        message:
          `${operationLabel(entry.method, pathStr)}: the response key ${describeValue(key)} is no status code (three ` +
          `digits from 100 to 599), range (2XX) or default; the response is ignored`,
        path: appendPointer(operationPointer(pathStr, entry), 'responses', key),
      });
    }
    const output = fit(
      'output schema',
      (conversion) => new ResponseBuilder(options, conversion).build(operation.responses),
      (schema) => schema,
    );
    const outputSchema = output.converted;
    const stream = fit(
      'stream item schema',
      (conversion) => new ResponseBuilder(options, conversion).buildStream(operation.responses),
      (responseStream) => responseStream?.itemSchema,
    );
    const responseStream = stream.converted;
    // Read now: the naming callback below receives `operation` and may change it
    const responseStatuses = new ResponseBuilder(options).statuses(operation.responses);
    // A schema cut shallower than maxSchemaDepth is reported once the tool is made (see the end)
    const reducedDepths = (
      [
        ['input schema', input.depth],
        ['output schema', output.depth],
        ['stream item schema', stream.depth],
      ] as const
    ).filter(([, depth]) => depth !== maxSchemaDepth);
    const pointerOf = (what: ToolSchemaName): string => {
      const pointer = operationPointer(pathStr, entry);
      return what === 'input schema' ? pointer : appendPointer(pointer, 'responses');
    };

    // Extension overrides (x-speakeasy-mcp < x-mcp < x-frontmcp); their meta
    // shares the node budget, as $refs in it are dereferenced too
    const overrides = extractExtensionOverrides(operation, { maxMetaNodes: maxSchemaNodes });

    // Generate tool name (an extension name override takes the operationId's
    // place, including as the value passed to a custom toolNameGenerator)
    const name = this.generateToolName(pathStr, method, overrides.name ?? operation.operationId, options, operation);

    // Generate description (extension override > strategy)
    const description =
      overrides.description ??
      composeDescription(
        operation,
        method,
        pathStr,
        options.descriptionStrategy ?? 'summaryOnly',
        splitBodyDescription(operation, mapper),
      );

    // Display title (MCP Tool.title): extension override, else operation summary. Only text: a client
    // refuses the whole tool list over one title that is `null` or a number
    const title = overrides.title ?? textOf(operation.summary);

    // Annotations: HTTP-method inference (opt-out) + extension overrides on top.
    // `method` is canonical, so a generateTool(path, 'GET') call infers like 'get'.
    const inferred = options.inferAnnotations !== false ? inferAnnotationsFromMethod(method) : undefined;
    const annotations =
      inferred || overrides.annotations ? { ...inferred, ...overrides.annotations } : undefined;

    // Extract metadata
    const metadata = this.extractMetadata(
      pathStr,
      method,
      operation,
      document,
      ownProperty(pathItem, 'servers'),
      responseStatuses,
      securityRequirements,
    );
    if (securityAlternatives) metadata.securityAlternatives = securityAlternatives;

    // The schemas with formats resolved and depth bounded (see `finishSchema`);
    // the stream's item schema goes through every step an output schema does
    let resolvedInputSchema = input.finished!;
    removeInvalidMcpHeaders(resolvedInputSchema, this.apiKeyHeaders());
    let resolvedOutputSchema = output.finished;
    let itemSchema = stream.finished;

    // A component used twice brings its `$id` or `$anchor` twice, which a client refuses. With
    // `dereference: false` a `$ref` may still use the name, so it stays
    if (this.options.dereference && (options.formatResolvers || (this.schemaNames ??= holdsSchemaNames(document)))) {
      for (const schema of [resolvedInputSchema, resolvedOutputSchema, itemSchema]) {
        if (schema) dropSchemaNames(schema);
      }
    }

    // Trimming controls (after depth truncation, before client targets so the
    // dialect transforms see the final trimmed shape). Description caps run
    // BEFORE limitProperties so the "[N properties omitted]" notes survive.
    // ROOT input properties are mapper-backed parameters — dropping one makes required calls impossible, so a
    // step that drops properties applies to each parameter subtree; the parameter list itself is never trimmed
    const belowInputRoot = (schema: JsonSchema, step: (subtree: JsonSchema) => JsonSchema): JsonSchema => {
      const stepped: Record<string, JsonSchema> = {};
      // The input root always holds its parameters (`ParameterResolver.resolve`)
      for (const [key, value] of Object.entries(schema.properties!)) setOwnProperty(stepped, key, step(value as JsonSchema));
      return { ...schema, properties: stepped };
    };
    // Which schemas show fewer examples than the document gives them (`MarkedValues`)
    const withLostExamples = new Set<ToolSchemaName>();
    const checkExamples = (what: ToolSchemaName, schema: JsonSchema): JsonSchema => {
      if (hasLostExamples(schema)) withLostExamples.add(what);
      return schema;
    };
    checkExamples('input schema', inputSchema);
    if (outputSchema) checkExamples('output schema', outputSchema);
    if (responseStream) checkExamples('stream item schema', responseStream.itemSchema);
    const applyTrim = (schema: JsonSchema, what: ToolSchemaName): JsonSchema => {
      const isInputRoot = what === 'input schema';
      // A readOnly property is never sent in a request, a writeOnly one never returned (OpenAPI Schema Object)
      const omitMarked = (subtree: JsonSchema): JsonSchema =>
        checkExamples(what, SchemaBuilder.omitMarkedProperties(subtree, isInputRoot ? 'readOnly' : 'writeOnly'));
      let trimmed = isInputRoot ? belowInputRoot(schema, omitMarked) : omitMarked(schema);
      if (options.stripExamples) trimmed = SchemaBuilder.stripExamples(trimmed);
      if (options.maxDescriptionLength !== undefined) {
        trimmed = SchemaBuilder.capDescriptions(trimmed, options.maxDescriptionLength);
      }
      if (options.maxProperties !== undefined) {
        const limit = (subtree: JsonSchema): JsonSchema => SchemaBuilder.limitProperties(subtree, options.maxProperties!);
        trimmed = isInputRoot ? belowInputRoot(trimmed, limit) : limit(trimmed);
      }
      return trimmed;
    };
    resolvedInputSchema = applyTrim(resolvedInputSchema, 'input schema');
    if (resolvedOutputSchema) resolvedOutputSchema = applyTrim(resolvedOutputSchema, 'output schema');
    if (itemSchema) itemSchema = applyTrim(itemSchema, 'stream item schema');

    // Response-shaping hints, from the responses as they are before a client target rewrites them
    const responseHints = detectResponseHints(
      resolvedOutputSchema,
      responseStatuses,
      mapper,
      inputSchema,
      responseStream !== undefined,
    );
    if (responseHints) {
      metadata.responseHints = responseHints;
    }

    // Client dialect transforms (final step — the emitted schemas must be
    // exactly what the targeted client accepts)
    if (options.target) {
      // Inlining local $refs expands each definition once per reference: bounded like the schemas
      const { target } = options;
      const trimmedInputSchema = resolvedInputSchema;
      resolvedInputSchema = stepWithinBudget(
        trimmedInputSchema,
        (schema) => run.applyTarget(schema, target, maxSchemaNodes),
        () => withoutBodyExamples(inputSchema, trimmedInputSchema),
      );
      if (resolvedOutputSchema) resolvedOutputSchema = run.applyTarget(resolvedOutputSchema, target, maxSchemaNodes);
      if (itemSchema) itemSchema = run.applyTarget(itemSchema, target, maxSchemaNodes);
    }

    // Optional compact response summary appended to the description
    let finalDescription = description;
    if (options.appendResponseSummary && resolvedOutputSchema) {
      const summary = summarizeOutputSchema(resolvedOutputSchema);
      if (summary) {
        finalDescription = `${finalDescription}\n\nReturns: ${summary}`;
      }
    }

    // TypeScript call contract (computed on the FINAL schemas)
    if (options.emitTypeSignatures) {
      // A declaration repeats the texts of both schemas
      run.hold(resolvedInputSchema, resolvedOutputSchema, itemSchema);
      metadata.typescript = emitToolTypeScript(name, finalDescription, resolvedInputSchema, resolvedOutputSchema, {
        // Print at least as deep as the schemas were truncated, so the
        // emitted types never collapse levels the schema still carries.
        maxDepth: Math.max(1, options.maxSchemaDepth ?? 10),
      });
    }

    // Values from the spec outside the schemas — the title, the mapper's
    // encodings, the metadata (tags, servers, externalDocs, x-frontmcp, ...),
    // and _meta's operation entry — are copied like schema values: into fresh
    // trees that share nothing with the document, bounded by the node budget
    // because a `$ref` resolved inside one can expand exponentially
    const valueBudget: CopyBudget = {
      maxNodes: maxSchemaNodes,
      nodes: 0,
      exceeded: () => {
        throw new SchemaError(
          `The metadata of ${operationLabel(method, pathStr)} exceeds the node budget of ${maxSchemaNodes} ` +
            `(maxSchemaNodes): with its $refs resolved, a value copied from the spec (tags, servers, externalDocs, ` +
            `x-frontmcp, request encodings, ...) expands into more nodes than allowed.`,
          { maxNodes: maxSchemaNodes },
        );
      },
    };
    const copyValue = <T>(value: T, label: string, omitPrototypeKeys = false): T =>
      copyJsonValue(value, valueBudget, { label, omitPrototypeKeys }) as T;
    // The mapper has an entry per parameter, built here: only the objects in
    // it (serialization, encodings, security) can hold values from the spec,
    // so only they count — a wide body must not exhaust the budget
    const copyEntry = (entry: ParameterMapper): ParameterMapper => {
      const copy = { ...entry } as Record<string, unknown>;
      // Made for this tool, and the same in each entry: a copy for each would be entries times certificates
      const certificates = entry.security?.clientCertificates;
      if (certificates) copy['security'] = { ...entry.security, clientCertificates: [] };
      for (const key of Object.keys(copy)) {
        const value = copy[key];
        if (value !== null && typeof value === 'object') copy[key] = copyValue(value, 'A parameter mapper entry');
      }
      const copied = copy as unknown as ParameterMapper;
      if (certificates) copied.security!.clientCertificates = certificates;
      return copied;
    };

    // MCP `_meta`: generated operation entry (opt-in) + extension pass-through (always)
    let toolMeta: Record<string, unknown> | undefined;
    if (overrides.meta) {
      // Extension meta may not claim the generated reserved namespace —
      // consumers must be able to trust `dev.agentfront.openapi/*` entries
      toolMeta = {};
      for (const [key, value] of Object.entries(overrides.meta)) {
        if (!key.startsWith('dev.agentfront.openapi/')) {
          toolMeta[key] = value;
        }
      }
    }
    if (options.emitMeta) {
      const info = document.info as Record<string, unknown> | undefined;
      toolMeta = {
        ...toolMeta,
        'dev.agentfront.openapi/operation': copyValue(
          {
            path: pathStr,
            method,
            ...(operation.operationId !== undefined && { operationId: operation.operationId }),
            ...(operation.tags && { tags: operation.tags }),
            ...(operation.deprecated !== undefined && { deprecated: operation.deprecated }),
            ...(typeof info?.['title'] === 'string' && { specTitle: info['title'] }),
            ...(typeof info?.['version'] === 'string' && { specVersion: info['version'] }),
          },
          'The _meta operation entry',
          true,
        ),
      };
    }
    if (toolMeta && Object.keys(toolMeta).length === 0) {
      toolMeta = undefined;
    }

    // Icons: extension-supplied wins; document logo only on explicit opt-in
    const icons =
      overrides.icons ?? (options.inheritDocumentIcons ? iconsFromInfoLogo(document.info) : undefined);

    const toolMetadata = copyValue(metadata, 'The tool metadata');
    if (responseStream) {
      // The item schema is a fresh tree already (depth truncation copies), like the output schema
      toolMetadata.responseStream = {
        statusCode: responseStream.statusCode,
        contentType: responseStream.contentType,
        itemSchema: itemSchema!,
      };
    }

    const tool: McpOpenAPITool = {
      name,
      ...(title !== undefined && { title: copyValue(title, 'The tool title') }),
      description: finalDescription,
      ...(annotations && { annotations }),
      ...(toolMeta && { _meta: toolMeta }),
      ...(icons && { icons }),
      inputSchema: resolvedInputSchema,
      outputSchema: resolvedOutputSchema,
      mapper: mapper.map(copyEntry),
      metadata: toolMetadata,
    };

    // The tool is made: a schema cut shallower is a finding about it, never about a skipped operation
    for (const [what, depth] of reducedDepths) {
      this.addDiagnostic({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.SCHEMA_DEPTH_REDUCED,
        message:
          `${operationLabel(method, pathStr)}: its ${what} exceeds the node budget of ${maxSchemaNodes} ` +
          `(maxSchemaNodes) at maxSchemaDepth ${maxSchemaDepth}, so it is cut at depth ${depth}; raise ` +
          `maxSchemaNodes to keep more of it`,
        path: pointerOf(what),
      });
    }
    // Without any example in the tool, none is missing
    for (const what of options.stripExamples ? [] : withLostExamples) {
      this.addDiagnostic({
        severity: 'warning',
        code: DIAGNOSTIC_CODES.EXAMPLES_OMITTED,
        message:
          `${operationLabel(method, pathStr)}: examples of its ${what} are left out: they and the schemas they belong ` +
          `to repeat so much that it takes too long to find the ${what === 'input schema' ? 'readOnly' : 'writeOnly'} ` +
          `values they must not show; a higher maxSchemaNodes (${maxSchemaNodes}) allows more time`,
        path: pointerOf(what),
      });
    }
    return tool;
  }

  /**
   * Check if an operation should be included. `operation` is as
   * `readOperationFields` reads it, `writtenId` its `operationId` as the
   * document has it: a number or a boolean names no tool, but what takes
   * operations out still sees it.
   */
  private shouldIncludeOperation(
    operation: OperationObject,
    writtenId: unknown,
    path: string,
    method: string,
    options: GenerateOptions,
    document: OpenAPIDocument,
    pathItem: PathItemObject,
  ): boolean {
    // Extension enable/exclude with root < path < operation precedence
    // (x-mcp at every level; the whole family at the operation level)
    if (!resolveExtensionEnabled(document, pathItem, operation)) {
      return false;
    }

    // Check deprecated
    if (operation.deprecated === true && !options.includeDeprecated) {
      return false;
    }

    // Method filters: a standard method in any case, an additional one as written
    if (options.includeMethods && !matchesMethodFilter(options.includeMethods, method, false)) {
      return false;
    }
    if (options.excludeMethods && matchesMethodFilter(options.excludeMethods, method, true)) {
      return false;
    }

    if (!matchesPathFilters(path, options)) {
      return false;
    }

    // Tag filters
    const tags = Array.isArray(operation.tags) ? operation.tags : [];
    if (options.includeTags && !tags.some((tag) => options.includeTags!.includes(tag))) {
      return false;
    }
    if (options.excludeTags && tags.some((tag) => options.excludeTags!.includes(tag))) {
      return false;
    }

    // Check operation ID filters
    if (options.includeOperations) {
      const operationId: unknown = operation.operationId;
      if (typeof operationId !== 'string' || !options.includeOperations.includes(operationId)) return false;
    }

    if (options.excludeOperations && operation.operationId) {
      if (options.excludeOperations.includes(operation.operationId)) {
        return false;
      }
    }
    const writtenText = scalarText(writtenId);
    if (options.excludeOperations && writtenText !== undefined) {
      // YAML reads `007` as 7 and `True` as true
      const isWritten = (id: string) => String(id).toLowerCase() === writtenText || Number(id) === writtenId;
      if (options.excludeOperations.some(isWritten)) return false;
    }

    // Read-only safety switch: the method must be safe, and an extension can only take an operation out
    if (
      options.readOnlyOnly &&
      (inferAnnotationsFromMethod(method).readOnlyHint !== true ||
        extractExtensionSettings(operation).annotations?.readOnlyHint === false)
    ) {
      return false;
    }

    // Custom filter
    if (options.filterFn) {
      return options.filterFn({
        ...operation,
        ...(writtenText !== undefined && { operationId: writtenText }),
        path,
        method,
      } as OperationWithContext);
    }

    return true;
  }

  /**
   * Generate a tool name
   */
  private generateToolName(
    path: string,
    method: HTTPMethod,
    operationId?: string,
    options: GenerateOptions = {},
    operation?: OperationObject,
  ): string {
    let rawName: string;

    if (options.namingStrategy?.toolNameGenerator) {
      rawName = options.namingStrategy.toolNameGenerator(path, method, operationId, operation);
    } else if (operationId) {
      rawName = operationId;
    } else {
      // Generate from path and method
      const sanitized = trimUnderscores(
        path
          .replace(/\{([^{}]+)\}/g, 'By_$1')
          .replace(/[^a-zA-Z0-9_]/g, '_')
          .replace(/_+/g, '_'),
      );

      rawName = `${method}_${sanitized}`;
    }

    // MCP name rules are hard client constraints, so they apply to every
    // source — operationIds and custom toolNameGenerator output included.
    return normalizeToolName(
      rawName,
      maxToolNameLength(options.maxToolNameLength),
      `${method} ${path}`,
    );
  }

  /**
   * Extract metadata from operation
   */
  private extractMetadata(
    path: string,
    method: HTTPMethod,
    operation: OperationObject,
    document: OpenAPIDocument,
    pathItemServers: unknown,
    responseStatuses: ResponseStatus[],
    securityRequirements: SecurityRequirement[] | undefined,
  ): ToolMetadata {
    const metadata: ToolMetadata = {
      path,
      method,
      operationId: operation.operationId,
      operationSummary: textOf(operation.summary),
      operationDescription: textOf(operation.description),
      // `null` (an empty `tags:` in YAML) is no tags
      tags: operation.tags ?? undefined,
      deprecated: operation.deprecated,
    };

    // Security requirements (extracted once by buildTool; copied with the metadata)
    if (securityRequirements) {
      metadata.security = securityRequirements;
    }

    // The servers of the operation, else of its path item, else of the document: the first list holding a server
    const servers = [operation.servers, pathItemServers, document.servers]
      .find((list): list is unknown[] => Array.isArray(list) && list.some(isSpecObject))
      ?.filter(isSpecObject);
    // A request may have a query in the host's URL, and none in a document's
    const mark = /^[^#]*\?/.test(this.options.baseUrl) && { fromBaseUrl: true };
    if (servers) {
      metadata.servers = servers.map((server) => {
        // OpenAPI 3.2 `name`, when the document gives a string
        const name = ownProperty(server, 'name');
        return {
          url: this.options.baseUrl || (server['url'] as string),
          ...(typeof name === 'string' && { name }),
          description: server['description'] as string | undefined,
          // A parsed document's maps hold no `undefined` values
          variables: server['variables'] as ServerInfo['variables'],
          ...mark,
        };
      });
    } else if (this.options.baseUrl) {
      metadata.servers = [{ url: this.options.baseUrl, ...mark }];
    }

    // Response status codes (0 for `default`); a range (`'2XX'`) is a string, listed apart
    const codes = responseStatuses.filter((code): code is number => typeof code === 'number');
    if (codes.length > 0) {
      metadata.responseStatusCodes = codes;
    }
    const ranges = responseStatuses.filter((code): code is ResponseStatusRange => typeof code === 'string');
    if (ranges.length > 0) {
      metadata.responseStatusRanges = ranges;
    }

    // External docs
    if (operation.externalDocs) {
      metadata.externalDocs = operation.externalDocs;
    }

    // FrontMCP extension (x-frontmcp)
    const operationWithExt = operation as WithExtensions<OperationObject>;
    if (operationWithExt['x-frontmcp']) {
      metadata.frontmcp = operationWithExt['x-frontmcp'] as ToolMetadata['frontmcp'];
    }

    return metadata;
  }

  /**
   * Extract security requirements. `pointer` locates `security` (the
   * operation's, or the document's `/security`) for diagnostics.
   *
   * `security` lists alternatives; each Security Requirement Object lists
   * schemes that are all required together. A scheme is found by component
   * name or, from OpenAPI 3.2, by a URI naming one of this document's schemes
   * (`findSecurityScheme`; reported under its component name, and named
   * twice in one object it counts once, with the scopes of both). An object
   * naming a scheme that is not found (a typo, another document's scheme)
   * cannot be satisfied, so the whole object is dropped, with one
   * `UNRESOLVED_SECURITY_SCHEME` per missing scheme; one that is not an
   * object is dropped with `INVALID_SECURITY_REQUIREMENT`. An empty object
   * (`{}`, no authentication) is kept. The kept objects' schemes are
   * returned, flattened as before.
   *
   * `unreadable` lists what cannot be read of a scheme that is defined: its
   * scopes (`readScopes`), or the `scheme` of an `http` scheme that is not
   * text. The caller makes no tool then: dropping the object alone would
   * change what the credentials beside it mean.
   *
   * `unsatisfiable` is true when `security` is not empty and every object was
   * dropped, and the document defines security schemes: earlier releases
   * failed such a tool (with a `TypeError`). A document defining no schemes
   * at all keeps the output it always had: its requirements are reported but
   * the tool is generated, with no security.
   */
  private extractSecurityRequirements(
    security: unknown,
    document: OpenAPIDocument,
    pointer: string,
  ): {
    requirements: SecurityRequirement[];
    alternatives: SecurityRequirement[][];
    unreadable: Array<{ problem: string; path: string }>;
    unsatisfiable: boolean;
  } {
    // Present but not a map (null, an array): defines no scheme, so every requirement naming one is unsatisfiable
    const schemes: unknown = document.components?.securitySchemes;
    if (!Array.isArray(security)) {
      // Not a list: without schemes there was never anything to read; with
      // them the tool fails, as it always has (now with a typed error)
      if (schemes === undefined) return { requirements: [], alternatives: [], unreadable: [], unsatisfiable: false };
      throw new GenerationError(
        `${pointer} must be an array of Security Requirement Objects, found ${describeValue(security)}`,
        { pointer },
      );
    }

    const alternatives: SecurityRequirement[][] = [];
    const unreadable: Array<{ problem: string; path: string }> = [];
    security.forEach((requirement: unknown, index: number) => {
      if (!isSpecObject(requirement)) {
        this.addDiagnostic({
          severity: 'warning',
          code: DIAGNOSTIC_CODES.INVALID_SECURITY_REQUIREMENT,
          message: `A Security Requirement must be an object, found ${describeValue(requirement)}; it is dropped`,
          path: appendPointer(pointer, index),
        });
        return;
      }
      const resolved: SecurityRequirement[] = [];
      // The component each scheme resolved to: a URI and a name can both name one
      const byComponent = new Map<string, SecurityRequirement>();
      let satisfiable = true;
      for (const [scheme, value] of Object.entries(requirement)) {
        const found = this.findSecurityScheme(scheme, schemes);
        if ('scheme' in found) {
          const of = `security scheme ${describeValue(scheme)}`;
          const path = appendPointer(pointer, index, scheme);
          const read = readScopes(value, of);
          if (read === undefined) {
            unreadable.push({ problem: `the scopes of ${of} must be an array, found ${describeValue(value)}`, path });
            continue;
          }
          const { scopes, problem } = read;
          if (problem !== undefined) {
            this.addDiagnostic(fieldTypeDiagnostic(problem.rule, problem.found, path, problem.reading));
          }
          const seen = byComponent.get(found.name);
          if (seen === undefined && found.scheme['type'] === 'mutualTLS') {
            this.addDiagnostic({
              severity: 'info',
              code: DIAGNOSTIC_CODES.UNSUPPORTED_SECURITY_SCHEME,
              message:
                `Security scheme ${describeValue(found.name)} is mutualTLS: the HTTP client presents the client ` +
                `certificate (SecurityContext.clientCertificate), so the tool has no input for it`,
              path: appendPointer(pointer, index, scheme),
            });
          }
          if (seen === undefined) {
            const entry = this.toSecurityRequirement(found.name, scopes, found.scheme);
            byComponent.set(found.name, entry);
            resolved.push(entry);
          } else {
            // Both are required together, so the scopes of both are
            seen.scopes = [...new Set([...(seen.scopes as string[]), ...scopes])];
          }
          continue;
        }
        if (found.code === DIAGNOSTIC_CODES.INVALID_SECURITY_REQUIREMENT) {
          unreadable.push({
            problem: `a Security Requirement names scheme ${describeValue(scheme)}, which ${found.problem}`,
            path: appendPointer(pointer, index, scheme),
          });
          continue;
        }
        satisfiable = false;
        this.addDiagnostic({
          severity: 'warning',
          code: found.code ?? DIAGNOSTIC_CODES.UNRESOLVED_SECURITY_SCHEME,
          message:
            `Security Requirement names scheme ${describeValue(scheme)}, which ${found.problem}; the requirement ` +
            `cannot be satisfied and is dropped with every scheme it combines`,
          path: appendPointer(pointer, index, scheme),
        });
      }
      if (satisfiable) alternatives.push(resolved);
    });
    return {
      requirements: alternatives.flat(),
      alternatives,
      unreadable,
      unsatisfiable: schemes !== undefined && security.length > 0 && alternatives.length === 0,
    };
  }

  /**
   * The Security Scheme Object a Security Requirement key names, with the
   * component name it is reported under, or why none is found (for an
   * `UNRESOLVED_SECURITY_SCHEME` message: "names scheme X, which ...").
   *
   * A key that is the name of a component of `components.securitySchemes` is
   * that component, always: OpenAPI 3.2 gives the name precedence over a URI.
   * In a document declaring OpenAPI 3.2 or later, another key that holds `:`,
   * `/` or `#` is read as a URI reference (`resolveSecuritySchemeUri`): it
   * names the component `<name>` when it resolves to this document with the
   * fragment `/components/securitySchemes/<name>`. A key without those
   * characters (`foo`) could only be a relative reference to another
   * document, so it is reported simply as not defined. Another document's
   * schemes are never read.
   */
  private findSecurityScheme(
    key: string,
    schemes: unknown,
  ): FoundSecurityScheme {
    // Own properties only: a scheme named `constructor` is not Object's
    const schemeNamed = (name: string): FoundSecurityScheme | undefined => {
      const value = this.readReference(ownProperty(schemes, name));
      if (isReferenceObject(value)) {
        return { problem: `is a reference that was not resolved (${this.referenceProblem(value)})` };
      }
      return isSpecObject(value) ? sendableScheme(name, value) : undefined;
    };
    const byName = schemeNamed(key);
    if (byName) return byName;
    const notDefined = 'components.securitySchemes does not define';
    if (!/[:#/]/.test(key)) return { problem: notDefined };
    const family = this.specVersion.family;
    if (family === undefined || !isFeatureAvailable('securitySchemeUri', family)) {
      return { problem: `${notDefined} (a scheme named by URI needs OpenAPI 3.2 or later)` };
    }
    const target = resolveSecuritySchemeUri(key, this.documentBase);
    if ('problem' in target) return { problem: `${notDefined}, and read as a URI it ${target.problem}` };
    const byUri = schemeNamed(target.name);
    if (byUri) return byUri;
    return {
      problem: `names the scheme ${describeValue(target.name)} of this document by URI, but ${notDefined} it`,
    };
  }

  /**
   * The headers (in lower case) the API key schemes of the document send
   * their key in. A header parameter of that name takes a credential, also
   * when the security of its operation does not name the scheme.
   */
  private apiKeyHeaders(): ReadonlySet<string> {
    if (this.apiKeyHeaderNames === undefined) {
      const names = new Set<string>();
      const schemes: unknown = this.getDocument().components?.securitySchemes;
      for (const declared of isSpecObject(schemes) ? Object.values(schemes) : []) {
        const scheme = this.readReference(declared);
        if (!isSpecObject(scheme) || scheme['type'] !== 'apiKey' || scheme['in'] !== 'header') continue;
        if (typeof scheme['name'] === 'string') names.add(scheme['name'].toLowerCase());
      }
      this.apiKeyHeaderNames = names;
    }
    return this.apiKeyHeaderNames;
  }

  /** One resolved scheme of a Security Requirement, as tool metadata. */
  private toSecurityRequirement(scheme: string, scopes: string[], found: Record<string, unknown>): SecurityRequirement {
    const securityScheme = found as SecuritySchemeObject;

    // Typed as a plain string so the equality checks below narrow it to the known locations
    const apiKeyIn: string | undefined = 'in' in securityScheme ? securityScheme.in : undefined;
    const result: SecurityRequirement = {
      scheme,
      type: securityScheme.type as AuthType,
      scopes,
      name: 'name' in securityScheme ? securityScheme.name : undefined,
      in:
        apiKeyIn && (apiKeyIn === 'query' || apiKeyIn === 'header' || apiKeyIn === 'cookie') ? apiKeyIn : undefined,
    };

    // Add HTTP-specific metadata
    if (securityScheme.type === 'http') {
      // Of the values that are not text, `sendableScheme` lets only falsy ones through
      const httpScheme: unknown = ownProperty(found, 'scheme') ?? undefined;
      result.httpScheme = textOf(httpScheme);
      if (httpScheme !== undefined && result.httpScheme === undefined) {
        const rule = `The scheme of security scheme ${describeValue(scheme)} must be a string`;
        const path = jsonPointer('components', 'securitySchemes', scheme, 'scheme');
        this.addDiagnostic(fieldTypeDiagnostic(rule, httpScheme, path, 'it is read as absent, which is bearer'));
      }
      result.bearerFormat = 'bearerFormat' in securityScheme ? securityScheme.bearerFormat : undefined;
    }

    // Add description if available
    result.description = 'description' in securityScheme ? securityScheme.description : undefined;

    return result;
  }
}
