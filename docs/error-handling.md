# Error Handling

[Home](../README.md) | [Getting Started](./getting-started.md) | [API Reference](./api-reference.md)

---

## Error Hierarchy

All errors extend `OpenAPIToolError`, which extends `Error`:

```
OpenAPIToolError (base)
  ├── LoadError
  │     └── SsrfError
  ├── ParseError
  ├── ValidationError
  ├── GenerationError
  ├── RequestBuildError
  └── SchemaError
```

Every error carries a `context` property with structured details about the failure.

---

## Error Classes

### LoadError

Thrown when fetching from a URL or reading a file fails.

```typescript
try {
  const generator = await OpenAPIToolGenerator.fromURL('https://example.com/bad-url');
} catch (error) {
  if (error instanceof LoadError) {
    console.error(error.message);     // "Failed to load OpenAPI spec from URL: ..." (the parser's text, escaped)
    console.error(error.context?.url); // "https://example.com/bad-url"
    console.error(error.context?.status); // 404
  }
}
```

A `LoadOptions.documentUri` that is not an absolute `http`, `https` or `file` URI of at most 2,048 characters, without user information, fragment or (for `file:`) host, also throws a `LoadError`. It is checked first, before `fromURL` fetches or `fromFile` reads anything, and so are the options that say what may be read: `LoadOptions.refResolution.allowedHosts must be a list of strings, found an object`. `context.documentUri` holds the value as the message quotes it, cut, with `***@` for any user information and `?...` for a query. See [SSRF Prevention](./ssrf-prevention.md#documenturi).

The message and `context.url` show the URL without what can be secret, here and in an `SsrfError`: `***@` stands for a user name and a password, and `?...` for the query. A URL with a port and an `@` in its path (`http://localhost:4873/pkg@2/openapi.json`) is shown without its host, because the text before the `@` can be a password.

A request that failed is told by its code (`Failed to load OpenAPI spec from URL: the request failed (ECONNREFUSED)`), not by the message of the system, which holds the address the name led to. That message is in `context.originalError`: show it to no one who chose the URL. `fromFile` reads regular files only: a folder, a pipe or a device is refused (`it is not a regular file`).

**Context fields:** `url`, `filePath`, `status`, `originalError`, `documentUri`

### SsrfError

A `LoadError` thrown when the SSRF guard refuses the spec URL of `fromURL` (or a redirect hop of it). Catch it apart from other load failures, or let `instanceof LoadError` handle both. `context.reason` says why: `invalid-url`, `protocol`, `host-not-allowed`, `host-blocked`, `internal-address` (the host is an internal name or address), `resolved-address` (the name resolves to one), `dns-failed`, `too-large` (the body exceeds 10 MiB), `too-many-redirects` and `no-transport`.

```typescript
try {
  await OpenAPIToolGenerator.fromURL("http://169.254.169.254/latest/meta-data/");
} catch (error) {
  if (error instanceof SsrfError) {
    error.context?.reason; // 'internal-address'
  }
}
```

**Context fields:** `url`, `reason`

### ParseError

Thrown when YAML/JSON parsing fails, when `fromJSON` cannot copy its input, or when `$ref` dereferencing fails.

```typescript
try {
  const generator = await OpenAPIToolGenerator.fromYAML('invalid: yaml: : :');
} catch (error) {
  if (error instanceof ParseError) {
    console.error(error.message); // "Failed to parse YAML: ..."
  }
}
```

`fromJSON(json)` copies the object as JSON, and input that cannot be copied (it contains itself, holds a `BigInt`, or is nested too deeply for `JSON.stringify`) is a `ParseError` too: `Failed to read the JSON document: <why>`, with the original error in `context.originalError`.

A limit protects every loader from documents that are small as text but enormous once copied. A document whose shared values (YAML aliases, or objects reused in what you pass to `fromJSON`) would make its copy repeat more than 500,000 values is refused: `The document repeats shared values (YAML aliases or shared objects) that expand to more than 500000 values when copied`. From `fromYAML` and `fromJSON` this is a `ParseError`, from `fromURL` and `fromFile` a `LoadError`, from `fromArazzo` an `ArazzoError`. A document that reuses a few objects many times stays well below the limit. A refused one repeats too much data: reduce the repetition, or have its parts reference one definition with `$ref`, which is resolved without copying. (Cloning it does not help: a clone keeps the sharing.) The holes of a sparse array count too, as a copy writes each as `null`. An object given to `fromJSON` or `fromArazzo` may also repeat at most 250,000,000 characters of texts and names longer than 32 characters, since a parser can give one text in many places. Texts that are equal count as repeated, as they cannot be told apart: in API descriptions they are up to a quarter of the JSON.

A YAML text may also nest at most 500 levels (real API descriptions have up to 23), and have at most 1,000 blank lines in a row and 256 characters in the prefix of a `%TAG` directive. It may have 500,000 tokens (a value, a name, a bracket, a comma, a `-` or a `:`), and one more for each 4 of its characters. API descriptions have one for 10 to 14 characters, and one for about 5 as JSON in one line, so a description of any size passes; a text that is nearly nothing but brackets or commas takes a thousand times its size in memory to read. Its aliases may repeat at most 10,000,000 characters together, and its merge keys (`<<: *name`) at most 500,000 values. Tens of thousands of comment lines right behind deeply nested values are refused too. A text past one of these limits can take far more work than its size tells. The error is the same as for the limit above, and its message names the limit (`The YAML document has more than 1000 blank lines in a row`). A YAML file that a `$ref` leads to has these limits too, and the merge keys of all such files together may repeat no more values than those of one; so may their tokens, beside those that the size of each allows. There the error is that of a failed dereference (see below), with the rule `too-complex`. How many aliases (`*name`) a document has does not matter; before 2.12, more than 100 uses of an anchor could be refused (`Excessive alias count`), and in 2.12 more than 2,000 aliases were.

Another limit holds when a document is read. A path item, a request body or a response that many `$ref`s name is there once, and so are the `servers` and `security` of the document, but it is read again for each operation that has it. When that comes to more than 500,000 values, `generateTools()`, `score()` and `validate()` throw a `ParseError`: `The operations of the document share more than 500000 values, ...` (`context.maxRepeatedValues`). So does `generateTool()` where it validates, and any reader of a Swagger 2.0 document, which is converted first. What counts are the entries of the lists and maps that are read (parameters, media types, responses, servers, security requirements), everything a tool copies (tags, `externalDocs`, `x-frontmcp`, the `meta` and `icons` of `x-mcp`, encodings; a raised `maxSchemaNodes` lets a tool copy more, so more counts), and names, 100 characters as one value. Servers that a tool takes from the document or its path item count a fifth, as it only copies them. An operation with `servers` or `security` of its own does not count those of the document, and neither does `validate()`, which reads them once. Schemas have [a limit of their own](./configuration.md#maxschemanodes), and up to 100 shared values do not count, but for the parameters an operation has from its path item and the path itself, which always do. The real APIs we know come to 60,000 at most, one of 18,000 operations included. The exported `Validator` does not throw: its result has the one error `TOO_MANY_SHARED_VALUES`. It gives the same error when the objects of a document its caller made share too much, as nothing was copied or dereferenced before: `The objects of the document share more than 500000 values, ...`. There a list, or a map of schemas, that several schemas hold counts for each of them after the first, four entries as one value, and so does a text of more than 1,000 characters that is a key or the value of `operationId`, `name`, `in`, `url`, `$ref`, `$id` or `$anchor` (100 characters as one value) or of `pattern` (25). A schema that many places hold is read once and does not count. A refused document has a very long list or name in hundreds of operations, or thousands of operations under one path: shorten or split it.

Also thrown when an OpenAPI document fails validation (when `validate: true`). Validation runs at the first `generateTools()` or `generateTool()`, not in the factories. The message is `Invalid OpenAPI document: <first error>`, followed by `(and N more; see the error's context.errors)` when there is more than one. The first error can quote the document, so the message cuts it at 512 characters and writes control, bidirectional and invisible characters as `\uXXXX`; `context.errors` holds every `ValidationErrorDetail` as the validator produced it (at most 1,000 of each kind, then one `DIAGNOSTICS_TRUNCATED` entry):

```typescript
try {
  await generator.generateTools();
} catch (error) {
  if (error instanceof ParseError && error.context?.errors) {
    for (const { code, path, message } of error.context.errors) {
      console.error(code, path, message);
      // e.g. 'INVALID_OPENAPI_VERSION', '/swagger', 'Unsupported version: Swagger "1.2". Expected Swagger 2.0 or OpenAPI 3.0.x, ...'
    }
  }
}
```

A document that declares an unsupported version (another major or minor of Swagger or OpenAPI such as Swagger `1.2`, a malformed value) fails this way with `INVALID_OPENAPI_VERSION`, or `MISSING_OPENAPI_VERSION` when no version is declared; see [OpenAPI Versions](./openapi-versions.md). A Swagger 2.0 document loaded with `dereference: false` makes `generateTools()`, `generateTool()`, `lint()` and `score()` throw a `ParseError` with `DEREFERENCE_REQUIRED` (path `/swagger`) in `context.errors`, also with `validate: false`: the conversion to OpenAPI 3.0 needs the references resolved. Its message is the finding's own text, without the `Invalid OpenAPI document:` prefix. The same findings are available without throwing from `generator.validate()`, which returns them in `result.errors` and does not throw for a `$ref` it cannot read either (it returns `UNREADABLE_REFERENCE`, as below; it throws only for a document that cannot be copied at all, or whose operations share too much, as above), and what validation only warns about from `generator.getDiagnostics()`.

A Swagger 2.0 document whose conversion to OpenAPI 3.0 would create more than `MAX_CONVERSION_ENTRIES` (1,000,000) media type, encoding, header and form property entries cannot be read: `generateTools()`, `generateTool()`, `lint()` and `score()` throw a `ParseError` (`Cannot convert the Swagger 2.0 document to OpenAPI 3.0: it needs more than 1000000 ...`) whose `context` is `{ code: 'SWAGGER_CONVERSION_TOO_LARGE', maxEntries: 1000000 }`, and every later call throws the same error. A 2.0 document states a root `consumes` or `produces` list once and applies it to every operation, so the 3.0 form repeats it in each request body and response (a few hundred KB of 2.0 text could otherwise become gigabytes); the limit is reached by a document with tens of thousands of operations that use such lists. The entries of an object that several places share, such as one path item under many paths, count too, each time it is read again. The matching `SWAGGER_CONVERSION_TOO_LARGE` diagnostic is in `getDiagnostics()`. See [OpenAPI Versions](./openapi-versions.md#limits).

A failed dereference (`generateTools()`, `generateTool()`, `lint()`, `score()`, or `validate()`, which returns it instead; see below) is a `ParseError` whose message is `Failed to dereference OpenAPI document: <why>` and whose `context.rule` says why. A `$ref` that cannot be read names the reference, what it was resolved against, the URL or path it became, the rule that refused it and the option that would allow it:

```typescript
try {
  await generator.generateTools();
} catch (error) {
  if (error instanceof ParseError && error.context?.rule) {
    error.message;
    // 'Failed to dereference OpenAPI document: Cannot read $ref "./schemas/pet.json"
    //  at "#/paths/~1pets/get/responses/200/content/application~1json/schema"
    //  resolved against "/tmp/petstore/openapi.json" to "/tmp/petstore/schemas/pet.json":
    //  it is read as a local file, and refResolution.allowedProtocols ("http", "https") does not include "file";
    //  add "file" to refResolution.allowedProtocols to read it'
    error.context.rule; // 'protocol'
    error.context.reference; // './schemas/pet.json'
    error.context.base; // '/tmp/petstore/openapi.json'
    error.context.resolved; // '/tmp/petstore/schemas/pet.json'
    // error.context.path, the JSON Pointer of the $ref, is there when the $ref is in the document itself
  }
}
```

`rule` is one of `protocol`, `host-not-allowed`, `host-blocked`, `internal-address`, `resolved-address`, `dns-failed`, `too-large`, `timeout`, `response`, `fetch-failed`, `file-error`, `missing-target`, `invalid-document`, `base-too-long`, `too-complex` and `unreadable`; each is described in [SSRF Prevention](./ssrf-prevention.md#when-a-reference-cannot-be-read). The message and every string of `context` are cut and escaped (a document controls them). In `reference`, `base` and `resolved`, a query is shown as `?...`, user information as `***` and the working directory as `<working directory>/` (a folder above it as `<working directory>/../`), so the message does not tell a document's author where the host runs. A document loaded from a file somewhere else is named by its path. The raw error is not kept. When several references cannot be read, the one reported is the first in document order, whatever order the network answers in. The exception is a document that cannot be copied at all (a YAML alias that makes it contain itself): that `ParseError` has only `originalError`.

`generator.validate()` reads references like generation but does not throw for one that cannot be read. It returns `{ valid: false, errors: [{ code: 'UNREADABLE_REFERENCE', message, path }] }`, with `message` the text above without the `Failed to dereference OpenAPI document:` prefix and `path` the JSON Pointer of the `$ref` when it is in the document itself.

**Context fields:** `rule`, `reference`, `base`, `resolved`, `path` (a dereference failure; the last four only when it names a `$ref`), `errors` (when validation fails), `originalError` (a document that cannot be copied)

### ValidationError

Thrown when explicit validation finds spec issues.

```typescript
try {
  const result = await generator.validate();
  if (!result.valid) {
    // result.errors: ValidationErrorDetail[]
    // result.warnings: ValidationWarning[]
  }
} catch (error) {
  if (error instanceof ValidationError) {
    console.error(error.errors); // Array of validation error details
  }
}
```

**Context fields:** `errors` (array of validation details)

### GenerationError

Thrown when tool generation fails for a specific operation.

**Context fields:** `path`, `method`, `operationId`, `originalError`

`generateTool()` also throws it for an operation that `generateTools()` skips with a diagnostic, with context `path`, `method` and `pointer` (a JSON Pointer to the cause): a parameter in a location the library does not map (a Swagger `in: body`, a missing `in`; `UNSUPPORTED_PARAMETER_LOCATION`), parameters that break an OpenAPI 3.2 rule on `in: querystring` (`MULTIPLE_QUERYSTRING_PARAMETERS`, `QUERYSTRING_WITH_QUERY_PARAMETERS`, `QUERYSTRING_PARAMETER_WITHOUT_CONTENT`; a document with `validate: true` is rejected by the validator before this), `parameters` that are not a list (`INVALID_FIELD_TYPE`; `null`, `0`, `false`, `''` and `{}` are read as absent instead), a Security Requirement that cannot be read (`INVALID_SECURITY_REQUIREMENT`), or none that can be satisfied (`UNSATISFIABLE_SECURITY`, see [Security](./security.md)). `ParameterResolver.resolve()` used on its own throws a `GenerationError` with context `code` for the querystring rules. `generateTools()` leaves such an operation out and records the diagnostic instead; see [OpenAPI Versions](./openapi-versions.md#diagnostics).

### RequestBuildError

Thrown by `buildHttpRequest()` for input it cannot turn into a request: a missing required parameter, a value that cannot be serialized (including one its media type cannot carry, a JSON value that is cyclic or too deep, one that throws while it is read (a getter, a proxy), a lone surrogate, a header value or a cookie value that cannot be sent), a path value that contains a `/` or `\` (see [`allowPathSlashes`](./request-builder.md#path-values)), a name chosen by the input that the tool reserves for a credential or a sibling parameter, an unresolved path placeholder or server variable, a method that is not an RFC 9110 token or is `CONNECT`, a mapper entry with an unknown `type`, and a whole-query (`wholeQuery`) entry that breaks the OpenAPI 3.2 rules. Its `code` (`RequestBuildErrorCode`, such as `MISSING_PARAMETER`) says which kind of refusal it is, and its `context` names the parameter or method concerned. See [Request Builder](./request-builder.md#errors).

### SchemaError

Thrown when schema manipulation fails (e.g., in `SchemaBuilder` operations), and when a schema or a whole run is over its limit:

- One schema over [`maxSchemaNodes`](./configuration.md#maxschemanodes) even at depth 1 costs its tool: `generateTool()` throws, `generateTools()` leaves the tool out with a warning. `context`: `maxNodes`, `maxSchemaDepth`, `schema`. So does a tool with a text too long for one JavaScript string, which only a [type declaration](./type-signatures.md) of very long descriptions can be: set `maxDescriptionLength`.
- All tools together over [`maxTotalSchemaNodes`](./configuration.md#maxtotalschemanodes) end the run: `generateTools()` and `score()` throw as well. The message says whether the schemas, the work or the text was too much. `context`: `maxTotalSchemaNodes`.

**Context fields:** `originalError`, and the ones above

---

## Base Class: OpenAPIToolError

```typescript
class OpenAPIToolError extends Error {
  readonly context?: Record<string, any>;
  
  constructor(message: string, context?: Record<string, any>);
}
```

All errors include proper stack traces via `Error.captureStackTrace` (Node.js).

---

## Practical Patterns

### Catch-all with type narrowing

```typescript
import {
  OpenAPIToolGenerator,
  LoadError,
  ParseError,
  ValidationError,
  GenerationError,
  SchemaError,
} from 'mcp-from-openapi';

try {
  const generator = await OpenAPIToolGenerator.fromURL(url);
  const tools = await generator.generateTools();
} catch (error) {
  if (error instanceof LoadError) {
    // Network/file issues -- retry or use fallback
    console.error('Load failed:', error.message);
  } else if (error instanceof ParseError) {
    // Malformed spec -- report to user
    console.error('Parse failed:', error.message);
  } else if (error instanceof ValidationError) {
    // Invalid spec structure -- show details
    console.error('Validation failed:', error.errors);
  } else if (error instanceof GenerationError) {
    // Specific operation failed -- skip or warn
    console.error('Generation failed:', error.message);
  } else if (error instanceof SchemaError) {
    // Schema issue -- unlikely in normal usage
    console.error('Schema error:', error.message);
  } else {
    throw error; // Unknown error
  }
}
```

### Non-fatal generation errors

`generateTools()` catches individual operation failures and logs a warning (`console.warn`) for each operation that makes no tool. `getDiagnostics()` has the reason too. It will still return tools for operations that succeeded. Use `generateTool()` for strict per-operation error handling:

```typescript
try {
  const tool = await generator.generateTool('/users/{id}', 'get');
} catch (error) {
  // This operation specifically failed
}
```

---

**Related:** [Getting Started](./getting-started.md) | [API Reference](./api-reference.md) | [Configuration](./configuration.md)
