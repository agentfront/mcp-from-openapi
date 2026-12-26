import { UNSAFE_CHARACTER_CLASS } from 'openapi-spec';

/** Characters never put raw into a message: the spec layer's set, and lone surrogates (a cut can split a pair). */
const UNSAFE_MESSAGE_CHARACTERS = new RegExp(
  `[${UNSAFE_CHARACTER_CLASS}]|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]`,
  'g',
);

/**
 * `text` with each unsafe character (control, separator, bidirectional formatting, lone surrogate) as its `\uXXXX`
 * escape, so no newline or terminal escape sequence reaches a log. Ordinary text, quotes included, comes back unchanged.
 * Internal.
 */
export function printable(text: string): string {
  return text.replace(
    UNSAFE_MESSAGE_CHARACTERS,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Base error class for all library errors. A message can quote the document or the input, so it is one line without
 * characters a terminal or a log obeys (`printable`).
 */
export class OpenAPIToolError extends Error {
  public readonly context?: Record<string, any>;

  constructor(message: string, context?: Record<string, any>) {
    super(printable(message));
    this.name = this.constructor.name;
    this.context = context;

    // captureStackTrace is Node.js-specific, guard against non-Node environments
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

/**
 * Error thrown when loading an OpenAPI specification fails
 */
export class LoadError extends OpenAPIToolError {
  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
  }
}

/**
 * Error thrown when a spec URL or external `$ref` target is refused by the
 * SSRF guard: it targets — or resolves to — a loopback / private / link-local /
 * cloud-metadata address, uses a disallowed protocol, or is outside the
 * configured allow-list.
 *
 * Subclasses {@link LoadError} so it propagates cleanly out of `fromURL` (whose
 * catch re-throws `LoadError`) and so existing `instanceof LoadError` handling
 * keeps working, while still being independently catchable.
 */
export class SsrfError extends LoadError {
  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
  }
}

/**
 * Error thrown when parsing an OpenAPI specification fails
 */
export class ParseError extends OpenAPIToolError {
  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
  }
}

/**
 * Error thrown when validating an OpenAPI specification fails
 */
export class ValidationError extends OpenAPIToolError {
  public readonly errors?: any[];

  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
    this.errors = context?.['errors'];
  }
}

/**
 * Error thrown when generating a tool fails
 */
export class GenerationError extends OpenAPIToolError {
  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
  }
}

/**
 * Error thrown when an OpenAPI Overlay document is malformed or its JSONPath
 * target uses unsupported syntax
 */
export class OverlayError extends OpenAPIToolError {
  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
  }
}

/**
 * Why a request was refused ({@link RequestBuildError.code}), so that a program need not read the message. A code keeps
 * its meaning; a later release can add one, so treat a code you do not know like any other refusal.
 *
 * The tool or the options, which no input changes:
 *
 * - `INVALID_TOOL`: the tool is not of the shape the generator makes (its metadata, its path, an entry of its mapper);
 * - `INVALID_METHOD`: the method is no HTTP method, or `CONNECT`;
 * - `INVALID_BASE_URL`: the base URL is no http(s) URL a path can be added to;
 * - `UNRESOLVED_SERVER_VARIABLE`: a variable of the server URL has no default;
 * - `INVALID_MEDIA_TYPE`: the `contentType` of a mapper entry names no media type;
 * - `INVALID_ENCODING_OBJECT`: an Encoding Object that cannot be read;
 * - `INVALID_HEADER_NAME`, `INVALID_COOKIE_NAME`: a name that is no token;
 * - `UNSUPPORTED_RUNTIME`: the runtime has no `FormData` or `Blob`.
 *
 * The input:
 *
 * - `INVALID_INPUT`: it is not an object;
 * - `MISSING_PARAMETER`: a required parameter has no value;
 * - `UNRESOLVED_PATH_PARAMETER`: a `{name}` of the path has no value;
 * - `INVALID_PATH`: the path would name another resource than the operation's (a value that is empty, `.` or `..`, or
 *   holds a `/` or `\`);
 * - `UNSUPPORTED_VALUE`: a value its place, `style` or media type has no form for (an object where a text goes);
 * - `UNSUPPORTED_FILE`: a file or bytes where only a text or JSON can be sent;
 * - `INVALID_JSON`: a value JSON has no text for (a cycle, a BigInt, too deep or too long);
 * - `INVALID_TEXT`: a text with a lone surrogate, which has no UTF-8 form;
 * - `INVALID_HEADER_VALUE`, `INVALID_COOKIE_VALUE`: a character a header or a cookie cannot carry;
 * - `RESERVED_NAME`: a name in the input that another parameter, field or credential of the tool has, or the query of
 *   the path or of a `baseUrl`;
 * - `WHOLE_QUERY_CONFLICT`: a credential, or a query in the path of the document, beside a whole query that is one
 *   value.
 *
 * `REQUEST_BUILD_FAILED` is an error made without a code, which the library does not do.
 */
export type RequestBuildErrorCode =
  | 'INVALID_TOOL'
  | 'INVALID_METHOD'
  | 'INVALID_BASE_URL'
  | 'UNRESOLVED_SERVER_VARIABLE'
  | 'INVALID_MEDIA_TYPE'
  | 'INVALID_ENCODING_OBJECT'
  | 'INVALID_HEADER_NAME'
  | 'INVALID_COOKIE_NAME'
  | 'UNSUPPORTED_RUNTIME'
  | 'INVALID_INPUT'
  | 'MISSING_PARAMETER'
  | 'UNRESOLVED_PATH_PARAMETER'
  | 'INVALID_PATH'
  | 'UNSUPPORTED_VALUE'
  | 'UNSUPPORTED_FILE'
  | 'INVALID_JSON'
  | 'INVALID_TEXT'
  | 'INVALID_HEADER_VALUE'
  | 'INVALID_COOKIE_VALUE'
  | 'RESERVED_NAME'
  | 'WHOLE_QUERY_CONFLICT'
  | 'REQUEST_BUILD_FAILED';

/**
 * Error thrown when an HTTP request cannot be built from a tool's mapper
 * (missing required parameters, unserializable values, injection attempts).
 * `code` says which kind of refusal it is.
 */
export class RequestBuildError extends OpenAPIToolError {
  public readonly code: RequestBuildErrorCode;

  constructor(message: string, context?: Record<string, any>, code: RequestBuildErrorCode = 'REQUEST_BUILD_FAILED') {
    super(message, context);
    this.code = code;
  }
}

/**
 * Error thrown when an Arazzo document is malformed or cannot be resolved
 * against its sources. `path` is a JSON Pointer into the Arazzo document.
 */
export class ArazzoError extends OpenAPIToolError {
  public readonly path?: string;

  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
    this.path = context?.['path'];
  }
}

/**
 * Error thrown when a schema is invalid
 */
export class SchemaError extends OpenAPIToolError {
  constructor(message: string, context?: Record<string, any>) {
    super(message, context);
  }
}
